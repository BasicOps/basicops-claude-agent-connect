/**
 * Drawer bridge (prototype) — a task-bound Claude session, on this Mac.
 *
 * The BasicOps drawer (or the throwaway panel at `/`) talks to this over plain
 * HTTP on 127.0.0.1: POST a message for a task, read the reply back as Server-
 * Sent Events. One task id = one Claude session + one folder, remembered across
 * restarts. Switching tasks in the app is just a different task id on the wire,
 * so the session that answers switches with it, with nothing inferred.
 *
 *   GET  /                      the raw protocol tester
 *   GET  /demo, /drawer.js      the drawer, and a pretend app to switch tasks in
 *   GET  /state?task=&t=        { workdir, sessionId, busy }
 *   GET  /history?task=&t=      what the drawer has shown for this task
 *   GET  /events?task=&t=       SSE: text, tool, ask, turn, error
 *   POST /bind                  { task, workdir }      bind the task's folder
 *   POST /message               { task, text, images }  run a turn
 *   POST /approve               { task, id, allow }     answer an approval
 *   POST /reset                 { task }               forget the session, keep the folder
 *   POST /stop                  { task }               abort the running turn
 *
 * Every request carries the bridge token (`Authorization: Bearer` or `?t=`),
 * generated on first run into ~/.config/basicops-agent/bridge.json. The server
 * binds to 127.0.0.1 only, and tool calls run behind the same fence the webhook
 * listener uses, so the agent stays inside the folders you allow and can't read
 * the agents' credentials.
 *
 * Unlike the webhook path this asks before it acts: file and shell tools come
 * back to the drawer as an approval, because a drawer has somebody to ask.
 *
 * Prototype, deliberately: it streams to the drawer and does not post into the
 * BasicOps task thread, so a turn here leaves no record in BasicOps yet.
 */
import http from "node:http";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { query, type PermissionResult, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { connectorPrefix, connectorsForTurn, resolveClaudeExecutable } from "./connectors.js";
import { loadCapabilities, loadAgentEnv, type AgentCapabilities } from "./config.js";
import { basicopsReadOnlyHook, expandHome, fenceHook, fenceRoots, workplaceLock } from "./fence.js";
import { chromeForTurn } from "./chrome.js";
import { RuleBook } from "./rules.js";
import { PersistedMap, sessionExists } from "./state.js";

const CONFIG_DIR = join(homedir(), ".config", "basicops-agent");
const CONFIG_PATH = join(CONFIG_DIR, "bridge.json");
const SESSIONS_PATH = join(CONFIG_DIR, "bridge.sessions.json");
// Task names, kept across restarts so a subtask can still find its parent by
// breadcrumb after the bridge has been restarted.
const NAMES_PATH = join(CONFIG_DIR, "bridge.names.json");
// Where each task was last open in BasicOps. A task URL cannot be rebuilt from
// a task id, so recording the one we were told is the only way to get back to
// a task later. See the recent list below.
const URLS_PATH = join(CONFIG_DIR, "bridge.urls.json");
// When each task was last worked: a turn ran on it, or a folder was bound to
// it. Opening a task is not working on it, which is what keeps the recent list
// to tasks you have actually done something with.
const WORKED_PATH = join(CONFIG_DIR, "bridge.worked.json");
// Folders the operator has added from the drawer. The drawer starts from the
// agent's folders; it does not borrow the agent's list, so adding one here
// never widens what the agent itself may touch.
const ALLOWED_PATH = join(CONFIG_DIR, "bridge.allowed.json");
// Project names, so a folder anchored to a project can say which one it is
// after a restart, when no task from that project has been opened yet.
const PROJECTS_PATH = join(CONFIG_DIR, "bridge.projects.json");
// What each task's drawer has shown. The agent remembers a task's thread
// through its Claude Code session, so without this the panel forgets a
// conversation the agent is still referring to.
const TRANSCRIPTS_PATH = join(CONFIG_DIR, "bridge.transcripts.json");
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HTML = "text/html; charset=utf-8";
/**
 * `/` is the raw protocol tester. `/demo` is a pretend BasicOps with a task
 * list, so you can watch the session follow the task you click; it mounts the
 * same drawer.js the real app would.
 */
const STATIC: Record<string, { path: string; type: string }> = {
  "/": { path: "panel/index.html", type: HTML },
  "/demo": { path: "drawer/demo.html", type: HTML },
  "/drawer.js": { path: "drawer/drawer.js", type: "text/javascript; charset=utf-8" },
  "/inject.js": { path: "drawer/inject.js", type: "text/javascript; charset=utf-8" },
};

/** The only tools a drawer turn can reach at all. */
const CODING_TOOLS = ["Read", "Write", "Edit", "MultiEdit", "Bash", "Glob", "Grep", "LS", "TodoWrite", "NotebookEdit", "WebFetch", "WebSearch"];
/** Tools that keep the session open after the reply, so a turn would never finish. */
const BLOCKED_TOOLS = ["ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "Monitor", "RemoteTrigger"];
/**
 * Reads that run without asking. `allowedTools` means "auto-allow, don't
 * prompt", so anything NOT in here (Write, Edit, Bash) reaches canUseTool and
 * comes back to the drawer as an approval. Adding a write tool to this list
 * silently turns the prompts off.
 */
const AUTO_OK = ["Read", "Glob", "Grep", "LS", "TodoWrite", "WebFetch", "WebSearch"];

type BridgeConfig = {
  /** Shared secret every request must present. Generated on first run. */
  token: string;
  /** Loopback port. Default 4710. */
  port?: number;
  /**
   * Folders a drawer turn may touch, on top of the task's own folder. Keep this
   * tight: it is the only thing standing between a wrong turn and your home dir.
   */
  allowedDirs?: string[];
  /** Browser origins allowed to call the bridge (the drawer's page). */
  origins?: string[];
  /**
   * claude.ai connectors this drawer may use, by name, e.g. ["BasicOps"].
   *
   * Empty (the default) denies every one of them. They belong to the Claude
   * account the bridge runs as, and that account can be signed into a
   * different workspace than the task you are looking at: a turn that reaches
   * for the wrong BasicOps gets "access denied" and an agent that goes hunting
   * instead of working. The task's own text arrives on `/context`, so there is
   * usually nothing to fetch.
   */
  claudeAiConnectors?: string[];
  /**
   * An agent whose capability config this drawer takes on, e.g. "roy-claude".
   *
   * The drawer then runs as that agent: its MCP servers, plugins, connector
   * allowlist, standing rules, operator instructions and folder fence, all
   * from `~/.config/basicops-agent/<agent>.json`. Without it the drawer is a
   * parallel universe with its own rules, which is how it ended up reaching
   * for a BasicOps signed into the wrong workspace while the agent that owns
   * that folder had the right one configured all along.
   *
   * Keys set here win over the agent's, so the drawer can differ deliberately.
   */
  agent?: string;
  /**
   * Which agent to run as in which BasicOps workspace, keyed by workspace.
   *
   * One bridge serves every workspace you have open, and a workspace has its
   * own agent: its own BasicOps server, workplace lock, folders and
   * credentials. So this is resolved per task from the page it was seen on,
   * and `agent` above is the fallback for a task whose workspace we have not
   * been told.
   *
   * ```json
   * { "agents": { "taskflow.basicops.com": "roy-claude",
   *               "app.basicops.com/491769691082949556": "claude-mac" } }
   * ```
   *
   * The key is what `workspaceKey` makes of the task's URL: the host, plus the
   * workspace id when the workspace lives on the shared host rather than its
   * own subdomain.
   */
  agents?: Record<string, string>;
  /**
   * Stop and ask before every write and shell call. Default: true on its own,
   * false when `agent` is set, since that agent doesn't ask either.
   */
  approvals?: boolean;
  /**
   * Claude Code binary to drive. Default: `claude` on PATH. The SDK's own
   * bundled CLI (2.0.77) cannot complete a permission round-trip: it answers
   * with a duplicate tool_use id and exits 1, so every approval kills the turn.
   * The installed CLI handles it, so the bridge insists on a real one.
   */
  claudePath?: string;
};

/**
 * `from` records that this folder was inherited, not chosen for this task. The
 * task still keeps its own session here, but whoever it came from keeps
 * deciding the folder: re-anchor a project and its tasks follow, instead of
 * being quietly pinned to wherever they first ran.
 */
type Binding = {
  workdir: string;
  sessionId?: string;
  from?: string;
  /**
   * The agent the session was started under. A session carries that agent's
   * MCP servers, fence and workplace lock for the whole life of the thread,
   * so one started as another agent cannot be resumed here. Absent on every
   * binding written before the bridge could run as more than one agent, which
   * is read as `agent` from the config: that is what they all ran as.
   */
  agent?: string;
};

/** One line of a task's drawer scrollback. "" is the agent's own words. */
type Said = { kind: "" | "you" | "note" | "err" | "tool"; text: string };

type Pending = { name: string; input: Record<string, unknown>; settle: (r: PermissionResult) => void };
type Run = { abort: AbortController; pending: Map<string, Pending> };

function loadConfig(): BridgeConfig {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  let cfg: BridgeConfig | undefined;
  if (existsSync(CONFIG_PATH)) {
    try {
      cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    } catch (e: any) {
      throw new Error(`${CONFIG_PATH} is not valid JSON: ${e.message}`);
    }
  }
  if (!cfg?.token) {
    cfg = { ...(cfg ?? {}), token: randomBytes(24).toString("hex") };
    writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    console.log(`[bridge] new token written to ${CONFIG_PATH}`);
  }
  return cfg;
}

/**
 * Which BasicOps workspace a task URL is in.
 *
 * Two shapes, both real. A workspace can have its own subdomain
 * (`taskflow.basicops.com/c/...`), or sit on the shared host with its id as
 * the first path segment (`app.basicops.com/491769691082949556/c/...`). The
 * host on its own would merge every workspace on the shared host into one, so
 * a numeric first segment is part of the key when there is one.
 *
 * "" when there is nothing to read, which is what a task bound through the raw
 * panel rather than the extension looks like.
 */
export function workspaceKey(url: string | undefined): string {
  if (!url) return "";
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "";
  }
  if (u.protocol !== "https:") return "";
  const first = u.pathname.split("/").filter(Boolean)[0] ?? "";
  return /^\d+$/.test(first) ? `${u.host}/${first}` : u.host;
}

/**
 * Hosts whose links the drawer may show a card for.
 *
 * The drawer can't read these pages itself: the browser blocks a cross-origin
 * read, so the fetch happens here. That makes this an endpoint that fetches a
 * URL someone else chose, which is worth keeping on a short leash. A fixed
 * list of two is the leash: no wildcards, no "any https", no redirect off the
 * list, so this can't be pointed at a router, a cloud metadata endpoint or
 * anything else on the machine's network.
 */
const PREVIEW_HOSTS = new Set(["pinpoint.marinegrade.io", "socialpreviews.marinegrade.io"]);
const PREVIEW_BYTES = 512_000; // enough for any <head>
const previews = new Map<string, { title: string; description: string; image: string }>();

/** One Open Graph value, from the HTML of a page's head. */
function og(html: string, prop: string): string {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*>`, "i");
  const tag = re.exec(html)?.[0];
  const value = tag && /content=["']([^"']*)["']/i.exec(tag)?.[1];
  if (!value) return "";
  // The content is page-authored text on its way to a panel. The drawer builds
  // nodes rather than HTML so it cannot become markup, but it can still be a
  // mile long, and these are meant to be one line each.
  const text = value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  return text.length > 300 ? text.slice(0, 300) + "…" : text;
}

/** Title, description and image for a link, for the card the drawer draws. */
async function preview(target: string): Promise<{ title: string; description: string; image: string }> {
  let link: URL;
  try {
    link = new URL(target);
  } catch {
    throw new Error("not a URL");
  }
  if (link.protocol !== "https:" || !PREVIEW_HOSTS.has(link.hostname)) {
    throw new Error(`${link.hostname || target} is not a host the drawer previews`);
  }
  const hit = previews.get(link.href);
  if (hit) return hit;

  const res = await fetch(link.href, {
    redirect: "manual", // a redirect could leave the list; let it 404 instead
    signal: AbortSignal.timeout(8000),
    headers: { "User-Agent": "BasicOpsDrawer/0.1", Accept: "text/html" },
  });
  if (!res.ok || !(res.headers.get("content-type") ?? "").includes("text/html")) {
    throw new Error(`that link answered ${res.status}`);
  }
  // Read until the tags turn up or the cap does. Stopping at `</head>` would
  // be the obvious thing and is wrong: these pages are Next.js apps that
  // stream their metadata into the body, so the head holds stylesheets and
  // the og tags arrive later.
  const reader = res.body?.getReader();
  let html = "";
  while (reader && html.length < PREVIEW_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    html += Buffer.from(value).toString("utf8");
    if (/og:title/i.test(html) && /og:image/i.test(html)) break;
  }
  reader?.cancel().catch(() => {});

  const image = og(html, "og:image");
  const card = {
    title: og(html, "og:title"),
    description: og(html, "og:description"),
    // Only an https image, so the panel can't be made to fetch something odd.
    image: /^https:\/\//i.test(image) ? image : "",
  };
  if (card.title || card.description || card.image) previews.set(link.href, card);
  return card;
}

/** A pasted image: base64, already a type the model accepts. */
type Shot = { media_type: string; data: string };

/** What the model takes. Anything else the drawer re-encodes before sending. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MOST_IMAGES = 8;
const BIGGEST_IMAGE = 4_000_000; // bytes, decoded

/**
 * The images off a `/message`, checked.
 *
 * Checked here rather than trusted, because this is the one place a drawer
 * hands the bridge bulk data: a bad media type is a turn that dies inside the
 * SDK with nothing on screen to explain it, and no cap is a 200MB paste.
 */
function shots(raw: unknown): Shot[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new Error("images must be an array");
  if (raw.length > MOST_IMAGES) throw new Error(`${raw.length} images is too many; ${MOST_IMAGES} at a time.`);
  return raw.map((one: any, i) => {
    const media_type = String(one?.media_type ?? "");
    const data = String(one?.data ?? "");
    if (!IMAGE_TYPES.has(media_type)) throw new Error(`image ${i + 1} is ${media_type || "untyped"}; PNG, JPEG, GIF or WebP only.`);
    if (!data) throw new Error(`image ${i + 1} has no data`);
    if (!/^[A-Za-z0-9+/=\s]+$/.test(data)) throw new Error(`image ${i + 1} is not base64`);
    // base64 carries 3 bytes in every 4 characters.
    if (data.length * 0.75 > BIGGEST_IMAGE) throw new Error(`image ${i + 1} is over ${BIGGEST_IMAGE / 1e6}MB. Scale it down first.`);
    return { media_type, data: data.replace(/\s+/g, "") };
  });
}

/**
 * The operator's message as streaming input: one user message, then the input
 * closes so the turn ends. A plain string prompt would run the CLI in one-shot
 * mode, where it emits no partial messages (and exits non-zero if you ask for
 * them), so the drawer would only see the reply once it was finished.
 *
 * Pasted images ride on the same message as content blocks, ahead of the words,
 * which is the order the model reads best: the picture, then what to do with
 * it. Nothing is written to disk, so no image has to clear the folder fence to
 * be looked at.
 */
async function* oneTurn(text: string, images: Shot[] = []): AsyncGenerator<SDKUserMessage> {
  const content: any = images.length
    ? [...images.map((img) => ({ type: "image", source: { type: "base64", media_type: img.media_type, data: img.data } })), { type: "text", text }]
    : text;
  yield { type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: "" } as SDKUserMessage;
}

/** The installed Claude Code binary, or undefined if there isn't one on PATH. */
function findClaude(configured?: string): string | undefined {
  if (configured) return existsSync(expandHome(configured)) ? expandHome(configured) : undefined;
  try {
    const p = execFileSync("which", ["claude"], { encoding: "utf8" }).trim();
    return p && existsSync(p) ? p : undefined;
  } catch {
    return undefined;
  }
}

/**
 * BasicOps descriptions are HTML. The agent wants the words, not the markup,
 * and a system prompt is no place for a stray `<script>` either. Capped,
 * because a long task should not crowd out the conversation.
 */
function plainText(html: string, limit = 4000): string {
  const text = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > limit ? text.slice(0, limit) + "\n… (truncated)" : text;
}

/**
 * The task itself, for the system prompt. Marked as a copy, because it is one:
 * it was read from the operator's screen, not from BasicOps, so it can be out
 * of date and the agent should say so rather than trust it blindly.
 */
function taskBrief(ctx: { title: string; description: string } | undefined, reader?: string): string {
  // What the drawer knows is the task's number and the name on screen. The
  // text itself comes from the agent's own BasicOps server, which is live and
  // authoritative, so point at that rather than have it guess or ask.
  const how = reader
    ? `\n\nRead the task itself with \`${reader}__get_task\` (and its discussion and subtasks) before answering questions about it.`
    : `\n\nYou have only the task's number and name, and no tool configured to read it. Ask the operator what it says rather than hunting for it.`;
  if (!ctx || (!ctx.title && !ctx.description)) return how;
  const parts = ["\n\nThis is what the task says, copied from the operator's screen:"];
  if (ctx.title) parts.push(`\nTitle: ${ctx.title}`);
  if (ctx.description) parts.push(`\n\n${ctx.description}`);
  parts.push(`\n\nThat name is read off the operator's screen, so treat it as a label, not the record.${how}`);
  return parts.join("");
}

/** A real, existing directory, or a reason it won't do. */
function checkDir(raw: unknown): { dir: string } | { error: string } {
  if (typeof raw !== "string" || !raw.trim()) return { error: "Give a folder path." };
  // Quotes come along when a path is dragged in or copied from a terminal.
  // Left in, the path stops being absolute and `resolve` silently hangs it off
  // the bridge's own folder, which produces a baffling error further down.
  const given = raw.trim().replace(/^['"]|['"]$/g, "").trim();
  if (!given.startsWith("/") && !given.startsWith("~")) {
    return { error: `Give the whole path, starting at /. "${given}" is relative.` };
  }
  const dir = resolve(expandHome(given));
  try {
    if (!statSync(dir).isDirectory()) return { error: `${dir} is not a folder.` };
  } catch {
    return { error: `${dir} doesn't exist. Create it first, or pick another folder.` };
  }
  return { dir };
}

export async function startBridge(): Promise<number> {
  const cfg = loadConfig();
  const port = cfg.port ?? 4710;
  /**
   * Everything a turn takes from the agent it runs as.
   *
   * One bridge serves every workspace, and a workspace has its own agent, so
   * this is resolved per turn rather than once at startup. Cached per agent:
   * it is a handful of file reads, and the standing rules re-read themselves
   * every turn anyway.
   */
  type Setup = {
    name?: string;
    caps?: AgentCapabilities;
    rules?: RuleBook;
    /**
     * The agent's own environment, which its launchd job sources and a bridge
     * started by hand does not. Without it the drawer runs the agent's skills
     * with none of the agent's credentials.
     */
    env: Record<string, string>;
    connectors: string[];
    conn: ReturnType<typeof connectorsForTurn>;
    /**
     * The agent's own BasicOps server, if it has one: the thing that can
     * actually read a task, in the workspace the operator is looking at.
     */
    basicopsReader?: string;
    ask: boolean;
    agentTools: string[];
    claudePath: string;
  };

  const setups = new Map<string, Setup>();
  const setupFor = (name?: string): Setup => {
    const cached = setups.get(name ?? "");
    if (cached) return cached;
    const caps = name ? loadCapabilities(name) : undefined;
    // Which claude.ai connectors a turn may touch. Empty denies them all: the
    // hook refuses any `mcp__claude_ai_*` tool outside this list, so a
    // connector signed into the wrong workspace cannot be reached at all.
    const connectors = cfg.claudeAiConnectors ?? caps?.claudeAiConnectors ?? [];
    const conn = connectorsForTurn(connectors, false);
    /**
     * Does every write and shell call stop and wait for the operator?
     *
     * With no agent to match, yes: a drawer that acts unseen is worse than one
     * that asks. Running as an agent, no, because that agent does not ask and
     * the point of naming one is to behave like it. The fence, the connector
     * allowlist, the read-only rule and the workplace lock still apply; they
     * are hooks, and they run whatever the permission mode.
     */
    const ask = cfg.approvals ?? !caps;
    const claudePath = findClaude(cfg.claudePath ?? caps?.claudeCodePath);
    if (!claudePath) {
      throw new Error(
        "No Claude Code binary found. Install it (or set claudePath in " +
          `${CONFIG_PATH}): the SDK's bundled CLI breaks every approval prompt.`,
      );
    }
    const setup: Setup = {
      name,
      caps,
      rules: caps ? new RuleBook(caps.vault, caps.workplaceRules) : undefined,
      env: name ? loadAgentEnv(name) : {},
      connectors,
      conn,
      basicopsReader: (() => {
        const named = caps?.operatorBasicops?.server;
        if (named) return `mcp__${named}`;
        const guess = Object.keys(caps?.mcpServers ?? {}).find((n) => /basicops/i.test(n));
        return guess ? `mcp__${guess}` : undefined;
      })(),
      ask,
      /** The agent's own tool set: what the listener allows it, plus coding. */
      agentTools: [
        "mcp__basicops",
        "WebSearch",
        "WebFetch",
        ...Object.keys(caps?.mcpServers ?? {}).map((n) => `mcp__${n}`),
        ...(caps?.plugins?.length ? ["Skill"] : []),
        ...(caps?.allowedTools ?? []),
        ...CODING_TOOLS,
        ...(connectors.length ? conn.allowedTools : []),
      ],
      claudePath,
    };
    setups.set(name ?? "", setup);
    return setup;
  };

  /** Every agent this bridge may run as, the fallback first. */
  const agentNames = (): (string | undefined)[] => [...new Set<string | undefined>([cfg.agent, ...Object.values(cfg.agents ?? {})])];
  // Load them all now, so a typo in an agent name or a missing config file
  // fails at startup rather than on the first turn in that workspace.
  for (const name of agentNames()) setupFor(name);

  /**
   * The fence: the agent's folders as a starting point, the bridge's own
   * config, and whatever the operator has since added from the drawer.
   *
   * Based on the agent, not dependent on it. Roy's list is where a Taskflow
   * turn starts, but a task that needs another checkout should not mean
   * editing Roy's config and widening what Roy itself may touch on every run.
   *
   * With no agent named, every configured agent's folders together. That is
   * the drawer's whole scope, which is what a question with no task to anchor
   * it ("which folders can I offer?") is really asking.
   */
  const added = new PersistedMap<string>(ALLOWED_PATH);
  const fenceDirs = (agent?: string) => {
    const from = agent === undefined ? agentNames() : [agent];
    const dirs = [...(cfg.allowedDirs ?? [])];
    for (const name of from) dirs.push(...(setupFor(name).caps?.coding?.allowedDirs ?? []));
    const out = dirs.map((d) => resolve(expandHome(d)));
    for (const dir of added.values()) out.push(dir);
    return [...new Set(out)];
  };
  const bindings = new PersistedMap<Binding>(SESSIONS_PATH);
  const runs = new Map<string, Run>();
  // What each task says, as the drawer's page already has it on screen. Not
  // persisted: the page re-sends it every time it opens a task, and a stale
  // description would be worse than none.
  const context = new Map<string, { title: string; description: string }>();
  // A task's ancestors, nearest parent first, as the open overlay stack has
  // them. Not persisted: the page re-sends it whenever a task is opened.
  const parents = new Map<string, string[]>();
  // The same chain by name, from the breadcrumb, for when the URL has no
  // overlay stack to read (walking down the task tree gives none).
  const trails = new Map<string, string[]>();

  // The project a task is open inside, when the page is showing one. Not
  // persisted: the page re-sends it every time a task is opened.
  const projectOf = new Map<string, string>();
  const projectNames = new PersistedMap<string>(PROJECTS_PATH);

  // A project's folder lives in the same table as the tasks', under a key no
  // task id can collide with: task ids are digits, this one is not.
  const projectKey = (project: string) => "project:" + project;

  const names = new PersistedMap<string>(NAMES_PATH);
  const urls = new PersistedMap<string>(URLS_PATH);

  /**
   * Which agent a task's drawer runs as: the one configured for the BasicOps
   * workspace the task was last seen in, or `agent` for a task whose
   * workspace we have not been told.
   */
  const agentFor = (task: string): string | undefined =>
    (workspaceKey(urls.get(task)) ? cfg.agents?.[workspaceKey(urls.get(task))] : undefined) ?? cfg.agent;
  const worked = new PersistedMap<number>(WORKED_PATH);
  const RECENT = 15; // how many the drawer offers
  const REMEMBER = 60; // how many are kept, so the file cannot grow for ever

  /**
   * Mark a task as worked, which is what puts it in the drawer's recent list.
   *
   * Called when a turn starts and when a folder is bound, not when a task is
   * merely opened: a list of everything you glanced at is a browser history,
   * and you already have one of those.
   */
  const touch = (task: string) => {
    worked.set(task, Date.now());
    if (worked.size <= REMEMBER) return;
    const oldest = [...worked.entries()].sort((a, b) => a[1] - b[1]).slice(0, worked.size - REMEMBER);
    for (const [id] of oldest) worked.delete(id);
  };

  /** Worked tasks, newest first, that we can actually navigate back to. */
  const recent = () =>
    [...worked.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([task, at]) => ({ task, name: names.get(task) ?? "", url: urls.get(task) ?? "", at }))
      // No name or no URL means nothing to show or nowhere to go. A task bound
      // through the raw panel rather than the extension has neither.
      .filter((t) => t.name && t.url)
      .slice(0, RECENT);

  /** The id of a task we have been told the name of. Most recent wins. */
  const idNamed = (want: string): string | undefined => {
    const w = want.trim().toLowerCase();
    let found: string | undefined;
    for (const [id, title] of names) if (title.trim().toLowerCase() === w) found = id;
    return found;
  };

  /**
   * The folder a task works in. Its own binding if it has one, otherwise the
   * nearest ancestor's: a subtask belongs to its parent's folder until someone
   * says otherwise. The session is still the task's own, so a subtask gets its
   * own thread in the same checkout.
   */
  const boundFor = (id: string): (Binding & { inheritedFrom?: string }) | undefined => {
    const own = bindings.get(id);
    // A folder chosen for this task wins. One it merely inherited does not:
    // that is re-read below, so moving the project's folder moves this task's
    // too, even after it has run and written its session here.
    if (own?.workdir && !own.from) return own;
    // Ancestors by id (the overlay stack), nearest first.
    for (const up of parents.get(id) ?? []) {
      const anc = bindings.get(up);
      if (anc?.workdir) return { workdir: anc.workdir, sessionId: own?.sessionId, agent: own?.agent, inheritedFrom: up };
    }
    // Then by name (the breadcrumb), nearest first. The breadcrumb has no ids,
    // so this only finds an ancestor the drawer has already seen by name.
    for (const name of [...(trails.get(id) ?? [])].reverse()) {
      const up = idNamed(name);
      const anc = up ? bindings.get(up) : undefined;
      if (up && anc?.workdir) return { workdir: anc.workdir, sessionId: own?.sessionId, agent: own?.agent, inheritedFrom: up };
    }
    // Then the project the task is open inside. The widest scope, and the last
    // asked: anything nearer has already answered.
    const project = projectOf.get(id);
    const anchored = project ? bindings.get(projectKey(project)) : undefined;
    if (project && anchored?.workdir) {
      return { workdir: anchored.workdir, sessionId: own?.sessionId, agent: own?.agent, inheritedFrom: projectKey(project) };
    }
    // Nothing to inherit from any more: whatever this task last worked in
    // still beats sending it nowhere.
    return own;
  };

  /** How a folder's source reads in a log line or the drawer's header. */
  const sourceName = (from: string) =>
    from.startsWith("project:")
      ? `project "${projectNames.get(from.slice(8)) ?? from.slice(8)}"`
      : `task #${from}`;
  /**
   * The transcript the drawer has shown for each task.
   *
   * The panel keeps turns in memory, so reloading the extension, closing the
   * panel or restarting Chrome emptied it. The session behind it survives all
   * three, which left the agent answering "as I said in my last reply" above a
   * blank panel. Whatever has been shown is kept here and replayed.
   *
   * Only what was on screen: no tool results, no system prompt, no thinking.
   * This is the drawer's scrollback, not a second copy of the session.
   */
  const transcripts = new PersistedMap<Said[]>(TRANSCRIPTS_PATH);
  const KEEP = 200; // entries per task
  const LONGEST = 20_000; // characters per entry

  const said = (task: string) => transcripts.get(task) ?? [];

  /** Write the task's scrollback back to disk, newest `KEEP` entries. */
  const keep = (task: string, entries: Said[]) => {
    transcripts.set(task, entries.length > KEEP ? entries.slice(-KEEP) : entries);
  };

  const remember = (task: string, kind: Said["kind"], text: string) => {
    if (!text) return;
    keep(task, [...said(task), { kind, text: text.slice(0, LONGEST) }]);
  };

  /**
   * Assistant text arrives as deltas, so it joins the entry it is still being
   * typed into. Deltas are not written to disk one at a time: the next thing
   * that happens (a tool, the end of the turn) flushes it.
   */
  const typed = new Map<string, string>();
  const flush = (task: string) => {
    const text = typed.get(task);
    typed.delete(task);
    if (text?.trim()) remember(task, "", text);
  };

  /** A tool call in one line, rendered once so live and replayed rows match. */
  const toolLine = (name: string, input: any): string => {
    const first =
      typeof input?.command === "string"
        ? input.command
        : typeof input?.file_path === "string"
          ? input.file_path
          : input && typeof input === "object"
            ? JSON.stringify(input)
            : String(input ?? "");
    return (name + " " + first.split("\n")[0]).slice(0, 160);
  };

  const clients = new Map<string, Set<http.ServerResponse>>();

  // The real app is allowed by default; anything else goes in `origins`.
  const origins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, "https://app.basicops.com", ...(cfg.origins ?? [])]);

  /**
   * The side panel's origin is `chrome-extension://<id>`, and the id is only
   * known once the extension is loaded, so it cannot be listed ahead of time.
   * Allowing the scheme is no weaker than what already guards this port: an
   * extension needs an explicit host permission for 127.0.0.1 before it can
   * ask at all, and every request still has to carry the token.
   */
  const allowed = (origin: string) => origins.has(origin) || origin.startsWith("chrome-extension://");

  /**
   * Push an event to every panel watching this task, and record what a panel
   * would have shown. Recording here rather than at each call site is what
   * keeps the replay honest: anything the drawer renders came through here.
   */
  const send = (task: string, event: Record<string, unknown>) => {
    if (event.type === "text") {
      typed.set(task, (typed.get(task) ?? "") + String(event.text ?? ""));
    } else {
      flush(task);
      if (event.type === "tool") {
        event.line = toolLine(String(event.name), event.input);
        remember(task, "tool", String(event.line));
      } else if (event.type === "turn") {
        if (event.state === "start" && !event.resumed) remember(task, "note", "New session in " + event.workdir);
        else if (event.state === "error") remember(task, "err", String(event.error || "The turn failed."));
        else if (event.state === "stopped") remember(task, "note", "Stopped.");
      }
    }
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of clients.get(task) ?? []) res.write(line);
  };

  /**
   * Why this task can't start a turn right now, or undefined if it can. Checked
   * before /message answers, so the caller is never told "accepted" for a turn
   * that is about to refuse itself.
   */
  function blocked(task: string): string | undefined {
    const bound = boundFor(task);
    if (!bound?.workdir) return "This task has no folder yet. Bind one first.";
    if (runs.has(task)) return "This task is already working. Stop it or wait for it to finish.";
    // One session per folder at a time: two tasks editing the same checkout
    // would overwrite each other's work with no way to tell afterwards.
    for (const other of runs.keys()) {
      if (bindings.get(other)?.workdir === bound.workdir) {
        return `Task ${other} is already working in ${bound.workdir}. One task at a time per folder.`;
      }
    }
    return undefined;
  }

  /**
   * Wait for a task's run to clear, up to `ms`. True if it did.
   *
   * `runs` is deleted in `runTurn`'s `finally`, which only comes round once
   * the SDK's loop has unwound, so an abort is a request rather than an event.
   * Polling is honest about that, and the alternative, assuming the abort took,
   * would start a second turn in the same folder as the first.
   */
  async function settled(task: string, ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    while (runs.has(task)) {
      if (Date.now() > until) return false;
      await new Promise((r) => setTimeout(r, 100));
    }
    return true;
  }

  async function runTurn(task: string, text: string, images: Shot[] = []) {
    const bound = boundFor(task)!;
    // Whose capabilities this turn runs with: the agent for this task's
    // workspace. Resolved here, not at startup, so one bridge can be Roy in
    // Taskflow and another agent in MarineGrade.
    const setup = setupFor(agentFor(task));
    const { caps, rules, conn, connectors, ask, agentTools, claudePath, basicopsReader } = setup;
    const abort = new AbortController();
    if (bound.inheritedFrom) console.log(`[bridge] task ${task} works in ${bound.workdir} (${sourceName(bound.inheritedFrom)}'s folder)`);
    const pending = new Map<string, Pending>();
    runs.set(task, { abort, pending });

    // A session can only be resumed from the folder it started in: Claude Code
    // files transcripts per working directory.
    // A thread also belongs to the agent that started it: its MCP servers,
    // its fence, its workplace lock. Handing one to a different agent would be
    // worse than starting again, so a task whose workspace agent has changed
    // gets a fresh thread. Bindings written before the bridge could run as
    // more than one agent have no agent recorded, and ran as `agent`.
    const ranAs = bound.agent ?? cfg.agent;
    const sameAgent = ranAs === setup.name;
    const resume = bound.sessionId && sameAgent && sessionExists(bound.sessionId, bound.workdir) ? bound.sessionId : undefined;
    if (bound.sessionId && !resume) {
      console.log(
        sameAgent
          ? `  [bridge] session ${bound.sessionId} not found under ${bound.workdir}; starting fresh`
          : `  [bridge] session ${bound.sessionId} ran as ${ranAs ?? "no agent"}, this task now runs as ${setup.name ?? "no agent"}; starting fresh`,
      );
    }
    send(task, { type: "turn", state: "start", resumed: !!resume, workdir: bound.workdir });

    let streamed = false; // did this assistant message arrive as deltas?
    const dirs = fenceDirs(setup.name);
    // The agent's skill plugins, same as the listener passes. Without them a
    // turn is handed its own skills and then refused when it opens one: the
    // Skill tool is offered, the description is in the prompt, and reading the
    // SKILL.md is denied. Plugin skills are usually symlinks into a vault, and
    // fenceRoots resolves each one, so this allows exactly the linked skill
    // folders and nothing else around them.
    const roots = fenceRoots(dirs.length ? [...dirs, bound.workdir] : [bound.workdir], (caps?.plugins ?? []).map((pl) => pl.path));
    const fence = fenceHook(bound.workdir, roots, dirs.length ? [...dirs, bound.workdir] : [bound.workdir]);

    // Writing as the operator in BasicOps only after the server proves which
    // workplace it is actually pointed at. The whole mess today was a turn
    // talking to the wrong workspace, so this is worth inheriting.
    const ob = caps?.operatorBasicops;
    const lock = ob
      ? workplaceLock(ob.server ? `mcp__${ob.server}` : connectorPrefix(ob.connector!), ob.workplaceUrl, true)
      : undefined;
    const preToolHooks = [
      fence,
      conn.hook,
      ...(caps?.basicopsReadOnly ? [basicopsReadOnlyHook] : []),
      ...(lock ? [lock.pre] : []),
    ];
    // The same read-only Chrome the agent has when it answers the operator in
    // BasicOps chat: its pinned profile, open, read and scroll only. The
    // listener gives it on operator turns with connectors; every drawer turn is
    // the operator's, so the same condition applies.
    const chrome = caps?.chrome && connectors.length ? chromeForTurn(caps.chrome.deviceId) : undefined;
    if (chrome) preToolHooks.push(chrome.hook);

    try {
      for await (const m of query({
        // Streaming input (a generator, not a string) is what lets the CLI emit
        // partial messages, so the drawer gets text as it is written.
        prompt: oneTurn(text, images),
        options: {
          resume,
          cwd: bound.workdir,
          abortController: abort,
          includePartialMessages: true,
          // Running as an agent means running the way that agent runs: its whole
          // tool set, allowed, behind the fence and the hooks. Approvals are
          // the drawer's own idea, so they apply only when it has no agent to
          // match (or `approvals: true` asks for them back).
          ...(ask ? { tools: CODING_TOOLS } : {}),
          allowedTools: [
            ...(ask
              ? [...AUTO_OK, ...(caps?.allowedTools ?? []), ...(connectors.length ? conn.allowedTools : [])]
              : agentTools),
            ...(chrome?.allowedTools ?? []),
          ],
          ...(chrome ? { extraArgs: chrome.extraArgs } : {}),
          disallowedTools: BLOCKED_TOOLS,
          ...(caps?.mcpServers && Object.keys(caps.mcpServers).length ? { mcpServers: caps.mcpServers } : {}),
          ...(caps?.plugins?.length ? { plugins: caps.plugins } : {}),
          hooks: {
            PreToolUse: [{ hooks: preToolHooks }],
            ...(lock ? { PostToolUse: [{ hooks: [lock.post] }] } : {}),
          },
          ...(ask
            ? {
                canUseTool: async (name, input, { signal, toolUseID }) => {
                  return new Promise<PermissionResult>((settle) => {
                    const id = toolUseID || randomUUID();
                    pending.set(id, { name, input, settle });
                    console.log(`  [bridge] waiting on ${name} (${id})`);
                    send(task, { type: "ask", id, name, input });
                    signal.addEventListener("abort", () => {
                      if (!pending.delete(id)) return;
                      settle({ behavior: "deny", message: "The operator stopped the turn.", interrupt: true });
                    });
                  });
                },
              }
            : { permissionMode: "bypassPermissions" as const }),
          systemPrompt: {
            type: "preset",
            preset: "claude_code",
            append:
              `You are answering in a drawer beside BasicOps task ${task}. The folder \`${bound.workdir}\` on this Mac is that task's workspace. ` +
              `Do the work there, then reply with a short summary of what you changed and what you ran. ` +
              (ask
                ? `Your file and shell calls are shown to the operator for approval as you make them, so work in small, obvious steps.`
                : `The operator is watching every tool call as you make it, so work in small, obvious steps.`) +
              taskBrief(context.get(task), basicopsReader) +
              // The agent's standing rules and its operator's instructions,
              // re-read every turn so the drawer follows the same vault the
              // agent does without a restart.
              (rules ? `\n\n${rules.build([])}` : "") +
              (caps?.instructions ? `\n\n## Your operator's instructions\nFollow these unless they conflict with the rules above:\n${caps.instructions}` : "") +
              (connectors.length ? `\n\n${conn.prompt}` : "") +
              (chrome ? `\n\n${chrome.prompt}` : ""),
          },
          maxTurns: 60,
          pathToClaudeCodeExecutable: claudePath,
          // Load no Claude Code settings. Otherwise the operator's own
          // ~/.claude allowlist decides what runs unprompted, and a tool they
          // allowed themselves long ago would never reach the drawer's
          // approval. `--setting-sources` also stops claude.ai connectors
          // loading at all, so when some are allowed we pass the env instead
          // and let the hook do the gating.
          // The agent's own environment goes either way: its skills need the
          // same credentials whether or not connectors are in play.
          ...(connectors.length
            ? { env: { ...conn.env, ...setup.env } }
            : { settingSources: [] as [], env: { ...process.env, ...setup.env } as Record<string, string> }),
          stderr: (d: string) => {
            const line = d.trim();
            if (line) console.error(`  [claude stderr] ${line}`);
          },
        },
      })) {
        const sid = (m as any).session_id;
        if (sid && sid !== bindings.get(task)?.sessionId) {
          // The folder may be the parent's or the project's; the session is
          // this task's own. `from` keeps that distinction, so writing the
          // session here does not quietly pin an inherited folder.
          bindings.set(task, { workdir: bound.workdir, sessionId: sid, from: bound.inheritedFrom, agent: setup.name });
        }

        if (m.type === "stream_event") {
          const ev: any = (m as any).event;
          if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta") {
            streamed = true;
            send(task, { type: "text", text: ev.delta.text });
          }
        } else if (m.type === "assistant") {
          for (const block of (m as any).message?.content ?? []) {
            // Anything not auto-allowed arrives as an `ask` carrying the same
            // call, so announcing it here too would show it to the operator twice.
            if (block?.type === "tool_use" && AUTO_OK.includes(block.name)) send(task, { type: "tool", name: block.name, input: block.input });
            // Only when the deltas didn't arrive (partial messages unsupported,
            // or a cached reply): otherwise this would repeat what was typed.
            else if (block?.type === "text" && !streamed && block.text) send(task, { type: "text", text: block.text });
          }
          streamed = false;
        } else if (m.type === "result") {
          const r: any = m;
          send(task, {
            type: "turn",
            state: "done",
            subtype: r.subtype,
            turns: r.num_turns,
            cost: r.total_cost_usd,
            sessionId: bindings.get(task)?.sessionId,
          });
        }
      }
    } catch (e: any) {
      const stopped = abort.signal.aborted;
      console.error(`  [bridge] turn ${stopped ? "stopped" : "failed"}: ${e.message}`);
      send(task, { type: "turn", state: stopped ? "stopped" : "error", error: stopped ? undefined : e.message });
    } finally {
      flush(task);
      for (const [, p] of pending) p.settle({ behavior: "deny", message: "The turn ended.", interrupt: true });
      runs.delete(task);
    }
  }

  const body = (req: http.IncomingMessage) =>
    new Promise<any>((res, rej) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
        // A megabyte was plenty for text. A pasted screenshot is not text:
        // base64 adds a third again, and the per-image cap above is what
        // actually keeps a turn sane. This only has to be bigger than that.
        if (raw.length > MOST_IMAGES * BIGGEST_IMAGE * 1.4) rej(new Error("body too large"));
      });
      req.on("end", () => {
        try {
          res(raw ? JSON.parse(raw) : {});
        } catch {
          rej(new Error("body is not JSON"));
        }
      });
      req.on("error", rej);
    });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const origin = req.headers.origin;
    if (origin && allowed(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    const json = (code: number, payload: unknown) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    if (req.method === "OPTIONS") {
      const extra: Record<string, string> = { "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
      // A page on a public site reaching 127.0.0.1 is a Private Network Access
      // request: Chrome preflights it and needs this header, or the drawer in
      // the real app can't call the bridge at all.
      if (req.headers["access-control-request-private-network"] === "true") {
        extra["Access-Control-Allow-Private-Network"] = "true";
      }
      res.writeHead(204, extra);
      return res.end();
    }

    // Static files are public: they can do nothing without a token.
    const file = STATIC[url.pathname];
    if (file && req.method === "GET") {
      try {
        res.writeHead(200, { "Content-Type": file.type });
        return res.end(readFileSync(join(ROOT, file.path), "utf8"));
      } catch {
        return json(500, { error: `${file.path} not found under ${ROOT}` });
      }
    }

    const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if ((bearer || url.searchParams.get("t")) !== cfg.token) return json(401, { error: "bad or missing bridge token" });

    const task = String(url.searchParams.get("task") ?? "");

    if (url.pathname === "/events" && req.method === "GET") {
      if (!task) return json(400, { error: "task is required" });
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write(`retry: 2000\n\n`);
      /**
       * The first thing a watcher gets is everything the task has said.
       *
       * The panel drops its stream when you move to another task, and the turn
       * carries on without it, so what it holds in memory is only true up to
       * the moment it left. Sending the scrollback down the same connection,
       * ahead of the live events, is what makes coming back safe: there is no
       * window between reading the past and hearing the present.
       *
       * `typing` is the reply being written right now, which has not been
       * flushed to the scrollback yet. Without it a reply rejoined halfway
       * would be missing its opening.
       */
      res.write(`data: ${JSON.stringify({ type: "sync", said: said(task), typing: typed.get(task) ?? "" })}\n\n`);
      const set = clients.get(task) ?? new Set();
      set.add(res);
      clients.set(task, set);
      const keepalive = setInterval(() => res.write(`: ping\n\n`), 25_000);
      // Saying where the watcher came from makes it obvious whether the side
      // panel is talking (chrome-extension://…) or a leftover tab is.
      console.log(`[bridge] watching task ${task} from ${origin ?? "unknown"} (${set.size} open)`);
      req.on("close", () => {
        clearInterval(keepalive);
        set.delete(res);
        if (!set.size) clients.delete(task);
      });
      return;
    }

    if (req.method !== "POST") {
      if (url.pathname === "/state") {
        if (!task) return json(400, { error: "task is required" });
        const b = boundFor(task);
        const run = runs.get(task);
        return json(200, {
          task,
          workdir: b?.workdir ?? null,
          inheritedFrom: b?.inheritedFrom ?? null,
          parents: parents.get(task) ?? [],
          trail: trails.get(task) ?? [],
          project: projectOf.get(task) ?? null,
          projectName: projectNames.get(projectOf.get(task) ?? "") ?? "",
          // Named rather than keyed, so the drawer can say "from project Foo"
          // without knowing how the bridge keys its table.
          inheritedName: b?.inheritedFrom ? sourceName(b.inheritedFrom) : null,
          sessionId: b?.sessionId ?? null,
          busy: !!run,
          // So a drawer that was closed mid-turn can show the prompt it missed.
          pending: [...(run?.pending ?? [])].map(([id, p]) => ({ id, name: p.name, input: p.input })),
        });
      }
      if (url.pathname === "/history") {
        if (!task) return json(400, { error: "task is required" });
        return json(200, { task, said: said(task) });
      }

      // The drawer's recent list. Not task-scoped: it is the same list
      // whichever task is open.
      if (url.pathname === "/recent") return json(200, { tasks: recent() });

      if (url.pathname === "/preview") {
        const target = String(url.searchParams.get("url") ?? "");
        try {
          return json(200, await preview(target));
        } catch (e: any) {
          return json(400, { error: e.message });
        }
      }
      return json(404, { error: "not found" });
    }

    let payload: any;
    try {
      payload = await body(req);
    } catch (e: any) {
      return json(400, { error: e.message });
    }
    /**
     * Add a folder to the drawer's own scope, because the operator said so.
     *
     * This is the drawer's list, kept beside its sessions. The agent's config
     * is not touched, so saying yes here never widens what the agent may do on
     * its own runs.
     */
    if (url.pathname === "/allow") {
      const checked = checkDir(payload.workdir);
      if ("error" in checked) return json(400, { error: checked.error });
      added.set(checked.dir, checked.dir);
      console.log(`[bridge] folder added by the operator: ${checked.dir}`);
      return json(200, { workdir: checked.dir, dirs: fenceDirs() });
    }


    const id = String(payload.task ?? task ?? "");
    if (!id) return json(400, { error: "task is required" });

    /**
     * Open a real folder picker, on the Mac, and return what was chosen.
     *
     * A browser cannot do this: `showDirectoryPicker` hands back a handle with
     * no path, and `webkitdirectory` gives relative names. But the bridge is
     * already running on the machine whose folders we are choosing, so it can
     * just ask macOS. The typed field stays for anyone whose bridge is not
     * sitting in front of them.
     */
    if (url.pathname === "/pick") {
      if (process.platform !== "darwin") return json(501, { error: "The picker is macOS only. Type the path instead." });
      const chosen = await new Promise<{ path?: string; error?: string }>((done) => {
        execFile(
          "osascript",
          ["-e", "activate", "-e", 'POSIX path of (choose folder with prompt "Folder for this task")'],
          { timeout: 120_000 },
          (err, stdout) => {
            // Cancelling is not a failure, it just means no folder.
            if (err) return done({ error: /canceled/i.test(String(err)) ? "" : "The picker didn't open." });
            done({ path: stdout.trim().replace(/\/$/, "") });
          },
        );
      });
      if (!chosen.path) return json(chosen.error ? 500 : 200, chosen.error ? { error: chosen.error } : { workdir: null });
      return json(200, { workdir: chosen.path });
    }

    /**
     * What the task says, from whoever mounted the drawer. They have the task
     * on screen and the credentials to read it; the bridge has neither.
     */
    if (url.pathname === "/context") {
      /**
       * Where this task is open, so the recent list can go back to it.
       *
       * Recorded for every task the panel reports, worked or not, because the
       * URL is only on offer while the task is actually open. Only BasicOps
       * URLs: this is handed straight to a tab later, and the panel is not the
       * place to learn that from somewhere else.
       */
      const seen = typeof payload.url === "string" ? payload.url.trim() : "";
      if (seen && /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.basicops\.com\//i.test(seen) && urls.get(id) !== seen) {
        urls.set(id, seen);
      }
      if (Array.isArray(payload.parents)) {
        const chain = payload.parents.filter((x: unknown) => typeof x === "string" && /^\d+$/.test(x)) as string[];
        if (chain.length) parents.set(id, chain);
        else parents.delete(id);
      }
      if (Array.isArray(payload.trail)) {
        const names = payload.trail.filter((x: unknown) => typeof x === "string" && x.trim()) as string[];
        if (names.length) trails.set(id, names);
        else trails.delete(id);
      }
      // Which project the task is open inside, if the page is showing one.
      if ("project" in payload) {
        const project = typeof payload.project === "string" && /^\d+$/.test(payload.project) ? payload.project : "";
        if (project) {
          projectOf.set(id, project);
          const pname = typeof payload.projectName === "string" ? payload.projectName.trim() : "";
          if (pname && projectNames.get(project) !== pname) projectNames.set(project, pname);
        } else {
          // Opened from My Tasks or a feed, where nothing says which project
          // it belongs to. Forgetting is right: a task's project is read from
          // the page, never remembered from the last time it was on screen.
          projectOf.delete(id);
        }
      }

      const title = typeof payload.title === "string" ? payload.title.trim() : "";
      const description = typeof payload.description === "string" ? plainText(payload.description) : "";
      if (!title && !description) {
        context.delete(id);
        return json(200, { task: id, context: null, parents: parents.get(id) ?? [] });
      }
      context.set(id, { title, description });
      if (title && names.get(id) !== title) names.set(id, title);
      console.log(`[bridge] task ${id} is "${title}" (${description.length} chars of description)`);
      return json(200, { task: id, context: { title, description: description.length } });
    }

    if (url.pathname === "/bind") {
      /**
       * Anchor the folder to the whole project rather than this one task, so
       * every task opened inside that project inherits it. The project comes
       * from the page, not from the operator: there is no project to anchor to
       * unless one is actually open.
       */
      const whole = payload.scope === "project";
      const project = whole ? projectOf.get(id) : undefined;
      if (whole && !project) {
        return json(400, { error: "No project is open for this task. Open it inside its project, or bind the task itself." });
      }
      const key = whole ? projectKey(project!) : id;

      const checked = checkDir(payload.workdir);
      if ("error" in checked) return json(400, { error: checked.error });
      const dirs = fenceDirs(agentFor(id));
      if (dirs.length && !fenceRoots(dirs, []).some((r) => checked.dir === r || checked.dir.startsWith(r + "/"))) {
        // Not a refusal so much as a question: the operator can say yes.
        return json(400, {
          error: `${checked.dir} is outside this drawer's folders.`,
          offer: checked.dir,
          dirs,
        });
      }
      const prev = bindings.get(key);
      // The folder is part of a session's identity: a session started elsewhere
      // can't be resumed here, so moving the folder starts a new thread.
      const sessionId = prev && prev.workdir === checked.dir ? prev.sessionId : undefined;
      // The agent belongs to the session, so it travels with it: dropped
      // here, a carried-over thread would look like it had never run.
      bindings.set(key, { workdir: checked.dir, sessionId, agent: sessionId ? prev?.agent : undefined });
      // Binding a folder counts as working on it: it is deliberate, and it is
      // the one thing you have to do before a task can do anything at all.
      if (!whole) touch(id);
      // No session carried over means a new thread, so the old scrollback
      // belongs to a conversation the agent can no longer see.
      if (!whole && !sessionId) transcripts.delete(id);
      if (whole) {
        // This task may have its own folder, which still wins. Say so rather
        // than let the header look as if nothing happened.
        const own = bindings.get(id);
        console.log(`[bridge] ${sourceName(key)} → ${checked.dir} (every task opened inside it)`);
        const now = boundFor(id);
        send(id, { type: "bound", workdir: now?.workdir ?? null, sessionId: now?.sessionId ?? null });
        return json(200, {
          project: project,
          workdir: checked.dir,
          anchored: true,
          overridden: !!(own?.workdir && !own.from),
        });
      }
      console.log(`[bridge] task ${id} → ${checked.dir}${sessionId ? ` (session ${sessionId})` : " (new session)"}`);
      send(id, { type: "bound", workdir: checked.dir, sessionId: sessionId ?? null });
      return json(200, { task: id, workdir: checked.dir, sessionId: sessionId ?? null });
    }

    if (url.pathname === "/message") {
      const text = String(payload.text ?? "").trim();
      let images: Shot[];
      try {
        images = shots(payload.images);
      } catch (e: any) {
        return json(400, { error: e.message });
      }
      // A screenshot on its own is a real message: "look at this". The model
      // needs something in the text block, so say what was actually sent.
      const words = text || (images.length ? (images.length === 1 ? "Have a look at this image." : `Have a look at these ${images.length} images.`) : "");
      if (!words) return json(400, { error: "text is required" });

      /**
       * Typing while it works is how you correct a turn that has gone the
       * wrong way, and the correction is worth nothing after the work it was
       * meant to prevent. So the message stops this task's own turn and takes
       * its place, which is what the operator was asking for when they typed
       * "stop" into the box three times and were told to stop it.
       *
       * Only this task's own run. Another task working in the same folder is
       * somebody else's turn and still refuses.
       */
      const own = runs.get(id);
      if (own && payload.interrupt) {
        own.abort.abort();
        if (!(await settled(id, 15_000))) {
          return json(409, { error: "The turn won't stop. Give it a moment, then try again." });
        }
      }

      const why = blocked(id);
      if (why) return json(409, { error: why });
      // Talking to a task is what makes it recent. After the refusals above,
      // so a turn that never started does not put the task in the list.
      touch(id);
      remember(id, "you", text);
      // The scrollback is text, and these images are never written anywhere,
      // so a replay can only say one came with the message. Better than a
      // reply about a screenshot sitting under a message that mentions none.
      if (images.length) remember(id, "note", images.length === 1 ? "With one pasted image." : `With ${images.length} pasted images.`);
      // Run in the background: the reply arrives on the task's SSE stream.
      runTurn(id, words, images).catch((e) => send(id, { type: "turn", state: "error", error: e.message }));
      return json(202, { task: id, accepted: true });
    }

    if (url.pathname === "/approve") {
      const run = runs.get(id);
      const p = run?.pending.get(String(payload.id ?? ""));
      if (!run || !p) return json(404, { error: "no pending approval with that id" });
      run.pending.delete(String(payload.id));
      p.settle(
        payload.allow
          ? { behavior: "allow", updatedInput: p.input }
          : { behavior: "deny", message: String(payload.reason ?? "The operator declined this."), interrupt: !payload.reason },
      );
      return json(200, { ok: true });
    }

    if (url.pathname === "/reset") {
      const b = bindings.get(id);
      if (!b) return json(404, { error: "that task has no folder bound" });
      if (runs.has(id)) return json(409, { error: "stop the running turn first" });
      bindings.set(id, { workdir: b.workdir, from: b.from });
      transcripts.delete(id);
      console.log(`[bridge] task ${id} session cleared (folder kept: ${b.workdir})`);
      send(id, { type: "bound", workdir: b.workdir, sessionId: null });
      return json(200, { task: id, workdir: b.workdir, sessionId: null });
    }

    if (url.pathname === "/stop") {
      const run = runs.get(id);
      if (!run) return json(404, { error: "nothing running for that task" });
      run.abort.abort();
      return json(200, { ok: true });
    }

    return json(404, { error: "not found" });
  });

  return new Promise((res, rej) => {
    server.once("error", rej);
    // Loopback only. Anything that can reach this port can run shell commands.
    server.listen(port, "127.0.0.1", () => {
      console.log(`[bridge] listening on http://127.0.0.1:${port}`);
      console.log(`[bridge] panel:  http://127.0.0.1:${port}/?t=${cfg.token}`);
      console.log(`[bridge] drawer: http://127.0.0.1:${port}/demo?t=${cfg.token}`);
      const all = fenceDirs();
      console.log(`[bridge] folders: ${all.length ? all.join(", ") : "(any, set allowedDirs in bridge.json to fence it)"}`);
      if (added.size) console.log(`[bridge]   ${added.size} of those you added from the drawer`);
      /**
       * One block per agent, because a bridge serving two workspaces has two
       * of everything below, and a single line saying "agent: roy-claude"
       * while MarineGrade tasks run as something else is how you end up
       * debugging the wrong agent for an hour.
       */
      for (const name of agentNames()) {
        const where = Object.entries(cfg.agents ?? {})
          .filter(([, a]) => a === name)
          .map(([key]) => key);
        const fallback = name === cfg.agent ? ["every other workspace"] : [];
        const s = setupFor(name);
        console.log(`[bridge] agent: ${name ?? "(none, the drawer has its own capabilities)"} → ${[...where, ...fallback].join(", ") || "nothing"}`);
        console.log(`[bridge]   claude: ${s.claudePath}`);
        // Names only. A value here would be a credential in a log the operator
        // reads over somebody's shoulder.
        const envNames = Object.keys(s.env);
        if (envNames.length) console.log(`[bridge]   env: ${envNames.join(", ")}`);
        if (s.caps) {
          const servers = Object.keys(s.caps.mcpServers ?? {});
          console.log(`[bridge]   mcp servers: ${servers.length ? servers.join(", ") : "none"}`);
          console.log(`[bridge]   plugins: ${s.caps.plugins?.length ? s.caps.plugins.map((pl) => pl.path).join(", ") : "none"}`);
          if (s.caps.operatorBasicops) console.log(`[bridge]   workplace: ${s.caps.operatorBasicops.workplaceUrl}`);
          else console.log(`[bridge]   workplace: (none, nothing stops a turn writing to the wrong one)`);
        }
        console.log(
          `[bridge]   connectors: ${s.connectors.length ? s.connectors.join(", ") : "(none, every claude.ai connector is denied)"}`,
        );
        console.log(
          `[bridge]   approvals: ${s.ask ? "every write and shell call asks first" : "off, matching the agent (the fence and hooks still apply)"}`,
        );
        const dirs = fenceDirs(name);
        if (dirs.length) console.log(`[bridge]   folders: ${dirs.join(", ")}`);
      }
      console.log(`[bridge] bound tasks: ${bindings.size || "none yet"}`);
      res(port);
    });
  });
}
