# Drawer bridge (prototype)

A task-bound Claude session on this Mac. One BasicOps task id = one Claude
session + one folder, remembered across restarts. Switching tasks in the app is
just a different task id on the wire, so the session that answers switches with
it, with nothing inferred from a URL or a front tab.

This is the local half of the BasicOps drawer. The drawer UI is in
[`drawer/drawer.js`](../drawer/drawer.js): one framework-free ES module the app
mounts, with everything inside a shadow root so the app's CSS and the drawer's
can't reach each other.

## Run it

```bash
npm run bridge
```

First run writes `~/.config/basicops-agent/bridge.json` with a generated token
and prints the panel URL. Open it, paste a task id and a folder, and talk.

### Keeping it running

Started by hand, the bridge dies with the terminal or session that started it,
and the panel then says it isn't answering. That happened three times in a day,
each time looking like a broken extension. `launchd/com.basicops.claude-bridge.plist`
is the fix:

```bash
cp launchd/com.basicops.claude-bridge.plist ~/Library/LaunchAgents/ && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.basicops.claude-bridge.plist
```

`RunAtLoad` starts it at login, `KeepAlive` restarts it if it stops. The log is
`~/Library/Logs/basicops-claude-bridge.log`, which survives a reboot, unlike the
scratch folder it used to write to.

It runs the TypeScript through tsx rather than `dist/`, unlike the agent jobs
beside it: the bridge changes daily, and a built copy means a fix silently not
taking until someone remembers to rebuild.

To stop it, or to go back to running it by hand:

```bash
launchctl bootout gui/$(id -u)/com.basicops.claude-bridge
```

`bridge.json`:

| Key | Meaning |
|-----|---------|
| `token` | Shared secret every request carries. Generated for you. |
| `port` | Loopback port. Default 4710. |
| `allowedDirs` | Folders a turn may touch, each carrying its Claude notes folder (see below). Empty means any folder, which is not what you want once this is real. |
| `origins` | Browser origins allowed to call the bridge, e.g. `https://app.basicops.com`. |
| `claudePath` | Claude Code binary. Default: `claude` on PATH. |
| `claudeAiConnectors` | claude.ai connectors a turn may use, by name. Empty (the default) denies every one. |
| `agent` | An agent whose capabilities the drawer takes on, e.g. `"roy-claude"`. |
| `agents` | Which agent to run as in which workspace, keyed by workspace. See below. |
| `approvals` | Ask before every write and shell call. Default: true alone, false with `agent`. |

## Running as an agent

```json
{ "agent": "roy-claude" }
```

The drawer then runs as that agent: its MCP servers, plugins, claude.ai
connector allowlist, standing rules, operator instructions, folder fence,
BasicOps read-only rule and workplace lock, all from
`~/.config/basicops-agent/<agent>.json`. Anything set in `bridge.json` wins,
so the drawer can differ deliberately.

**Based on the agent, not dependent on it.** The folder fence starts from the
agent's list and is the drawer's own from there. Bind a task to a folder
outside it and the drawer asks whether to add it, keeping it in
`bridge.allowed.json`. The agent's config is never edited, so a folder a task
needed once does not widen what the agent may touch on every run of its own.

```
[bridge] agent: roy-claude
[bridge] mcp servers: basicops-taskflow, campaign-previewer
[bridge] workplace: https://taskflow.basicops.com
[bridge] connectors: Claude Docs, Google Docs, ... (no BasicOps among them)
```

This is worth more than it looks. Without it the drawer was a parallel
universe with its own rules, reaching for a BasicOps claude.ai connector
signed into another workspace, while the agent that owns that very folder had
a `basicops-taskflow` MCP server pointed at the right one all along. An agent
you have already configured is a better starting point than a fresh set of
defaults.

### One agent per workspace

One bridge serves every BasicOps workspace you have open, and a workspace has
its own agent: its own BasicOps server, workplace lock, folders and
credentials. `agents` says which is which.

```json
{
  "agent": "roy-claude",
  "agents": {
    "taskflow.basicops.com": "roy-claude",
    "app.basicops.com/491769691082949556": "claude-mac"
  }
}
```

The key is the workspace, taken from the page the task was seen on. Two shapes,
because BasicOps has two: a workspace with its own subdomain is just the host,
and one on the shared host carries its id, since `app.basicops.com` alone would
merge every workspace there into one. `agent` stays as the fallback for a task
whose workspace we were never told, which is what a task bound through the raw
panel rather than the extension looks like.

The startup log says it back to you, one block per agent, because a bridge
serving two workspaces has two of everything and a single line reading
`agent: roy-claude` is how you spend an hour debugging the wrong one:

```
[bridge] agent: roy-claude → taskflow.basicops.com, every other workspace
[bridge]   mcp servers: basicops-taskflow, campaign-previewer, marinegrade-mcp
[bridge]   workplace: https://taskflow.basicops.com
[bridge] agent: claude-mac → app.basicops.com/491769691082949556
[bridge]   mcp servers: basicops-marinegrade
[bridge]   workplace: https://app.basicops.com/491769691082949556
```

Everything that comes from an agent is resolved per turn and cached per agent:
its tools, its rules, its credentials and its folders. So the fence is the
agent's too. A MarineGrade task is refused a BasicOps checkout and a Taskflow
task is refused a Meetingpad one, which is the separation the two agents'
configs always described and the drawer used to ignore.

**A thread belongs to the agent that started it.** A session carries that
agent's MCP servers, fence and workplace lock for its whole life, so a task
whose workspace agent has changed starts a fresh one rather than being handed
to the wrong setup:

```
[bridge] session 4f1c8296 ran as roy-claude, this task now runs as claude-mac; starting fresh
```

Folders you add from the drawer stay the drawer's own, shared by every agent.
That is deliberate: it is your list, not theirs, and it is why `[bridge]
folders:` at the top is wider than any one agent's.

### Authenticating an agent's BasicOps server

The BasicOps MCP endpoint works out both the agent and the workspace from the
key alone: the `?agent=` and `?workplace=` URL parameters are ignored. So which
workspace a server reaches is decided by whose key it carries, and
`scripts/basicops-agent-headers.mjs` hands it over without a second copy of the
secret:

```json
"mcpServers": {
  "basicops-marinegrade": {
    "type": "http",
    "url": "https://app.basicops.com/mcp",
    "headersHelper": "node /abs/path/scripts/basicops-agent-headers.mjs claude-mac"
  }
},
"operatorBasicops": {
  "server": "basicops-marinegrade",
  "workplaceUrl": "https://app.basicops.com/491769691082949556"
}
```

The helper reads `BASICOPS_API_KEY` from `~/.config/basicops-agent/<agent>.env`,
the same file the agent's launchd job sources. An `authToken` in the JSON would
work too, and would mean the same key in two files with one of them eventually
being the stale one.

### Approvals

Running as an agent means running the way that agent runs. Roy does not stop
and ask before each tool call, so neither does a drawer matching it: the fence,
the connector allowlist, the BasicOps read-only rule and the workplace lock do
the gating, and they are hooks, which run whatever the permission mode. Set
`"approvals": true` to get the per-call cards back.

With no agent configured the drawer asks, because a drawer acting unseen is
worse than one that asks.

### Subtasks

A subtask with no folder of its own works in its parent's. The session is
still the subtask's own, so it gets its own thread in the same checkout, and
the header says `(from #<parent>)`. Binding the subtask directly overrides it.

Finding the parent takes two routes, because neither covers everything:

1. **The overlay stack**, `?ol-…/3936.<parent>/…/3936.<child>/…`, when you
   opened the child on top of its parent. Ids, so exact.
2. **The breadcrumb**, `.breadcrumb .breadcrumb-link`. Walk down the task tree
   instead and the URL names one task with no chain at all, which is how a
   subtask ended up with no folder. The breadcrumb is there either way, but it
   carries only names, so the bridge matches them against task names it has
   been told. It knows a task's name once you have opened it; `bridge.names.json`
   keeps that across restarts.

The API does not help here: `get_task` returns the project, not the parent
task, so the parent can only be found from what is on screen.

### The agent's own skills are inside the fence

A turn gets the agent's skill plugins, so the Skill tool is offered and every
skill's description is in the prompt. The bridge used to pass no plugin paths
to `fenceRoots`, so opening one was then denied: the agent was told what it
could do and refused when it tried.

Plugin skills are usually symlinks, often a chain of them, ending in an
Obsidian vault:

    plugins/roy-claude/skills/pinpoint
      → ~/.claude/skills/pinpoint
        → ~/Obsidian/…/75 Skills/pinpoint

`fenceRoots` resolves each one, so linking a skill into the agent's plugin
grants exactly that skill's folder. Nothing else in the vault opens up, which
makes a symlink the way to give an agent one skill rather than a whole vault.

One rough edge: a Bash command naming a path that contains a space is cut at
the space before the check, so `…/75 Skills/pinpoint` is read as `…/75` and
refused. Reaching the same folder through its `~/.claude/skills/<name>` link
has no space in it and works. The failure is a refusal rather than a hole, so
it stays until the shell path matching is worth rewriting.

### An allowed folder carries its notes

Claude Code does not keep a project's memory in the project. It lives in
`~/.claude/projects/<the folder's path, with every character that is not a
letter, digit or dash turned into one>/memory`, and the index is loaded into
every session that starts in that folder.

So a fenced turn was handed a list of what it remembered and then refused when
it read any of it: a turn in `~/src/Basicops-GTM` could see that
`linkedin-strategy-2026-10.md` existed and not open it, because the notes are
under `~/.claude`, not `~/src`. Each allowed folder now brings that one folder
with it.

Only `memory/`. The rest of `~/.claude/projects/<folder>/` is session
transcripts: a record of the work, not something the work needs. It is named
even when it does not exist yet, so an agent can write its first note.

### Anchoring a folder to a project

A folder bound to a task is that task's. A folder anchored to a project is
every task's, for every task opened inside it.

Tick **All of `<project>`** in the bind row and the folder is stored against
the project instead of the task. The checkbox only appears when a project is
actually open, because only then does the page say which one it is.

The order a task's folder is decided in, nearest first:

1. a folder bound to the task itself
2. the nearest ancestor task's, by overlay id, then by breadcrumb name
3. the project's

The session is always the task's own, so every task gets its own thread in the
shared checkout.

A folder a task only inherited is re-read every turn, not frozen the first time
it runs. Re-anchor the project and its tasks follow. A folder bound to the task
directly always wins, and anchoring says so when it is being overridden.

The project id is read from the task's own URL, which carries it twice and
agrees with itself:

    /c/v95402-69636/project-tasks-main/list/l2214578/…/projects/a69636

The same task opened through **My Tasks** has neither form, so it reports no
project and inherits nothing. That is correct rather than a gap: nothing on
screen says which project it belongs to, and guessing would bind a folder on a
hunch. Open the task inside its project and it picks the anchor up.

Project names are kept in `bridge.projects.json`, only so the drawer can say
"from project Foo" after a restart.

### The task's name

The drawer shows the task's name, with its number as small print. The name is
read off the page, which is the point: a wrong task is visible.

There is **one `.task-title` per open panel, not one per screen**. Open a task
over a list and the list's own task-details stays behind it, in the DOM and
still laid out, so `querySelector(".task-title")` returns the task you are not
looking at. The same goes for `.breadcrumb`: each panel has its own, and
running them together put a covered panel's project at the head of the chain.
Both now take the last one laid out, which is the panel on top.

That assumption cost real data. With "Refine Copy" open over "Campaign 5 of
8", the bridge recorded each task under the other's name, and the breadcrumb
offered a foreign project's name to inherit a folder from. Verified against
the live app: two `.task-title` nodes, both laid out, the first one wrong.

### The conversation survives a reload

The panel keeps a task's turns in memory. The session behind them outlives the
panel, so reloading the extension, closing the panel or restarting Chrome used
to leave the agent answering "as I said in my last reply" above a blank drawer.

The bridge now records what the drawer showed, in `bridge.transcripts.json`.
It is also readable on its own at `GET /history?task=&t=`, but the panel does
not ask: the record arrives down the event stream instead, as the first event
on every connection (see below).

It holds the last 200 entries per task: your messages, the agent's replies,
tool lines and notes. Not tool results, not the system prompt, not thinking.
This is the drawer's scrollback, not a second copy of the session.

Starting a new session clears it, through `/reset` or by binding a different
folder. The old scrollback belongs to a conversation the agent can no longer
see, and leaving it on screen would be the same lie in reverse.

The durable record still belongs in the task thread. This is so the panel and
the agent agree about what was said.

### Walking away mid-turn

The turn belongs to the bridge, not to the panel. Moving to another task in
BasicOps drops the panel's stream, and the agent keeps working regardless, so
whatever the panel is holding in memory stopped being true the moment it left.
It used to show you that stale copy on your way back: a reply cut off halfway,
or nothing at all where the answer should be.

Every connection to `/events` now opens with a `sync` event carrying the
task's whole scrollback, plus `typing`, the reply being written at this second
and not yet flushed to the scrollback. The panel draws from that and throws
away what it had.

Sending it down the stream rather than fetching it is the point. A separate
request leaves a gap between reading the past and hearing the present, and
anything the agent says inside that gap is lost from the screen for good.
Arriving ahead of the live events on the same connection, there is no gap.

`typing` becomes the row the next deltas are typed into, so a reply you
rejoined halfway reads as one reply rather than restarting from the middle.
The panel still paints its own memory first, to avoid a blank flash, and the
`sync` replaces it a moment later.

Verified live, both ways round: left a turn after 975 characters and came back
to 1831 that continue it exactly, and left another until it had finished and
came back to the whole 7202-character reply.

### How a turn reads

Your own message sits in a box, the way it does in Claude's own chat. Claude's
replies are rendered markdown: headings, lists, tables, bold, inline code,
fenced blocks, rules and http links.

The renderer builds DOM nodes and never touches `innerHTML`. The text comes
from a model that reads tasks, files and the web, so nothing in it is allowed
to become markup. Links that are not `http` or `https` stay as plain text.

Rendering happens when the turn settles, not while it streams. Half a fence or
half a bullet renders as a flicker of wrong shapes, so the text streams plain
and turns into markdown at the end.

## Putting the drawer in the app

```js
import { mountDrawer } from "./drawer.js";

const drawer = mountDrawer({
  bridge: "http://127.0.0.1:4710",
  mount: document.querySelector("#drawer"),
});

// The whole contract: call this on every task route change.
drawer.setTask(task.id);
```

That one call is the app's entire job. The drawer asks the bridge which folder
and session belong to that task, so "which task is this" is never inferred from
a URL or a front tab: the app already knows, and it says so.

`mountDrawer({ bridge, token, task, mount })` returns `{ element, setTask,
destroy }`. Without a `token` the drawer asks for one and keeps it in
localStorage. Add the app's origin to `origins` in `bridge.json` or the browser
will refuse the calls.

Try it at `/demo`: a pretend BasicOps with three tasks, mounting the same
module the real app would.

### Jumping back to a task

A dropdown at the top of the drawer lists tasks you have worked on, newest
first, by name. Choosing one goes to that task.

It picks the task **in the app**, not in the panel: the host is handed the
task's URL, the page then reports whatever task it landed on, and the drawer
follows through the same `setTask` as every other task change. So this adds a
way to reach a task and changes nothing about how the drawer decides which task
it is on. In the side panel the host is four lines of `chrome.tabs.update`; the
drawer itself has no idea what a tab is. Without an `openTask` host, which is
the demo page and the raw panel, it just shows the task in the drawer.

**The URL has to be recorded while the task is open**, because a task URL
cannot be rebuilt from a task id: the `?l=` share token is the id in base 36
plus six more characters that are not ours to produce. So `/context` carries
`url` for every task the panel reports, kept in `bridge.urls.json`, and the
list only offers tasks it has a URL for. A task bound through the raw panel has
none, so it does not appear.

**Opening a task is not working on it.** A task joins the list when a turn runs
on it or a folder is bound to it, which is the difference between a list of
what you are working on and a second browser history. `bridge.worked.json` holds
when each one was last worked, the newest 15 are offered and the newest 60 kept.

Two consequences worth knowing. The list starts empty after this change and
fills as you work, since nothing recorded a URL before. And a task you have
worked on from the raw panel rather than the extension will never appear,
because nothing ever told the bridge where it lives.

### Lock to task

The checkbox by Send pins the panel to the task that's open now. While it is
ticked, `setTask` only takes a note of what the app reports: the session, the
stream and a running turn are left alone. Untick it and the panel catches up
to wherever you have got to, in one step rather than waiting for the app to
report the same task again.

A turn is a conversation with one task's session in one folder, and the usual
reason to go and look at another task mid-turn is to answer something the turn
asked you. Without this the panel follows the browser and throws that
conversation off screen. The header says `locked` alongside the task number,
because while you are off looking at something else that line is the only thing
explaining why the panel is showing a task you are not on.

It can't be ticked with no task open, and it is per panel, not remembered: a
reload comes back unlocked and following the app.

Transcripts are kept in memory per task, so switching away and back shows the
conversation again. A page reload loses them: the bridge streams turns, it
doesn't store them. The durable record belongs in the task thread, which is the
next piece.

## Protocol

| Call | Does |
|------|------|
| `GET /` | the raw protocol tester |
| `GET /demo`, `/drawer.js` | the drawer, and a pretend app to switch tasks in |
| `GET /state?task=` | `{ workdir, sessionId, busy, pending }` |
| `GET /recent` | tasks you have worked on, newest first, with a URL to reach them |
| `GET /events?task=` | SSE: `text`, `tool`, `ask`, `bound`, `turn` |
| `POST /bind` | `{ task, workdir }` bind the task's folder |
| `POST /context` | `{ task, title, description, url }` what the task says, and where it is |
| `POST /pick` | open a folder picker on the Mac, return the path |
| `POST /allow` | `{ workdir }` add a folder to the drawer's own fence |
| `POST /message` | `{ task, text, interrupt, images }` run a turn |
| `POST /approve` | `{ task, id, allow }` answer an approval |
| `POST /reset` | `{ task }` forget the session, keep the folder |
| `POST /stop` | `{ task }` abort the running turn |

`/message` returns 202 and the reply arrives on the task's SSE stream. Every
refusal (no folder, already working, folder busy) comes back on the POST, not
later on the stream.

### Sending while it works

`interrupt: true`, which the drawer always sends, stops this task's own turn
and takes its place. Typing mid-turn is how you correct a turn that has gone
the wrong way, and a correction is worth nothing delivered after the work it
was meant to prevent. The drawer shows "Stopped." above your message, so what
happened is on the record rather than inferred from a turn that ends early.

Only this task's own run. A different task working in the same folder is
somebody else's turn and still refuses, and so does a task with no folder.

Aborting is a request, not an event: `runs` is cleared in `runTurn`'s `finally`,
which comes round when the SDK's loop unwinds. So the bridge polls for up to 15
seconds and answers 409 if the turn will not stop, rather than starting a second
turn in the same folder. In testing a turn 4 files into a 15 file read accepted
the interrupt in about a second.

The Stop button is still there for stopping without saying anything, and is
enabled only while a turn is running.

### Showing you an image, and what a link is

Images go both ways now. `![alt](https://…)` in a reply renders as the image,
so the agent can show you the thing rather than link to it. Before, the `!`
fell through and you got a link to click.

A link to `pinpoint.marinegrade.io` or `socialpreviews.marinegrade.io` also
gets a card under the reply: title, description and thumbnail. A share link is
forty characters of token and the agent posts several in a row, so without this
you cannot tell which review is which without opening all of them.

The panel cannot read those pages itself, since the browser blocks a
cross-origin read, so `GET /preview?url=` does it. That makes the bridge fetch
a URL chosen by someone else, which is why the host list is exactly two
entries, hard-coded: no wildcards, no "any https", and `redirect: "manual"` so
a redirect cannot walk off the list. It reads at most 512KB and caches what it
finds.

Worth knowing if you are debugging it: both sites are Next.js apps that stream
their metadata into the body, so stopping the read at `</head>` finds nothing.
It reads until the tags appear or the cap does.

Neither site sets `og:image` yet, so cards show title and description and no
thumbnail. The thumbnail appears on its own once they do.

### Pasting a screenshot

Paste an image into the box, or drop one on the drawer. It appears as a
thumbnail above the input and goes with your next message. Half of what there
is to say about a bug is already on screen, and describing it in words to an
agent that could simply look at it is wasted effort.

The drawer scales each image to 1568px on its long edge before sending, because
the model scales anything larger down to that itself: past that point the extra
pixels cost upload time and tokens and show you nothing. Screenshots are
re-encoded as PNG, since JPEG softens small text; anything still over about
1.8MB falls back to JPEG rather than being refused.

A paste is only taken as an image when the clipboard has no text of its own.
Copying part of a web page puts both text and a picture of it on the clipboard,
and swallowing that paste would lose the text you meant to paste.

On the wire they are `images: [{ media_type, data }]`, base64, PNG/JPEG/GIF/WebP
only, at most 8 per message and 4MB each decoded. They ride on the same user
message as content blocks, ahead of the words. Nothing is written to disk, so
no image has to clear the folder fence to be looked at, and nothing is kept: the
scrollback is text, so a replayed transcript says an image came with a message,
not which one. A message with an image and no words is a real message ("look at
this"), so the bridge supplies the words.

## What it does differently from the webhook listener

- **It asks before it acts.** The webhook path runs `bypassPermissions` behind
  the fence, because a webhook has nobody to ask. Here, every write and shell
  call comes back to the drawer as an `ask` and waits. Reads
  (`Read`, `Glob`, `Grep`, `LS`, `TodoWrite`, `WebFetch`, `WebSearch`) run
  unprompted.
- **It streams.** Text arrives as it is written, not as one post at the end.
- **It loads none of your Claude Code settings** (`settingSources: []`).
  Otherwise your own `~/.claude` allowlist decides what runs unprompted, and a
  tool you allowed yourself long ago would never reach the drawer's approval.
  Your global CLAUDE.md rules do not load either; if the drawer should follow
  them, load them explicitly into the system prompt.

## Things worth knowing

- **It must drive the installed `claude`, not the SDK's bundled CLI.** The SDK
  ships CLI 2.0.77, which cannot complete a permission round-trip: it answers
  with a duplicate `tool_use` id and the process exits 1, killing the turn. The
  bridge refuses to start without a real Claude Code binary.
- **The folder is part of a session's identity.** Claude Code files transcripts
  per working directory, so a session can only be resumed from the folder it
  started in. Re-binding a task to a different folder starts a new thread; the
  old one is still on disk under the old path.
- **One task at a time per folder.** Two tasks editing the same checkout would
  overwrite each other with no way to tell afterwards, so the second is refused.
  Give each task its own worktree when that starts to bite.
- **The CLI auto-approves shell commands it judges read-only**, so `ls -la`
  runs without reaching the drawer. Only genuinely mutating calls prompt.
- **Loopback only.** Anything that can reach this port can run shell commands as
  you. The token is in the panel URL, which is fine on 127.0.0.1 and not a model
  to copy for anything reachable.
- **Nothing is posted into BasicOps.** A turn here leaves no record in the task
  thread yet.
- **The agent reads the task from your screen, not from BasicOps.** The bridge
  has no BasicOps credentials and the CLI's own connectors may be signed into
  the wrong workspace entirely, so whoever mounts the drawer sends the title
  and description to `/context` and the system prompt carries them. It is
  marked as a copy that may be stale, because it is one.
- **claude.ai connectors are denied unless you name them.** `settingSources: []`
  does not fence them: the CLI loads every connector on the account anyway. So
  the bridge reuses the listener's `connectorsForTurn` hook, and with
  `claudeAiConnectors` empty (the default) any `mcp__claude_ai_*` tool is
  refused outright.

  This matters more than it looks. The connectors belong to the Claude account
  the bridge runs as, and that account can be signed into a different workspace
  than the task on your screen. A turn bound to a Taskflow task reached for a
  BasicOps connector signed into another workspace, got "access denied", and
  spent five approval prompts finding that out. The task's own text arrives on
  `/context`, so there is usually nothing to fetch in the first place.

  To allow one, name it as it appears in its tool names:
  `mcp__claude_ai_BasicOps_-_MarinGrade__get_task` is the connector
  `"BasicOps - MarinGrade"`.
- **Watch the per-turn cost.** It is reported on each `turn done` event, and the
  first turn of a session is dearer than it looks.

## The Chrome extension

`extension/` puts the drawer in a Chrome side panel. It is the same `drawer.js`
in a different container: the bridge and the protocol are untouched.

Two reasons it exists rather than pasting `inject.js` into the page:

- **It can reach the bridge.** An extension page is not a public origin, so
  Chrome's local network block does not apply and the panel can hold an
  `EventSource` open to `http://127.0.0.1:4710` directly. No tunnel.
- **It reads the page, and only reads it.** One content script, in the
  extension's own world: the URL for the task id, the DOM for the name and the
  breadcrumb. It touches nothing the app owns.

  There was a second script in the page's own world, patching `fetch`, `XHR`
  and the `WebSocket` to harvest task text. It never delivered anything, and
  injecting it into an already-running page made BasicOps navigate away from
  the task you had open. It is gone. The task's text comes from the agent's
  own BasicOps MCP server, which is live, authoritative, and in the right
  workspace, and the system prompt tells the turn to use it.

  (Two dead ends worth recording: `api.basicops.com` is the API the MCP server
  uses, not the one the web app uses, and the web app talks over a WebSocket,
  so a dashboard load makes seventy HTTP requests carrying no data at all.)

The split that matters, and that I got backwards at first:

> **The URL says which task is open. The API says what that task contains.**

A feed or a list fetches many tasks, so the last task the app fetched is just
the last row that loaded, not the one you are looking at. Taking the id from a
fetch pinned the drawer to whichever task loaded first and then never moved.
The URL decides the id, every time it changes; the fetches only fill in details
for ids already seen. If no URL rule matches, no task is open: showing nothing
is safe in a way that showing a plausible wrong task is not.

**Reloading the extension no longer means reloading your tabs.** Chrome kills
the content scripts already running and does not put them back, which left the
drawer deaf until you reloaded the tab and threw away whatever you were looking
at. The worker now injects them again into open BasicOps tabs on install and on
browser startup, so the panel picks up the task you already have open. The
"reload the tab" notice stays as a fallback for when that fails.

### Load it

1. `npm run bridge` (leave it running)
2. `chrome://extensions`, turn on Developer mode
3. **Load unpacked**, pick `extension/`
4. Open a BasicOps task, click the extension's toolbar icon
5. Paste the bridge token once when the drawer asks, then bind a folder

The panel follows whichever tab is in front, so a task opening in a background
tab does not move it.

### Files

| File | Does |
|------|------|
| `manifest.json` | side panel, host permission for the bridge, content scripts |
| `sidepanel.html` / `.js` | mounts `drawer.js`, follows the active tab |
| `watch-main.js` | page world: patches `fetch`/`XHR`, reads the task id and title |
| `watch.js` | extension world: relays to the worker, URL fallback |
| `background.js` | remembers the open task per tab |
| `drawer.js` | a copy. `npm run ext:sync` after editing `drawer/drawer.js`. |

The copy is there because MV3 forbids loading remote code, so the panel cannot
import `drawer.js` from the bridge. One source of truth stays
`drawer/drawer.js`; the sync script keeps the copy honest.

### What it does not fix

The extension is yours, on this machine. It is not something a BasicOps
customer gets, and the bridge is still on loopback running shell commands as
you. If this ever ships to other people, the transport question reopens on
different terms.

## Using it in a real BasicOps

Tested against the live app on 2026-11-14. Two things block an injected drawer,
and both come from injecting rather than from the drawer itself.

### Chrome won't let the app reach the bridge

`https://app.basicops.com` cannot open `http://127.0.0.1:4710`. Not CORS, and
not mixed content: the request never leaves the browser, so nothing reaches the
bridge. A plain fetch, a `no-cors` fetch and an `<img>` all hang. This is
Chrome's local network access restriction on a public page reaching a local
address. The bridge answers the Private Network Access preflight
(`Access-Control-Allow-Private-Network`), which is necessary and not sufficient.

The ways out, in the order worth trying:

1. **Give the bridge an https origin on the tailnet.** This Mac already runs
   Tailscale, so `tailscale serve --bg --https=8443 --set-path=/
   http://127.0.0.1:4710` puts it at
   `https://<machine>.<tailnet>.ts.net:8443` with a real certificate, reachable
   from the tailnet only, not the internet. Then point the drawer at that
   origin and add it to `origins`. Use `serve`, never `funnel`: this bridge
   runs shell commands, and Funnel is the public internet.
2. **A Chrome extension.** Its service worker can reach `127.0.0.1` with host
   permissions, so it works where the page cannot. That is the one job the
   extension is genuinely needed for, and it is a transport, not a way to
   work out which task is open.
3. **The app ships its own transport**, which is the real answer, and the only
   one that works for anybody other than you.

### The URL does not reliably say which task is open

BasicOps has at least three URL shapes and they contradict each other. With a
task open over a list, the path names the list's task and the page title names
that one too, while the task actually on screen appears only as `3936.<id>`
inside the `ol-` query parameter:

```
/…/list/l2221477/v95673-2221477/task-details/…?ol-…/3936.2221868/…
       ^ not the open task                              ^ the open task
```

There is a fourth shape, and it is the one that bites. An overlay does not
always name its task as `3936.<id>`: open a project over a list and the
overlay carries **its own `/list/l<id>/`** instead, inside the same `ol-`
parameter:

```
/…/list/l1972055/…/projects/a64411?ol-…/3934.69167/…/list/l2200151/…
       ^ the covered task        ^ its project          ^ the open task
```

With no `3936.` to find, anything that then falls back to the path reads
`l1972055`, a task in another project entirely, and `a64411` with it. That is
how the drawer walked off to a task in the background: a task with no folder
and no session of its own, so the one you were working on looked like it had
lost its session. Nothing was actually lost, which is the tell for this bug
rather than a real one: the binding and the Claude transcript were both still
on disk the whole time.

So the open task, and its project, are read from the **overlay first, always**,
and from the path only when nothing is open over it. When something is open
and names no task, the answer is no task: the one underneath is worse than
none. `drawer/inject.js` handles the shapes in that order (overlay `3936.`,
then the overlay's own list, then the plain `/list/l<id>/` route, then the `?l=`
share link, whose token is the id in base 36 with six more characters; checked
against 50 real tasks).

But read that again: the obvious signals point at a **neighbouring real task**,
not at nothing. A wrong read binds a session to a plausible wrong task rather
than failing visibly. The drawer shows the task name beside the id for exactly
that reason, and a task can do nothing until you bind a folder to it.

This is the mixup you called out when you chose the drawer over the extension,
and it is worse than it looked from outside. Inside the app it doesn't exist:
the app knows the task and passes it to `setTask`. Injection is a way to try
the thing, not a way to ship it.
