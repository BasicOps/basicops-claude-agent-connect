# The agent drawer in BasicOps

A technical build doc. What it is, how it is put together, what the prototype
already proved, and the decisions that are not mine to make.

Written for Hans, 2026-11-20. The prototype it is drawn from is a working
Chrome side panel plus a local bridge, running against real Claude sessions on
a Mac since 2026-11-12. The mockup that goes with this doc is clickable: every
state in it is a state the prototype actually reaches.

---

## 1. What it is

A drawer in the task view holding one agent session per task. You ask it to do
something about the task you are looking at, you watch it work, and when it has
something worth keeping you post that into the task thread.

One BasicOps task equals one agent session. That is the whole model. Open the
task tomorrow and the same conversation is there, because the session was never
tied to the panel, the tab or the browser.

BasicOps already shows agents as participants: the thread has an `Agent` badge
next to Iris. This is the other half of that. The thread is where an agent
**publishes**. The drawer is where you and it **work**, before anything is
worth publishing.

### Session, turn, tool call

Three words the rest of this doc leans on, from the outside in.

**A session** lives as long as the task does. It holds the conversation and the
provider's session id, and it survives reloads, tab changes and restarts. One
per task.

**A turn** is one send-and-finish cycle: it starts when you send a message and
ends when the agent stops working. Inside one turn the agent may make twenty
tool calls and write ten paragraphs. That is all one turn. It ends in exactly
one of three states, `done`, `error` or `stopped`, and cost is reported per
turn. Only one turn runs per task at a time (section 8).

**A tool call** is one read, edit, search or API call. Many per turn, and the
only one of the three the person is ever asked to approve.

"Mid-turn" means between the start and the end, which in practice is anywhere
from five seconds to several minutes. It is long enough that the person will
browse away during it, which is why section 6 exists.

### Where it opens from, and closing it

An **Agent** button in the task header row, beside the `⋮`. It carries a dot
when that task has a session with output the person has not seen.

Closing it is an `×` in the drawer header. **Closing the drawer ends the view
and never the turn**, which is the same rule as section 2 wearing different
clothes. Open or closed is remembered per person rather than per task, because
it is a preference about how you work and not a property of the task.

Two things make a closed drawer safe rather than alarming:

- The task list shows a working indicator on any task whose agent is running,
  so a turn is never invisible just because its panel is shut.
- Reopening shows the whole conversation, finished or not, by section 6.

Without the first of those, closing the drawer means work happening with no
sign of it anywhere in the product, which is how people learn not to trust it.

The button carries two different signals and they should not be the same one:

| On the Agent button | Means |
|---|---|
| Spinner | A turn is running right now |
| Dot | It finished while you were not looking |
| Neither | Nothing has happened since you last read it |

A dot while the spinner is turning would be noise, since the spinner already
says there is something to come. The dot is only worth drawing once the turn
is over and nobody has read it.

Scene 5 of the mockup runs this end to end: close the drawer four seconds into
a turn, watch the button and the task list keep reporting it, and open it again
once it has finished. Closing detaches the stream, which is what makes
reopening a plain sync rather than a special case.

---

## 2. The one claim everything else follows from

> **The turn belongs to the server. The panel is a view of it.**

Say it the other way round and you get the product most agent UIs ship: the
browser holds the conversation, so closing the tab, reloading, or clicking
another task throws the work away. The prototype started there, and every
serious bug in it came from that one inversion.

Three consequences, and they are not optional:

1. **The panel never holds the truth.** It attaches to a task, is handed
   everything that task has said, and renders what arrives after that.
2. **A turn keeps running when nobody is watching.** No client, no
   cancellation. Browsing to another task is not an instruction to stop.
3. **Attaching is atomic.** The transcript arrives as the first event on the
   stream, not as a separate request. See section 6, which is the part most
   likely to be got wrong.

---

## 3. What the prototype cost, so you can price the real one

These are the failures that actually happened, not risks I am imagining. Each
one will happen again in a product build, because each came from the shape of
the problem rather than from the prototype being a prototype.

| What broke | Why | What it means for the build |
|---|---|---|
| The reply vanished when you clicked another task | The panel preferred its own stale copy on the way back | Section 6. Design the attach contract first, not last. |
| The agent was told it had a skill, then refused when it opened it | Two code paths computed the permitted set differently | One function computes what a turn may touch. One. Called from everywhere. |
| The agent could see its own notes listed and not read them | The notes lived outside the permitted set | Whatever you bind, bind everything that comes with it |
| An agent reached for a connector signed into the wrong workspace | Tool access was not scoped to the task's workspace | Section 9. Workspace isolation is not a later hardening pass. |
| The panel bound a session to a plausible wrong task | The task id was read from the URL, which lies | Does not exist inside the app. The app knows the task. See section 12. |
| Two tasks sharing one working context overwrote each other | No concurrency rule | Section 8 |

The pattern worth noticing: five of the six are about **telling the agent one
thing and enforcing another**. An agent that is offered a capability and then
refused is worse than one that was never offered it, because it spends a turn
and your money discovering the lie.

---

## 4. Components

```
  Browser                        BasicOps backend                  Provider
  ┌──────────────┐              ┌───────────────────────┐        ┌──────────┐
  │ Task view    │              │ Agent service         │        │ Claude   │
  │  └ Drawer ───┼── SSE ──────▶│  ├ session registry   │───────▶│ Agent    │
  │     setTask()│   HTTP       │  ├ turn runner        │        │ SDK      │
  └──────────────┘              │  ├ permission gate    │        └──────────┘
                                │  └ tool surface       │
                                ├───────────────────────┤
                                │ Store                 │
                                │  transcripts,         │
                                │  bindings, approvals  │
                                └───────────────────────┘
```

**Drawer (client).** One component, mounted once in the task view. Its entire
contract with the app is a single call:

```js
drawer.setTask(task.id)   // on every task route change
```

Everything else it needs it asks the server for. It holds no transcript it did
not receive, derives nothing from the URL, and reads nothing from the DOM. In
the prototype this is 1,050 lines of framework-free JavaScript in a shadow
root, which is a reasonable estimate for the real one.

**Agent service.** Owns sessions and turns. One session per task, keyed
`(workspace, task)`. Holds the provider session id so a conversation resumes
rather than restarting. Runs at most one turn per task (section 8).

**Permission gate.** A single function that answers "may this turn do this",
called by every tool before it runs. Not a list copied into three places.

**Store.** Transcripts, bindings, approvals. Durable, because the whole point
is that the conversation outlives the panel.

---

## 5. Data model

```sql
agent_session
  id, workspace_id, task_id, created_by, provider_session_id,
  context_ref, created_at, last_turn_at
  unique (workspace_id, task_id)

agent_binding                      -- what the agent works in
  id, workspace_id, scope,         -- 'task' | 'project'
  scope_id, context_ref, set_by, set_at

agent_entry                        -- what the drawer showed, in order
  id, session_id, seq, kind,       -- 'you' | 'agent' | 'tool' | 'note' | 'ask' | 'done'
  body, meta, created_at

agent_approval
  id, session_id, tool, input, state,   -- 'pending' | 'allowed' | 'denied'
  asked_at, answered_at, answered_by
```

`agent_entry` is **what was on screen**, not a second copy of the model
conversation. No tool results, no system prompt, no thinking. It exists so the
panel and the agent agree about what was said. The provider holds the real
conversation and is resumed by `provider_session_id`.

Keep a cap per session (the prototype keeps 200 entries) and a retention rule.
Both are cheaper to decide now than after someone's drawer holds a year of a
customer's data.

---

## 6. The streaming contract

This is the part to get right, and the part that is easy to get subtly wrong.

**Every connection to the event stream opens with the whole transcript.**

```
GET /agent/events?task=2221868

data: {"type":"sync","said":[…],"typing":"I pulled the seat numbers for both","busy":true}
data: {"type":"text","text":" quarters.\n\nSeat usage is up 27%"}
data: {"type":"tool","line":"Grep \"seat_cap\" src/billing"}
data: {"type":"turn","state":"done","cost":"$0.14"}
```

`said` is the entries already recorded. `typing` is the reply being written at
this second, which has not been written to the transcript yet. The panel
renders both and discards whatever it was holding.

**Why it rides the stream instead of being fetched.** A separate request leaves
a gap between reading the past and hearing the present. Anything the agent
writes inside that gap is lost from the screen permanently: too late for the
fetch, too early for the subscription. Arriving ahead of the live events on the
same connection, there is no gap to fall into. This is not a refinement. It is
the difference between a transcript that is right and one that is right most of
the time, which in a customer's hands is the same as wrong.

**`typing` becomes the row the next deltas are typed into**, so a reply you
rejoined halfway reads as one reply rather than restarting from the middle.

**Measured, in the prototype, both ways round:** left a turn after 975
characters and came back to 1,831 that continue it exactly; left another until
it had finished and came back to the whole 7,202 character reply.

Three more rules that fall out of this:

- **The panel may paint its own memory first** to avoid a blank flash, as long
  as the sync replaces it. It is a loading state, not a source.
- **Rendering happens when the turn settles, not while it streams.** Half a
  code fence renders as a flicker of wrong shapes. Stream plain text, turn it
  into markdown at the end.
- **The renderer builds nodes and never touches `innerHTML`.** The text comes
  from a model that reads tasks, files and the web. Nothing in it is allowed to
  become markup, and links that are not http or https stay as text.

---

## 7. The working context, and what it is anchored to

The working context is what the agent can actually change: a repository, a
Drive folder, or nothing beyond BasicOps itself. In the prototype it is a
folder on a Mac. The anchoring rules below are about **which** context a task
gets, and they carry over whatever a context turns out to be (section 14).

### Where it is anchored

Two places, task and project, and the nearest wins. Resolved in this order:

1. a context bound to the task itself
2. the nearest ancestor task's, for subtasks
3. the project's

A project anchor means every task opened inside that project inherits it, which
is the setting worth having: bind once per project rather than once per task.

**An inherited context is re-read every turn, not frozen when the task first
ran.** Re-anchor a project and its tasks follow. A context bound to the task
directly always wins, and the drawer says so when it is overriding one.

The session is always the task's own either way, so tasks sharing a context
still get their own separate conversations in it.

### Can a task have more than one?

**One working directory per session, and that one is not a choice.** The
provider files a conversation under the directory it started in, so a session
can only be resumed from there. Re-bind a task somewhere else and you get a new
conversation; the old one still exists under the old path.

**What a turn may touch is a different question, and today the prototype gets
it wrong.** The permitted set is built as `[...allowedDirs, workdir]`
(`src/bridge.ts:656`), so a turn bound to one repository may read and edit
every folder on the operator's allow-list. It only *starts* in the bound one.

That is convenient for one person with five repositories and wrong for a
customer. It also punches a hole in the rule below, so it is worth fixing in
the design rather than inheriting:

> **The permitted set should be the union of what is bound to this task**: its
> own context, its ancestors', its project's, and nothing else.

Make that change and multiple contexts become a real feature rather than a side
effect. Bind a task to two repositories on purpose, and the writer lock covers
both of them because both are bound.

---

## 8. Concurrency

**One turn per task.** A second request either refuses or interrupts, never
starts a parallel turn. The prototype always interrupts, because typing
mid-turn is how you correct a turn that has gone the wrong way, and a
correction delivered after the work it was meant to prevent is worth nothing.

**One writer per working context.** Two tasks editing the same checkout
overwrite each other with no way to tell afterwards, so the second is refused
by name: "Task 2221870 is already working in basicops/web."

This rule is only as good as the permitted set it is drawn from. In the
prototype the lock covers the folder a task is bound to while the fence reaches
further (section 7), so two tasks bound to different folders can both edit a
third one, which is exactly the overwrite the rule exists to prevent. Lock
every context a turn may touch, not only the one it starts in.

**Refusals come back on the request, not later on the stream.** The caller is
never told "accepted" for a turn that is about to refuse itself.

**Aborting is a request, not an event.** The runner unwinds when it unwinds.
The prototype polls for up to 15 seconds and refuses rather than starting a
second turn in the same context. In testing, a turn four files into a fifteen
file read accepted the interrupt in about a second.

**Multiple viewers of one task are free** under this design, and worth having:
two people watching one agent work is a reasonable thing to want. Each gets a
sync on connect and the same events after it.

---

## 9. Permissions, and the workspace lesson

Four separate questions, and they are separate:

1. **May this person run a turn on this task?** The task's own access rules.
   Nothing new.
2. **What may the agent read?** The task, its project, and whatever working
   context is bound. Scoped to the workspace, always.
3. **What may the agent change?** Writes and shell calls come back to the
   drawer as an approval card and wait. Reads run unprompted.
4. **Which tools exist at all?** Per workspace, set by an admin.

On (2), the lesson worth paying attention to: in the prototype a turn bound to
one workspace's task reached for a connector signed into a different workspace,
got "access denied", and spent five approval prompts finding that out. Tool
access has to be derived from the task's workspace, not from whatever the agent
account happens to be signed into. In a multi-tenant product this is not an
annoyance, it is a leak.

On (3), two things the prototype learned:

- Approvals are a mode, not a constant. An agent configured to run unattended
  does not stop and ask; an agent working beside you does. Both need to exist,
  and the drawer should say which it is.
- The gate must be enforced where the tool runs, not in the prompt. "You may
  not touch X" in a system prompt is a request. A check in the tool is a rule.

---

## 10. What the agent knows about the task

Send the task's text to the server when the drawer attaches, and put it in the
system prompt. Do not make the agent go and fetch what the app already has on
screen.

In the prototype this is `POST /context` with the title and description, marked
as a copy that may be stale, because it is one. Inside BasicOps it is simpler:
the service reads the task itself, authoritatively, in the right workspace.

That is one of the real wins of building this inside the product rather than
beside it. Half the prototype exists to recover context the app already had.

---

## 11. The thread is the record

The drawer is private working space. The task thread is the shared record.
Nothing crosses from one to the other by itself.

The crossing is one deliberate action: **Post this to the task thread**, on a
finished reply. It posts as an agent, with the badge the thread already has,
attributed to the person whose drawer it was.

This matters for a reason that is easy to miss. If every turn posted itself,
nobody would use the drawer for thinking, because thinking in public is
expensive. If nothing ever posts, the work stays locked in one person's panel
and the task thread quietly stops being the record of the task. One button,
pressed on purpose, is the whole of it.

Worth deciding (section 14): whether a turn that **changed something** should
post automatically. My view is yes, as a short note of what changed, because a
change nobody can see from the task is worse than a noisy thread.

---

## 12. What does not carry over from the prototype

Say this plainly so nobody builds the wrong half.

| Prototype | Product |
|---|---|
| Runs on one Mac, as that person | Runs in your backend, per workspace |
| A shared token on loopback | The person's BasicOps session |
| A local folder, fenced by path | A working context: a connected repo, a Drive folder, or nothing |
| Chrome extension and a content script | A component in the task view |
| Task id read from the URL and the DOM | The app passes the task id |
| Claude Code on a developer's machine | An agent runtime you can run for a customer |

**The URL reading is the one to be loudest about.** BasicOps has at least four
URL shapes and they contradict each other. With a task open over a list, the
path names the list's task while the open one appears only inside an overlay
parameter, and in one shape it does not appear at all. The prototype got this
wrong and bound a session to a neighbouring real task, which fails invisibly
rather than loudly. None of that exists inside the app: the app knows the task
and passes it. Injection was a way to try the thing, never a way to ship it.

---

## 13. Phasing

Each phase is shippable and useful on its own. I would not collapse them.

**Phase 1. Read-only agent in the drawer.**
Session per task, streaming, sync on connect, transcript stored. Tools limited
to reading BasicOps: this task, its project, its thread. No working context, no
writes, no approvals needed. Already useful ("what is actually blocking this",
"summarise the thread for someone joining"), and it proves the transport, the
session model and the cost shape with nothing dangerous in reach.

**Phase 2. Post to thread.**
The crossing from private to shared. Small, and it is what makes phase 1 worth
having rather than a toy.

**Phase 3. Approvals and write tools.**
The approval card, the gate, the audit of who allowed what. Writes start with
BasicOps' own objects: edit the description, add a subtask, set a due date.

**Phase 4. Working contexts.**
Connected repositories or Drive folders, with the binding model in sections
5 and 7, and the one-writer rule in section 8. This is the biggest phase and
the one with the most unknowns, which is why it is last.

Lock to task (the mockup's scene 4) is small and belongs wherever it fits. It
pins the panel to one task while you go and look at another, which is exactly
what you do when a turn asks you a question about something else.

---

## 14. Decisions that are not mine

1. **Where does the agent actually run?** Your infrastructure per workspace, a
   vendor runtime, or the customer's own machine. This decides phase 4 almost
   entirely, and it decides what "a working context" can mean.
2. **What is a working context for a customer who writes no code?** A Drive
   folder, a project's files, or nothing at all beyond BasicOps. The mockup
   offers all three because I do not know the answer. Section 7 holds the
   anchoring rules, which stand whatever the answer turns out to be.
3. **Who can see a drawer session?** One person's, the task's followers, or
   anyone with task access. This is a privacy decision before it is a technical
   one, and it changes the data model.
4. **Does a turn that changes something post automatically?** See section 11.
5. **Cost.** Per turn, visible to whom, capped by whom. The prototype reports
   it per turn and the first turn of a session is dearer than it looks.
6. **Retention.** How long a transcript lives, and whether deleting a task
   deletes it.

---

## 15. What I would watch

- **The transport, more than the agent.** The agent part is a vendor call. The
  part that makes it feel reliable or broken is section 6, and it is the part
  that looks like plumbing in a planning meeting.
- **Telling the agent one thing and enforcing another.** Section 3. It is the
  single most common way this goes wrong, and it costs real money every time.
- **Letting the panel become the source of truth again** under pressure to make
  something feel fast. The loading state is allowed. The source is not.

---

## Appendix: the prototype's protocol

Offered as a starting shape, not a specification. Auth in the product is the
person's BasicOps session rather than a shared token.

| Call | Does |
|---|---|
| `GET /state?task=` | `{ context, sessionId, busy, pending }` |
| `GET /events?task=` | SSE: `sync`, then `text`, `tool`, `ask`, `turn` |
| `POST /bind` | `{ task, context, scope }` what the agent works in |
| `POST /context` | `{ task, title, description }` what the task says |
| `POST /message` | `{ task, text, interrupt, images }` run a turn |
| `POST /approve` | `{ task, id, allow }` answer an approval |
| `POST /stop` | `{ task }` abort the running turn |
| `POST /reset` | `{ task }` forget the session, keep the binding |

`/message` returns 202 and the reply arrives on the task's stream.

Images ride on the user message as content blocks, ahead of the words, at most
eight per message. The panel scales each one to 1568px on its long edge first,
because the model scales anything larger down to that itself. Pasting a
screenshot into the drawer turned out to be the single most used thing in the
prototype, which is worth knowing before it gets cut as a nice-to-have.
