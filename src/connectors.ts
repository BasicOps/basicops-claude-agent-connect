/**
 * The operator's claude.ai connectors (Gmail, Google Calendar, ...) for turns
 * the operator triggers. Any other BasicOps user's turn never loads them.
 *
 * claude.ai connectors belong to the Claude account the agent runs as. They
 * load only when (a) the Claude Code binary is new enough (the SDK's bundled
 * one isn't, so we run the installed `claude`), (b) ENABLE_CLAUDEAI_MCP_SERVERS
 * is set, and (c) no --setting-sources flag is passed. Every connector on the
 * account loads, so a PreToolUse hook (which also runs in bypassPermissions
 * coding mode) denies any claude.ai tool outside the configured allowlist.
 *
 * Gmail sending needs an explicit two-step approval enforced by that hook, not
 * just the prompt: the agent drafts and asks; send tools unlock only on the
 * operator's next message, and only if that message is an explicit "send".
 */
import { execFileSync } from "node:child_process";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";

const CLAUDE_AI_PREFIX = "mcp__claude_ai_";

/** "Google Calendar" → "mcp__claude_ai_Google_Calendar" (the connector's tool-name prefix). */
export const connectorPrefix = (name: string) => `${CLAUDE_AI_PREFIX}${name.replace(/[^A-Za-z0-9_-]/g, "_")}`;

type Policy = { blocked: string[]; send: string[]; draft: string[]; rules: string };

/** Per-connector guardrails. Connectors without a policy are allowed as-is. */
const POLICIES: Record<string, Policy> = {
  Gmail: {
    blocked: ["trash_message", "trash_thread", "mark_message_spam", "mark_thread_spam", "delete_label"],
    send: ["send_message", "reply", "forward", "delete_draft"],
    // Drafting or showing drafts arms the send approval for the operator's next message.
    draft: ["create_draft", "update_draft", "list_drafts", "get_draft"],
    rules:
      `Gmail: search and read mail, and create or update drafts, freely. Sending is locked until the operator approves. ` +
      `To send: create one draft per email, then reply with a short list (each recipient, the subject, and the first line) and ask the operator to reply "send". ` +
      `Before asking for "send", re-read the drafts (list_drafts) so you report exactly what will go out, including any edits the operator made in Gmail. ` +
      `Never trash mail, mark it as spam, or delete labels.`,
  },
};
/** Policy by connector family, so "Gmail - Basicops" gets the Gmail guardrails. */
const policyFor = (name: string): Policy | undefined =>
  POLICIES[name] ?? Object.entries(POLICIES).find(([family]) => name.startsWith(`${family} `))?.[1];

const APPROVED_SEND_RULES =
  `The operator just approved sending the drafts from your previous reply. Send exactly those emails, ` +
  `unchanged: send_message with the same to, subject and body (or reply / forward for a draft that answers an existing thread). ` +
  `Delete each draft once it's sent, then report what went out.`;

/**
 * An explicit go-ahead to send, allowing surrounding text ("ok I fixed Jason's
 * address. Go ahead and send them."). Questions, negations and change requests
 * ("can you send them to...", "don't send yet", "send but change the subject") never count.
 */
export function isSendApproval(text: string): boolean {
  const t = text.replace(/@[\w.-]+/g, "").replace(/\s+/g, " ").trim();
  if (/\?|\b(don'?t|do not|not yet|wait|hold|stop|cancel|instead|change|but|can you|could you|would you)\b/i.test(t)) return false;
  return /^(send|approved?)[\s.!]*$/i.test(t) ||
    /\b(send (it|them|those|these|all|now|the (emails?|drafts?|messages?))|go ahead( and send)?|approved?)\b/i.test(t);
}

/** The installed `claude` binary: config `claudeCodePath`, else the one on PATH. */
export function resolveClaudeExecutable(configured?: string): string | undefined {
  if (configured) return configured;
  try {
    return execFileSync("which", ["claude"], { encoding: "utf8", timeout: 5000 }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export type TurnConnectors = {
  env: Record<string, string>;
  allowedTools: string[];
  prompt: string;
  /** Tool names that count as "drafted something to send" (arms the approval step). */
  draftTools: string[];
  /** True when this tool call drafted something to send (also covers drafts made through a gateway). */
  isDraftCall: (tool: string, input: unknown) => boolean;
  hook: HookCallback;
};

/**
 * A gateway connector exposes many services behind tool_list / tool_schema /
 * tool_invoke, so allowing the connector alone would allow every service. List
 * it as "Name: service1, service2" (e.g. "MarineGrade MCP: gmail-basicops") and
 * the hook only lets calls through whose `server` argument is on that list.
 */
const GATEWAY_TOOLS = ["tool_list", "tool_schema", "tool_invoke"];
/** tool_invoke on a gateway in the agent's own mcpServers, e.g. mcp__marinegrade-mcp__tool_invoke. */
const SELF_GATEWAY_INVOKE = /^mcp__[^_].*__tool_invoke$/;
type Gateway = { name: string; services: string[] };
function parseConnector(entry: string): { name: string; gateway?: Gateway } {
  const i = entry.indexOf(":");
  if (i < 0) return { name: entry.trim() };
  const name = entry.slice(0, i).trim();
  const services = entry.slice(i + 1).split(",").map((x) => x.trim()).filter(Boolean);
  return { name, gateway: { name, services } };
}
/** Gateway services get the policy of their family: "gmail-basicops" → Gmail. */
const servicePolicy = (service: string): Policy | undefined =>
  Object.entries(POLICIES).find(([family]) => service.toLowerCase().startsWith(family.toLowerCase()))?.[1];

/** Options for a turn the operator triggered. `approvedSend` unlocks the send tools for this turn only. */
export function connectorsForTurn(entries: string[], approvedSend: boolean): TurnConnectors {
  const parsed = entries.map(parseConnector);
  const allowed = parsed.map((c) => c.name);
  const prefixes = allowed.map(connectorPrefix);
  const gateways = new Map<string, Gateway>(); // tool-name prefix -> gateway
  for (const c of parsed) if (c.gateway) gateways.set(connectorPrefix(c.name), c.gateway);
  const denied = new Map<string, string>(); // tool name -> reason
  const draftTools: string[] = [];
  const rules: string[] = [];
  for (const name of allowed) {
    const p = policyFor(name);
    if (!p) continue;
    const pre = connectorPrefix(name);
    for (const t of p.blocked) denied.set(`${pre}__${t}`, `${name} ${t} is never allowed for this agent.`);
    if (!approvedSend) {
      for (const t of p.send)
        denied.set(`${pre}__${t}`, `Sending is locked. Draft the email(s), show the operator the list, and ask them to reply "send".`);
    }
    draftTools.push(...p.draft.map((t) => `${pre}__${t}`));
    rules.push(p.rules);
  }
  const gatewayDrafts = new Set<string>(); // "service/tool" pairs that arm the send approval
  for (const g of gateways.values()) {
    for (const svc of g.services) {
      const p = servicePolicy(svc);
      if (!p) continue;
      for (const t of p.draft) gatewayDrafts.add(`${svc}/${t}`);
      rules.push(`${p.rules} (Through the ${g.name} gateway, these are the ${svc} service's tools, called with tool_invoke.)`);
    }
  }
  if (approvedSend && (draftTools.length || gatewayDrafts.size)) rules.push(APPROVED_SEND_RULES);

  /** Why a gateway call is denied, or undefined when it may run. */
  const gatewayDenial = (g: Gateway, tool: string, input: any): string | undefined => {
    if (!GATEWAY_TOOLS.includes(tool)) return `${g.name} ${tool} is not allowed for this agent.`;
    const server = typeof input?.server === "string" ? input.server : "";
    if (!g.services.includes(server))
      return server
        ? `The ${server} service in ${g.name} is not enabled for this agent. Allowed: ${g.services.join(", ")}.`
        : `Always pass server (one of: ${g.services.join(", ")}) when using ${g.name}.`;
    if (tool !== "tool_invoke") return undefined;
    return serviceDenial(server, input);
  };
  /** The service's own guardrails (Gmail: no trash, send only once approved), for any gateway. */
  const serviceDenial = (server: string, input: any): string | undefined => {
    const p = servicePolicy(server);
    const name = String(input?.toolName ?? "");
    // Gateways may name tools differently, so also match by pattern.
    if (p?.blocked.includes(name) || (p && /trash|spam|delete_label/i.test(name)))
      return `${server} ${name} is never allowed for this agent.`;
    if (p && (p.send.includes(name) || /send|reply|forward|delete_draft/i.test(name)) && !approvedSend)
      return `Sending is locked. Draft the email(s), show the operator the list, and ask them to reply "send".`;
    return undefined;
  };

  const hook: HookCallback = async (input_) => {
    const input = input_;
    const tool = (input as any).tool_name as string | undefined;
    if (!tool) return {};
    // A gateway the agent connects to itself (an mcpServers entry, limited by
    // the gateway's own group): the gateway decides which services it reaches,
    // and these hooks keep each service's guardrails.
    if (!tool.startsWith(CLAUDE_AI_PREFIX) && SELF_GATEWAY_INVOKE.test(tool)) {
      const input = (input_ as any).tool_input;
      const why = serviceDenial(String(input?.server ?? ""), input);
      if (!why) return {};
      console.log(`  [connectors] denied ${tool} ${input?.server}/${input?.toolName}`);
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } };
    }
    if (!tool.startsWith(CLAUDE_AI_PREFIX)) return {};
    const sep = tool.lastIndexOf("__");
    const gw = gateways.get(tool.slice(0, sep));
    const reason = gw ? gatewayDenial(gw, tool.slice(sep + 2), (input as any).tool_input) : denied.get(tool) ??
      (prefixes.some((p) => tool.startsWith(`${p}__`)) ? undefined : `The ${tool.split("__")[1]} connector is not enabled for this agent.`);
    if (!reason) return {};
    console.log(`  [connectors] denied ${tool}`);
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
  };

  return {
    env: { ...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: "true" } as Record<string, string>,
    allowedTools: prefixes,
    prompt:
      `## Your operator's claude.ai connectors\n` +
      `Because your operator triggered this run, you can use their claude.ai connectors: ${allowed.join(", ")}. ` +
      `They act as the operator's own accounts. Their tools are deferred and connect in the background at the start of every run, so they may not be listed yet: ` +
      `always load them with ToolSearch (for example "select:${prefixes[0]}__${gateways.has(prefixes[0]) ? "tool_invoke" : "list_drafts"}"), which waits for a connecting server, before calling them. ` +
      `Never tell the operator a connector is down, dropped or disconnected unless ToolSearch in THIS run found none of its tools, or a call to it returned an error; then quote the error. ` +
      `If ToolSearch finds none of its tools, it isn't connected on the Claude account this agent runs as: tell the operator to reconnect it in claude.ai under Settings > Connectors.\n` +
      [...[...gateways.values()].map((g) =>
        `${g.name} is a gateway: list tools with tool_list, read inputs with tool_schema and call them with tool_invoke, always passing server. You may only use these services in it: ${g.services.join(", ")}. Every other service is off limits.`),
      ...rules,
      `Gmail reached through a gateway (tool_invoke on a gmail service) follows the same Gmail rules: no trash or spam, and sending only after the operator replies "send".`,
      ].map((r) => `- ${r}`).join("\n"),
    draftTools,
    isDraftCall: (tool, input: any) => {
      if (draftTools.includes(tool)) return true;
      if (!tool.startsWith(CLAUDE_AI_PREFIX) && SELF_GATEWAY_INVOKE.test(tool))
        return !!servicePolicy(String(input?.server ?? ""))?.draft.includes(String(input?.toolName ?? ""));
      const sep = tool.lastIndexOf("__");
      return gateways.has(tool.slice(0, sep)) && tool.slice(sep + 2) === "tool_invoke" &&
        gatewayDrafts.has(`${input?.server}/${input?.toolName}`);
    },
    hook,
  };
}
