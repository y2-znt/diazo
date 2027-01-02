# Runs and run events

How a request to the built-in agent is recorded, from the moment it is queued to the moment it
settles, and how the browser follows it live. Read by contributors working on the resident agent,
the Ask panel or the cards above the bar.
Status: current (the Ask panel; separate mode runs the agent), updated 2026-12-22

## The model

A **run** is one request to an agent: a task card, a chat ask, a review sweep, a duel side or an
automation step. A card or an ask has exactly one run; Retry reuses it with `attempt + 1`.

- Kinds: `chat`, `task`, `review`, `duel`, `automation`, `external` (an outside agent's own work).
- States: `queued`, `running`, `needs_input`, `needs_review`, `done`, `failed`, `stopped`.
- A run records who asked (`owner`), the agent, the frames it touched, the model as
  `provider` + `model` id, the effort it really ran at (`low`, `medium`, `high`, `max`, or none; see
  [effort.md](effort.md)), tokens in and out, the cost from the usage ledger, the error, and its timestamps.
- Links back: `taskId` (the card), `chatMessageId` (the ask), `agentRunId` (the `agent_runs`
  ledger row, which is still written as before), `threadId` (the chat thread, by its first line: an
  ask's own, or the one whose plan queued the card).
- `progress` (`index`, `total`, `label`): the step it is on, when the agent said its [steps](#steps).
- `outcome` (`kept`, `reverted`, `mixed`): how the [review](#review) of its frames ended.

One run holds a request until the person is satisfied: it can answer in words or
[draw](#an-ask-that-draws), ask and go on after the answer
([Questions and plans](#questions-and-plans)), then wait for a decision on each frame it changed
([Review](#review)).

`shared/runs.ts` holds the types, the allowed transitions (`RUN_TRANSITIONS`) and the pure
`transition()` function. `done` is final; `failed` and `stopped` only go back to `queued`
(a retry). `stopped` is its own state, never a `failed` with a reason. `running` goes back to
`queued` for a pipeline hand-off or when an ask starts to draw (same attempt), or as a new attempt: `newAttempt` when the
outside agent that claimed the card left, `resumed` when the process running it stopped (its
state event carries `resumed: true`, see [Resume](#resume)). `needs_input` goes back to `queued` with
the answer, its attempt unchanged. `needs_review` only goes to `done`.

## Events

Each run has an append-only list of events numbered by `seq` from 1, with no gaps:

| type              | payload                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `state`           | `from`, `to`, and who or why (`by`, `reason`)                                            |
| `steps`           | the steps the agent said, all of them, and the number of the one it is on                |
| `text`            | a delta of the model's answer, coalesced to about one per 100 ms                         |
| `step_start`      | the tool, a short human summary, the frame it targets                                    |
| `step_end`        | the same step, `ok` or the first line of its error                                       |
| `frame_touched`   | a frame the step created or changed                                                      |
| `plan`            | the summary and screens of a `propose_plan`, and the chat line it is                     |
| `question`        | `id`, `text`, `options`, `suggested`, `why`; without an `id`, a comment reply that waits |
| `answer`          | `text`, `by`, the `questionId` it settles, the `option` picked and the `context`, if any |
| `review_decision` | the frame, `keep` or `revert`, `by`, and `deleted` when it was deleted by hand           |
| `usage`           | tokens in and out for one model turn                                                     |
| `error`           | the reason, and whether a retry may help                                                 |

Text deltas never change what the model receives: the adapters (`server/agentModel.ts`,
`server/openaiAgent.ts`, `server/chatCompletionsAgent.ts`) stream when the caller passes
`onText`, and still return the same final message. A transport that cannot stream emits the
whole answer once at the end of the turn.

## Where it is written

- `server/runs.ts` is the registry: one in-memory entry per open or recent run, with writes to
  the `runs` and `run_events` tables chained per run so they land in order. Migration
  `0086_runs` adds both tables; `0087_run_queue` adds the lease columns (below); `0089_run_review`
  adds `run_frames` and `runs.outcome`; `0090_ask_context` adds `runs.thread_id`, `runs.progress`,
  `chat_messages.context` and `chat_messages.design`.
- `server/runFrames.ts` keeps the frames each run created or changed, with the version from before
  it and the decision. `server/runReview.ts` applies the decisions.
- `server/runAnswers.ts` writes what was asked and answered into the next turn's first message.
- `server/askContext.ts` checks what an ask points at and puts it in words; `server/askImages.ts`
  reads its images. `server/agentChat.ts` posts the agent's lines and reads a thread back.
- `server/designWork.ts` is what the design loop works on, a card or an ask, and where each one's
  question and closing words go. `server/runSteps.ts` holds the steps an agent says.
- `server/runQueue.ts` reads and writes the leases, `server/runner.ts` is the runner,
  `server/residentRunner.ts` plugs the resident into it, `server/runResume.ts` builds the note
  for a resumed attempt.
- `server/agentLoop.ts` is the model loop, and `LoopHost` what it needs from the canvas side;
  `server/resident.ts` implements it, one session per execution. For a worker ([Modes](#modes)),
  `server/jobHost.ts` serves a session over HTTP and `server/runMcp.ts` its tools over MCP;
  `server/jobClient.ts` and `server/agentWorker.ts` are the worker's side, `server/jobContract.ts`
  what they say to each other. Migration `0091_agent_jobs` adds the `agent_jobs` table.
  With Rust in front, `crates/diazo-server/src/job_host.rs` answers `/agent-jobs` and owns the
  `agent_jobs` writes, calling Node's internal job host for the session and its tools until
  DIA-213.
- `server/runLifecycle.ts` maps the existing card and chat changes in `server/actions.ts` onto
  run states (queued, claimed, handed off, done, failed, stopped, retried, answered).
- `server/runTrace.ts` follows one resident execution in `server/resident.ts`: streamed text,
  steps, frames, plans, questions, usage, cost and errors. One execution can serve several cards;
  each card's run gets the events, and usage is split between them.
- `server/externalRuns.ts` follows outside agents (below). `runs.onRunMoved` tells it of every
  move, so a Stop from any route reaches the agent.

## Reading and following a run

- The canvas room sends up to 50 runs in `init` (`runs`): the ones at work or waiting for an answer
  first, then at most 20 waiting for a review (`ROOM_REVIEWS_MAX`), then the newest settled ones. It
  then sends `run` (the row, on every change) and `run:event` (one event) as they happen. Guests do
  not receive them. A client that gets 20 reviews reads the others from the
  [runs list](#the-runs-list).
- `init` also carries `pendingFrames`: each frame a run left that nobody has decided on, `created` or
  `changed`, for the runs the server holds in memory. `run:frame` then tells one frame at a time: a
  run changed it, or somebody decided (`change: null`). `streams` names the frames an agent is
  streaming a design into, so a client that joins or reconnects sees them too.
- `GET /api/canvases/:id/runs` lists a canvas's recent runs; `GET /api/runs/:runId?after=<seq>`
  reads a run and a page of its events after `seq` (`nextAfter` when there is more). Both need
  view access to the canvas, like the chat and the task list. Under `CANVAS_OWNER=rust` Rust
  serves these reads, the runs list, replay, reviewed frames, usage and the room's `runs` and
  `pendingFrames` from Postgres while Node still writes the run rows (DIA-210). Node relays its
  live `run`, `run:event` and `run:frame` messages to the native room; Rust strips costs for
  non-editors and withholds them from guests (DIA-211).
- What a run cost (`costUsd`, on the row and in `usage` events) is for editors, like
  `GET /api/canvases/:id/usage`. `server/runCost.ts` takes it out of every REST answer and room
  message for anyone else.
- `POST /api/runs/:runId/stop` and `POST /api/chat/:messageId/stop` stop a run. Both need edit
  access, like a card's Stop.
- The client (`src/lib/runs.ts`, `src/lib/runSync.ts`) merges events by `seq`. When it joins
  mid-run or sees a gap, it reads the missing events over REST, then keeps following the room,
  so nothing is shown twice or skipped.
- Ask shows a run as a turn of its [thread](#the-thread), and every run of the canvas in
  [Runs](#runs-in-ask). `RunQuestion` and `RunFrames` draw the question and the frames to keep or
  revert, in both places.

### The thread

Ask shows one conversation at a time (`src/components/ask/`), what people said on the right and the
agent on the left. `src/lib/askThreads.ts` cuts the canvas's chat log into threads, then a thread into
what each ask led to: its lines, and its run told once. Asks that waited while the agent worked are
taken on together and share one answer.

Beside the agent's name stands where the run is:

| State          | It says                                       | Below it                                                                     |
| -------------- | --------------------------------------------- | ---------------------------------------------------------------------------- |
| `queued`       | `queued`                                      | nothing yet                                                                  |
| `running`      | `working · 0:14`                              | the steps, then the words as they stream                                     |
| `needs_input`  | `needs your answer`, or `needs your approval` | the question with its answers to pick from, or the plan                      |
| `needs_review` | `ready for review · 0:42`                     | the closing words, then Keep and Revert for each frame, and for all from two |
| `done`         | `done · 0:42`, and how the review ended       | the closing words                                                            |
| `failed`       | `failed · 0:08`                               | the reason, and what it left to revert                                       |
| `stopped`      | `stopped by Alex · 0:08`                      | the steps it went through, and what it left to revert                        |

- **One quiet action** ends that line: Stop until the work is over, Retry once it failed or was
  stopped. Each takes the other's place, so a double click counts for one (`isFirstClick` in
  `src/lib/agentUi.ts`). A plan has its own buttons instead.
- **The time** is the agent's own. What it spent waiting on a person is left out (`timeSpent` in
  `src/lib/askRun.ts`).
- **The steps** are the ones the agent [said](#steps), after the last two tool calls it made before
  saying them. An agent that says none shows its last six calls. The step under way names the frame in
  hand, a finished one the time it took. They stay out for whoever saw them happen; in a turn that was
  over before, a chevron unfolds them.
- **One field** sits under the thread. It answers a question that is open, asks for a change to a plan
  that waits, and replies otherwise.
- **A launched plan** follows its screens: the state of each card, its Stop or Retry, then Keep and
  Revert once it is drawn.
- **The panel opens** on the last conversation with work in it or a line from the last hour. Without
  one it starts a new one, with the recent ones listed under it.
- **Its end** stays in view while it grows, until the reader scrolls up. A button then leads back down,
  and says when something new was said.
- **Someone who cannot edit** reads the same thread without its buttons. Who may comment writes to the
  room with the field.
- **A long conversation** goes on past the log. A canvas keeps the last 200 lines of its chat, 100
  after a restart. The agent reads the last 60 of the conversation among them, and its question or its
  plan is settled there, even once the first line is gone (`chatThread` in `server/actions.ts`).

### Runs in Ask

Runs (`src/components/ask/AskRuns.tsx`) is a view of the Ask sheet: every run of the canvas, whoever
asked for it and whichever agent works it. The word Runs in the head of a conversation opens it, with
an amber dot when a run waits on a person; the bar's "…" menu opens it too, for readers as well.

- **The list** (`src/components/runs/RunsList.tsx`) reads [the runs list](#the-runs-list) page by page,
  and the room's `run` messages move a row at once. A burst of changes reads the first page again
  once, 1.5 s apart at least (`src/lib/runList.ts`). "Needs you" holds the questions and plans first,
  the oldest on top, then the newest reviews. "Working" holds the running ones, then the queue with
  the next in line first. The rest goes by day. When the counts say there are more open runs than the
  ones held, those are read too.
- **A run's page** (`RunDetail`) opens in the list's place; the list stays behind it with its filter
  and its scroll. `src/lib/runStory.ts` reads the events page by page and follows the room, and
  `src/lib/runLines.ts` turns them into one line each. A model, tokens or an effort nobody gave is
  left out. The cost is here, for editors, and nowhere else in Ask but on a duel.
- What can be done with a run is at its foot (`RunActions`): answer, keep or revert, stop, cancel,
  retry, and [who takes](#who-takes-a-card) a card that waits. A plan is decided on in its
  conversation.
- Once its work is over, a run's time is the one between its start and its end, in the list and on its
  page: the list has no events to take the waits out of it.

### The cards above the bar

While Ask is closed a run has a card above the bar, whoever asked for it and whichever agent works it
(`src/components/editor/RunCardStack.tsx`). Which runs have one, in what order and for how long is in
`src/lib/runCards.ts`.

| State          | The card says                                                        | Its action               | It goes                      |
| -------------- | -------------------------------------------------------------------- | ------------------------ | ---------------------------- |
| `queued`       | `Diazo · next in line`, or whom it waits for                         | Cancel                   | when an agent takes it       |
| `running`      | `Diazo · step 3 of 5 · 0:42`, `working` when the agent said no steps | Stop                     | when it ends                 |
| `needs_input`  | `Diazo · asked 1m ago`, `Diazo · proposed a plan · 1m ago`           | Answer; Review on a plan | once answered                |
| `needs_review` | `Claude Code · 2m ago`                                               | Review                   | once decided on, or put away |
| `done`         | `Diazo · kept · 1:12`                                                | none                     | after 8 s                    |
| `failed`       | `Codex · lost its session · 3:02`                                    | Retry                    | once retried, or put away    |
| `stopped`      | `Claude Code · stopped by Alex · 0:20`                               | Open                     | after 8 s                    |

- **Two at most**, then "n more", which opens Runs. First what waits on a person: the questions and
  plans, the oldest on top, the newest reviews, the last failure. Then what has just ended, what
  works and the queue. Older failures close the stack, so that they hide no work.
- **The eight seconds** hold while the pointer or the keyboard is on the cards, and while nobody looks
  at the page. Nothing trades places under a pointer about to press.
- **No card for the past.** What had ended before the page opened stays in Runs. A review that was put
  away has a card again once its run moves.
- **Pressing a card** flies to the last frame its run touched, or opens the run when it touched none.
- **The words** name the agent, then where it stands, then the time. On a narrow card the time goes
  first, and whole. An outside agent on work of its own puts what it is on (`set_status`) in the title.
- **While the properties are open** the stack is one line: the first run and how many more.
- **Someone who cannot edit** reads the same cards without what they may not do.

### On a frame

A frame says after its name what an open run is doing with it (`src/lib/frameRuns.ts`,
`FrameRunLabel`). The first line that applies wins, and the newest run before an older one:

| Label                     | While                                                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `drafting · 3/5`          | a design streams into it, or it is the last frame a running run started on. The number is the run's `progress`; a run that says no steps has none |
| `waiting for your answer` | a run about it is in `needs_input`                                                                                                                |
| `new, by Diazo`           | a run created it and nobody has decided on it                                                                                                     |
| `changed by Diazo`        | a run changed it and nobody has decided on it                                                                                                     |

A run that is done, failed or stopped puts no label. Someone who cannot edit reads "waiting for an
answer". On a small frame only the first word is left, then a glyph. A screen reader hears the step in
words, "drafting, 3 of 5".

A frame being drawn also has a ring of one screen pixel and a soft glow in the agent's cyan
(`DraftingEdge`), the same at every zoom, and its agent stands beside it (`Cursors.tsx`). An agent
has no pointer: the client places it from the frame it draws. All three go when the drawing ends. The
other labels are words only.

An empty frame about to be filled shows the sketch of a page with two small jellyfish
(`DraftSketch`) until its first design arrives. That is a frame an agent draws now, or one that a run
created and has not finished with. An empty frame a person made keeps its own look until an agent
starts on it. An agent that works without a run says nothing between creating a frame and streaming
into it, so the sketch waits for the stream.

An agent that has taken a card and touched no frame yet gets a placeholder where the server would
put its first frame, right of the last one (`GhostFrames`). It has the same sketch, ring and glow,
under the agent's name and "drafting" with the step. It goes when the agent touches a real frame.

One sketch at most moves at a time, the first on screen. The others hold still, and all of them do
under reduced motion.

## What an ask carries

`POST /api/canvases/:id/chat` takes a `context` beside `text` (`shared/askContext.ts`):

```json
{
  "text": "Make it shorter",
  "context": {
    "frames": ["<frame id>"],
    "element": { "frameId": "<frame id>", "selector": "body > main > h1" },
    "pages": ["<page id>"],
    "attachments": ["<frame id>"]
  }
}
```

- At most 12 `frames`, 8 `pages` and 4 `attachments`, one `element`. An attachment is an image: the
  client uploads it and places it as a frame first, so it lands on the canvas as a reference.
- Every id must be on this canvas now. One that is not answers 400 with `error` and `missing`, the
  ids to drop; nothing is posted and no task is spent.
- In Ask's field each of them is a chip (`src/lib/askField.ts`, `src/lib/askContext.ts`). What is
  selected on the canvas attaches itself and can be taken off before sending. `@` lists the frames of
  the page, then the pages. Images come from the paperclip, a paste or a drop. A send that fails
  leaves the words and the chips in the field.
- The line keeps it by name (`context` on the chat message, over REST and in the room), so a chip
  still reads once its frame is gone. The element also gets a `label`, the name the Layers panel
  gives it. An element a script made is not in the saved HTML: it goes by the end of its path.
- The agent reads it as the canvas is when the work starts: name, size and page of each frame, the
  element with its HTML, and what was deleted since. The images go in its first message when the
  model sees images. A text-only model is told it cannot see them; a desktop CLI, which takes text
  only, looks at their frames with `screenshot_frame`.
- An answer (`POST /api/runs/:runId/answer`) and a reply in the thread take a `context` too.
- The run opens on the frames pointed at, and on their page.

## An ask that draws

An ask first gets a chat turn, which only reads the canvas. It ends in one of four ways
(`CHAT_SYSTEM` in `server/resident.ts`): words for a question; `start_design` for a clear change or
one or two frames; a plan for a flow, a redesign or real choices; a question when only the person
can decide.

- `start_design` takes a `brief` and the `frame_ids` it is about (those pointed at by default). It
  ends the turn and hands **the same run** to the design loop, the one that works on cards:
  `running`, `queued` ("Starts designing"), `running`, same `attempt`, same model and effort, and no
  second resident task.
- The brief is kept with the ask (`design` on the chat message). Whatever sends the run back to the
  queue later (Retry, an answer, a restart) goes on in the design loop, without another chat turn.
  An ask that had not reached `start_design` starts at the chat turn again.
- Only the ask of someone who may edit the canvas draws. The tool is offered to them alone; the
  right is read again when it is called and when the design starts. An ask refused at that point
  ends `failed`, with the reason in its thread.
- An ask is drawn alone, never batched with cards. Its question (`ask_question`), its closing words
  and the reason it failed are lines of the agent in its thread.
- New frames go on the page the person pointed at. The run then waits for its [review](#review).
- The next ask of a thread is told which frames the thread's runs created or changed, and what the
  person kept or reverted, so "make it darker" finds what "it" is.
- It works on every connection: a desktop CLI gets the same tools over its per-run MCP endpoint.

## Steps

The design loop may say its steps once, early, with `set_steps` (two to six short labels), then
`start_step` with the number of the one it starts. Both only report: they change nothing on the
canvas and are not in the timeline.

- Each call that changes something is a `steps` event, and the run's row carries `progress`, so a
  list or a card can read "3 of 5" without the events. The room, REST and the runs list send it.
- A run that says no steps has no `progress`. Nothing is guessed from the work it does.
- Steps are kept through a question and a restart: the next turn is told what it said and where it
  was, and saying them again is refused. Retry, and a hand-off to another agent, clear them.
- Cards say steps the same way. When one execution serves several cards, each one's run gets them.

## Questions and plans

A run whose turn ends on a question or a plan waits in `needs_input` and holds no lease. The answer
carries on **the same run**: `needs_input`, `queued`, `running`, same `attempt`, no second run and no
second resident task.

- **An ask** asks with `ask_in_chat`, or proposes with `propose_plan`. The question is a line of its
  thread, and so is the answer.
- **An ask that draws** asks with `ask_question`; the question is a line of its thread too.
- **A card** asks with `ask_question`, offered to `task` cards. A card that changed nothing and ended
  on words waits with those words as its question, even when the model called no tool; one that
  changed nothing and said nothing ends `failed`. The question and the answer are on the run, not in
  the chat. The card keeps its agent while it waits, so nothing else takes it.
- Both tools take `options` (2 to 4 labels of 60 characters at most), `suggested` (one of them) and
  `why` (one line). A suggestion that is not an option is dropped. A text-only question works alone.
- `POST /api/runs/:runId/answer` (edit access) takes `{ "option": "…" }` or `{ "text": "…" }`. A run
  that no longer waits answers 409 with its `state` and `run`: of two answers at once, one wins. An
  option that was not offered answers 400.
- For an ask, a reply typed in the thread by an editor is an answer too. It settles the last thing
  the thread's agent asked; a mention of another agent stays an ask of its own.
- The next turn's first message says what was asked, the options, who answered and what. An outside
  agent that claims the card later reads the same lines in its brief.
- **A plan** waits the same way. Go design ends its run `done`, and each card it queues is a run of
  its own, with the `threadId` of the plan. Cancel ends it `stopped`. A change asked for in the thread carries on the same run.
- Stop works on a waiting run. A question survives a restart.
- `duel` and `automation` cards cannot ask: nobody follows them one by one.
- A card from Slack or Linear that asks says so there, with the question and a link to the canvas.
  Its session ends on that: the answer and the result are on the canvas.

## Review

A run that ends normally and changed at least one frame still on the canvas goes to `needs_review`
instead of `done`. It then waits for a person: nothing is ever kept by a timer or by default.

- **Which runs.** `task` and `chat` runs, and a board card an outside agent closes with
  `finish_card`. A pipeline waits after its last stage. `external`, `review`, `duel` and `automation`
  runs end `done` as before: they have loops of their own.
- **Which frames.** Those whose HTML or size the run wrote, and those it created. A move or a rename
  is arrangement, not a change to review. Neither is a frame that only followed a component or a
  token the run changed: the component's own main frame is the one to decide on.
- **No check decides.** The agent reads what the anti-slop lint says with each of its changes, and
  the server's own loop asks it once, before it ends, to look at its frames and to fix the errors
  (a desktop CLI ends by itself). Whatever is left then, the run still goes to its review.
- `GET /api/runs/:runId/frames` (view access) lists them: `change` (`created`, `changed`),
  `decision` (`pending`, `kept`, `reverted`), `beforeVersionId`, `afterVersionId`, `editedSince`,
  `exists`, `decidedBy`, `decidedAt`.
- `POST /api/runs/:runId/frames/:frameId/decision` (edit access) takes
  `{ "decision": "keep" | "revert", "force"?: true }`. `POST /api/runs/:runId/decision` takes the same
  for every frame still pending. Both answer the run, its frames and what was put back or removed.
- **Keep** records the decision and leaves the frame alone. It does not touch the frame's own status
  (`frames.approval`).
- **Revert** puts a changed frame's HTML and size back as they were before the run, and removes a
  frame the run created. The state it replaces is filed as a version first, so restoring that version
  undoes the revert, removed frames included. It is the code of the whole-run rollback
  (`server/runReplay.ts`).
- A frame edited since the run answers 409 with `conflicts`, unless `force`. Reverting all is all or
  nothing. A second decision on a frame answers 409 with the first one.
- **The end.** The last decision ends the run `done` with its `outcome`. Deleting a frame by hand
  decides on it as a revert.
- **A stopped or failed run** keeps its state and its frames. The same routes can still revert them,
  and the state does not change.
- **One execution, several cards.** The frames it changed get one decision, applied to every run it
  served.

## The runs list

`GET /api/canvases/:id/run-list` (view access) answers one page, newest first
(`server/runList.ts`, types in `shared/runList.ts`):

- `filter`: `needs_me` (`needs_input`, `needs_review`), `working` (`queued`, `running`) or
  `settled` (`done`, `failed`, `stopped`). `agent`, `kind` and `thread` (a chat thread, by the id of
  its first line) narrow it further. `limit` is 50 by default, 200 at most.
- `cursor`: the `nextCursor` of the page before. Pages are cut by (`created_at`, `id`), so a run
  that opens while someone pages neither repeats nor hides another.
- `counts`: how many runs each filter holds, for the agent, kind and thread asked for.
- `since` (a time in ms, the start of the person's day): adds `totals`, the canvas's runs opened
  since then and, for editors, their cost.
- `queuePosition` on a queued run: 1 for the next one. The Diazo Agent has one line for the whole
  server, oldest first, so the number counts runs on other canvases and says nothing else about
  them. A card left for outside agents has its place among this canvas's cards left for them. The
  room does not send positions: read the list again when a run moves.

Filters, counts and totals run in SQL. A run whose last change is not written yet is left out of
the queries and taken from memory, so it counts once, as it is now. On 1,000 runs a page takes
about 3 ms on an embedded database, 5 ms over HTTP.

## Who takes a card

A waiting card is for **anyone** by default: the Diazo Agent takes it at once unless an outside
agent claims it first. A card can be left for an **outside** agent instead, any of them or one by
name (`shared/cardRoute.ts`):

- `POST /api/canvases/:id/cards` takes `route`, and `PATCH /api/canvases/:id/cards/:cardId/route`
  changes it while the card waits: `{ "to": "any" }` or `{ "to": "outside", "agent": "Codex" }`.
  Editors only. 409 when an agent already took the card.
- The resident never takes an outside card, whether it was just queued, retried, handed back by an
  agent that left, or reloaded after a restart: everything that picks its cards goes through
  `waitsForResident` in `server/actions.ts`, and `claimNext` skips runs with a `route`.
- `list_queued_cards` shows the cards left for the caller's `agent_name` first and says who each
  is left for. `claim_card` refuses a card left for another name. Names are compared without case.
  A name is what an agent calls itself: it sorts work, it does not protect it.
- An outside card nobody takes stays in the queue. Nothing times it out.
- A route change and a claim are each one synchronous step, so of two that race one wins and the
  other is refused. A runner that leased the card's run meanwhile lets it go.
- An outside card spends no resident task. Giving it back to anyone spends one; leaving a waiting
  card outside gives its task back (`held_task`), as long as the resident has not started it.
- Repository, drift and duel cards cannot be left for an outside agent.

## Outside agents

An agent connected over MCP (Claude Code, Codex, Cursor…) is a run author like the resident. It
has at most one live run per canvas, which its `set_status` lines and frame edits feed:

- **Its own work.** A non-empty `set_status` with no live run opens an `external` run: `agent` is
  the name it gave, `owner` the token's user, `title` the status, and it starts `running`. Each
  status is a step (`step_start` with tool `set_status`, closed by the next status), and the
  first edit of each frame while the run is open is a `frame_touched` (the same path that feeds
  the task lines, `trackTaskFrame` and `autoTask` in `server/actions.ts`). `set_status("")` ends
  it `done`, so does its presence expiring.
- **A board card.** `list_queued_cards` (view access) lists the queued prompt cards, oldest first
  (those [left for it](#who-takes-a-card) before the others), with run id, title, who asked, attachments, scope, library references, page and pipeline.
  `claim_card` (edit access) takes one atomically: the card must still be queued and untaken. The
  card carries the agent's name, so the resident never starts it; the run moves to `running`
  under the agent with a state event `by` the agent ("Claimed by …"), and the result carries the
  same brief the resident's prompt gets (`server/cardBrief.ts`). A second claim, or a claim
  after the resident took it, fails naming the holder. An agent holds one card at a time, and a
  resident role's name cannot claim. `finish_card` (only the claimer, same name and same user)
  with `done` moves the card on the way the resident does (next stage, or complete), with the
  summary as a `text` event and an activity line; with `failed` it pauses the card for a Retry,
  with the summary as the reason. What the agent writes while it holds the card names the card's
  run, so its frames go through the same [review](#review). Another account's agent of the same name
  is not taken for the claimer.
- **Stop.** `POST /api/runs/:runId/stop` ends a claimed or external run `stopped` at once; the
  frames stay as they are. The agent reads "RUN STOPPED: run … was stopped by …: stop working on
  it" in its next tool result (the same channel as human feedback, `withFeedback` in
  `server/mcp.ts`), once. A `set_status` before it has read that opens no new run, and
  `finish_card` on a stopped run says it was stopped.
- **A claimer that leaves.** Its presence expires after 20 s without a status or 60 s with one,
  but the claim outlives it: writing a large page can keep an agent silent for minutes. When it
  has called no tool on the canvas for `CLAIM_IDLE_MS` (10 minutes) before `finish_card`, the
  card goes back to the queue: the run moves `running` to `queued` with
  `attempt` + 1 and the reason in its state event, and the resident or another agent can take
  it. The agent reads "CARD RELEASED" if it comes back.

A claim is saved on the run: `claimed_by` holds `mcp:<user id>`, and `lease_until` the moment
it goes back to the queue (`CLAIM_IDLE_MS` after the agent's last tool call, written at most
every 30 s). On boot `externalRuns.hydrateClaims` reads the claims back, so a claim survives a
restart and still goes back to the queue `CLAIM_IDLE_MS` after the agent's last call. A runner
never takes a run with `claimed_by` set. Repository and drift cards are not listed: they need
the resident's own runner.

## The queue

The resident's work goes through one runner per process (`agentRunner`). A run it executes is
**leased**: `lease_owner` names the runner (`runner:<role>:<host>:<pid>:<nonce>`, so a restart
is a new owner) and `lease_until` says until when.

- **Claim.** Every lease is a compare-and-set `UPDATE`: it takes a run only if it is free or its
  lease ran out. `claimNext` picks the oldest queued run (`created_at`, then `id`) with
  `FOR UPDATE SKIP LOCKED`, so two runners on one database never execute the same run. The
  resident leases the cards and asks a sweep is about to take (`adopt`) before it takes them;
  a run another runner holds is left to it.
- **Heartbeat.** Every 15 s the runner renews its leases for 60 s more (`DOOP_RUNNER_LEASE_MS`, a
  quarter of it between two renewals). A run whose renewal fails was resumed by another runner: this
  one lets it go.
- **Release.** When a held run leaves `running` (done, failed, stopped, waiting for a person,
  or down its pipeline), the runner frees its lease once the state is written.
- **Cap.** At most `DOOP_RUNNER_CONCURRENCY` executions at once (default 2): a canvas sweep is
  one, whatever number of cards it batches. More requests wait their turn, oldest first.
- **Clock.** A run held longer than `DOOP_RUN_TIMEOUT_MS` (default 20 minutes) ends `failed`
  with "Stopped after 20 minutes: a run may take at most that long. Retry when you are
  ready.", and its model turn is aborted.
- **Shutdown.** On `SIGTERM` the runner claims nothing new and lets running executions finish
  for `DOOP_RUNNER_GRACE_MS` (default 25 s). It then ends the leases still held, so the next
  runner resumes them at once instead of waiting for them to run out. With `RUST_SERVER_BIN`
  set, the Rust server then has 5 s to finish the open requests, and what they wrote is saved.

One log line marks each move: `[runner] claim`, `settle`, `release`, `resume`, `fail`,
`timeout`, `lost` and `skip`, with the run and canvas ids. `GET /healthz` reports
`runner: { mode, cap, executing, waiting, held, draining }`, and in separate mode `onWorkers`.
With `RUST_SERVER_URL` set ([ADR 0017](adr/0017-try-rust-for-the-backend-one-route-at-a-time.md)),
`/healthz` omits `runner` while the Rust server answers.

## Resume

A run still `running` whose lease ran out lost its runner: the process stopped or hung. The
runner's queue sweep (every 5 s, and once at boot) finds it:

- Below `DOOP_RUN_MAX_RESUMES` (default 2) resumes in a row, the run goes back to `queued` with
  `attempt + 1`, `resumed: true` and the reason "Picked up again: the process running it
  stopped before it finished." The card or ask is free again, and the next sweep takes it.
- Past the max, it ends `failed`: "The process running it stopped too many times before it
  finished. Retry when you are ready."

The new attempt's first prompt carries a note built from the previous attempt's events
(`previousAttemptNote`): that it was cut off, the frames it touched, its last steps (done,
failed or unfinished) and the end of its last answer, with the instruction to keep what is
done and not redo it. A first attempt gets no note.

What the cut attempts drew counts as the work of the one that ends the run: it may change nothing more
and still goes to its [review](#review). Any other trip to the queue (an answer, a Retry, a hand-off)
starts that count again.

This replaces "fail what was running on boot". `hydrateRuns()` fails only a running run that
cannot be resumed (an `external` or `review` run, or one with no card or ask) with "Interrupted
by a server restart"; the data loader in `server/db/persist.ts` leaves the cards and asks of a
resumable running run as they are, for the runner to resume. Chat asks follow the same rule as
cards. Queued work stays queued, and a `needs_input` run keeps waiting for its answer.

A `review` run that ends `failed` for any reason (its time limit, a crash, a restart) fails the
comments and the feedback it had taken and not finished, with the same reason. Each then has its Retry.

## Modes

`DOOP_AGENT_RUNNER` picks where the model loop of the Diazo Agent runs:

- `inline` (default): in the web process, through the runner above.
- `separate`: in `bun run worker` processes (`server/worker.ts`). They claim runs from the same
  queue and call the web process for what touches the canvas.

There is one loop (`server/agentLoop.ts`) and one interface behind it (`LoopHost`): inline calls it
directly, a worker over HTTP. A deploy of the web process no longer cuts the work in progress, and
long work does not share a process with the people on the canvas.

| Process | Owns                                                                                          | Writes in the database                                                              |
| ------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Web     | The canvas, cards, chat, comments; the tools; the prompt; how a run settles; its state events | Everything it wrote before; `agent_jobs.state` (through Rust when Rust is in front) |
| Worker  | The model loop: the turns, the retries of a model call, the order of the tool calls           | Leases (`runs.lease_*`); its `agent_jobs` rows                                      |

With Rust in front (`RUST_SERVER_BIN` and a database), Rust answers `/agent-jobs/<id>/<verb>`: it
checks the token and lease, owns the `agent_jobs` writes and sends the `doop_run_control` wake and
stop notifications. Node's internal job host still builds the job, runs its tools and writes the
run's state, events and outcomes until DIA-213; the worker and its contract do not change.
Separate mode is not supported under `CANVAS_OWNER=rust` yet: keep `DOOP_AGENT_RUNNER=inline`;
Node and the worker refuse to start with that combination.

### Run a worker

1. Use a real Postgres: set `DATABASE_URL`. The embedded database belongs to one process, and both
   processes refuse to start in separate mode without it.
2. Set `DOOP_AGENT_RUNNER=separate` for both, and give both the same environment: the worker reads
   the model connections from the database and the server's own keys from its variables.
3. Set `DOOP_WEB_URL` for the worker: where it reaches the web process. Unset, it is
   `http://127.0.0.1:$PORT`. The access of a run travels on that link: use a private network, or https.
4. Start the web process first: it applies the migrations. Then start `bun run worker`, as many as
   the work needs. In the published image the command is `node_modules/.bin/tsx server/worker.ts`.
5. Give the worker 40 s to stop (`terminationGracePeriodSeconds`, `docker stop -t`): it waits
   `DOOP_RUNNER_GRACE_MS` for its runs, then up to 5 s to hand them back. On an update, restart the
   workers too: both sides run the same version.

[`deploy/k3s/worker.yaml`](../deploy/k3s/worker.yaml) is a complete example, for Kubernetes.

Each worker takes `DOOP_RUNNER_CONCURRENCY` runs at once. It is working if it logs `[worker] up`, then
`[runner] claim` for each run, and if `GET /healthz` on the web process says `mode: "separate"`, with
the runs at work in `onWorkers`. Restart either side at any time, in any order: only the comments and
feedback at work then fail, with a Retry.

If runs stay `queued`, read the worker's log after a `claim`. `no answer (ECONNREFUSED)`, or another reason,
means that `DOOP_WEB_URL` leads nowhere or that the web process is down; it is said again every minute, and
`answered again` ends it. `could not open run`, with `refused with 403` or `not in JSON`, means that something
else answers at that address: a proxy, a login page.

To go back, stop the workers, set `inline` and restart the web process. It takes what waits in the queue,
the comments included, in the run each already has, and resumes what a worker had started once its lease
is over. It deletes every row of `agent_jobs`: inline, nobody has access to a run.

### The contract

What a worker does, in any language. All of it is SQL on two tables and JSON over HTTP;
`server/jobContract.ts` declares every body, and `tests/handWorker.ts` is a worker of twenty lines
that uses nothing else. Times are milliseconds since 1970.

**1. Claim a run.** Pick a name for the process, new at each start (`runner:<role>:<host>:<pid>:<nonce>`).
Take the oldest run that is free, on a canvas where no other run is leased:

```sql
update runs set lease_owner = $owner, lease_until = $now + 60000
where id = (
  select id from runs
  where state = 'queued' and claimed_by is null and route is null and lease_until <= $now
    and kind in ('task', 'chat', 'duel', 'automation', 'review')
    and not exists (
      select 1 from runs other
      where other.canvas_id = runs.canvas_id and other.lease_owner is not null
        and other.claimed_by is null and other.lease_until > $now
    )
  order by created_at, id limit 1 for update skip locked
) and state = 'queued' and claimed_by is null and route is null and lease_until <= $now
returning id, canvas_id;
```

Look every few seconds, and at once on a `wake` (step 6). While the run is held, push `lease_until`
forward every 15 s, only `where lease_owner = $owner and state in ('queued', 'running')`. No row back
means that the run is over or somebody else's: drop it.

**2. Get access to it.** Draw a random `token` (256 bits) and an `id`, and insert the token's hash:

```sql
insert into agent_jobs (id, run_id, owner, token_hash, created_at)
values ($id, $run, $owner, $sha256_hex_of_token, $now);
```

Being able to write that row is what gives access: there is no other shared secret. Never store or log
the token. Send it as `Authorization: Bearer <token>` with every request below.

**3. Open the job.** Every request is a `POST` on `$DOOP_WEB_URL/agent-jobs/<id>/<verb>`, one at a time.

| Verb       | Body                                                                              | Answer                                                                    |
| ---------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `open`     | `{}`                                                                              | `{ status: "job", job, model }`, or `wait`, `kept`, `gone`                |
| `mcp`      | An MCP request (JSON-RPC, stateless): `tools/list` or `tools/call`                | The MCP answer, in plain JSON                                             |
| `progress` | `{ n, events }`, `n` counting from 1                                              | `{}`                                                                      |
| `next`     | `{ id, stopReason, words }`: the model ended a turn without a tool call           | `{ nudge }`: say it to the model as a user message; `{}`: the run may end |
| `settle`   | `{ end, turns, summary, error? }` or `{ end: "timeout", afterMs }`: the last word | `{}`                                                                      |

- `job` holds `kind` (`design` or `chat`), `canvasId`, `system` (text blocks; `cache` marks a prefix worth
  caching), `tools` (name, description, `input_schema`), `prompt` (the first user message: text, or text
  and image blocks as the Messages API has them), `maxTurns` and `maxTokens` (the output of one turn).

- For an expired ChatGPT token, POST `{}` to `refresh-chatgpt` with the same job authorization.
  The web server refreshes the job payer's connection. On `{ result: null }`, read the fresh
  credentials from Postgres. A failure returns `{ error: { message } }`.
- `model` is `{ payerId?, pick? }`: whose connection to use, and the provider, model and effort they
  picked. It is never a credential. The worker finds that in `model_accounts`, or in its own environment
  for the server's key. In Node-only mode with separate workers, a row lock serializes refreshes.
  With Rust in front, the single web process shares one in-flight refresh per user and Rust saves
  the result if the stored refresh token still matches. If saving fails after the provider has
  rotated the token, the user may need to reconnect.
- `wait` (with `retryMs`): not now. `kept`: the web process works this run itself and has taken its
  lease. `gone`: nothing is left to do, and the web process has written the run's row again if it still
  said `queued`. After any of the three, go to step 5.

**4. Work it.** Ask the model, make its tool calls in order, send the results back to it, up to
`maxTurns` times.

- `progress` events are `{ type: "text", text }` (batch them, about 100 ms),
  `{ type: "interrupted", attempt }` (the model connection dropped and is tried again) and
  `{ type: "turn", usage? }` after each model turn, with `model`, `inputTokens`, `outputTokens`,
  `cacheReadTokens`, `cacheWriteTokens` and `costUsd?`. The cost and the run's words come from these.
- A tool call carries an id of its own in `params._meta["doop/call"]`. No two requests of a job share one.
- `_meta["doop/halt"]` in a result: do not make the other calls of this turn, and answer each with that
  text as an error. `_meta["doop/done"]`: ask the model nothing more, and settle `finished`.
- An `import_webpage` call goes before the other calls of its turn. They wait for the next turn, so the
  model sees the page first.
- `end` is `finished`, `refused` (by the model), `exhausted` (`maxTurns` reached) or `crashed`, with
  `error: { kind, message }`; `kind` is `auth`, `configuration`, `unavailable` or `other`. Past
  `DOOP_RUN_TIMEOUT_MS`, abort the model and settle `timeout`.

**5. Hand it back**, whatever happened. `$not_before` is 0, or later when the run was not worked:

- After a `wait`: now + `retryMs`.
- After a `gone`, a refusal or no usable answer to `open`: 5 s from now, then twice as long each time it
  happens again to the same run, up to 60 s. A refusal (401, 403, 410 that nobody announced with a `stop`)
  or an error is not about one run: claim nothing at all for as long.
- After an error once the job was open: 30 s from now.

```sql
update runs set
  lease_owner = case when state = 'running' then lease_owner end,
  lease_until = case when state = 'running' then 0 else $not_before end
where id = $run and lease_owner = $owner;
```

A run left `running` is resumed by the web process as a new attempt ([Resume](#resume)). If the job was
never open, delete the access too:

```sql
delete from agent_jobs where id = $id and state is null and ended_at is null;
```

**6. Listen** (optional: it only saves time). `LISTEN doop_run_control` gives `{ "type": "wake" }` when work
is waiting, and `{ "type": "stop", "runId" }` when a run is over: abort its model call and drop it.

### When something fails

| What happens                             | What the worker does                                               | What becomes of the run                                                             |
| ---------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| No answer, 408, 425, 429, 502, 503, 504  | Sends the same request again (200 ms, then up to 5 s apart)        | Goes on when the web process is back, while its lease and its time limit hold       |
| `open` gives no job, or any other status | Hands the run back and leaves it alone (step 5)                    | Still `queued`, and tried again at most once a minute in the end                    |
| 401, 403 or 410 once the job is open     | Drops the run at once: it is over, or not this worker's            | Settled already, or resumed                                                         |
| Any other status, or a 200 not in JSON   | Settles `crashed`                                                  | `failed`, with a reason                                                             |
| The answer to a tool call got lost       | Sends the same call with the same id                               | The first answer comes back: the call is not made twice                             |
| The web process died inside a write      | Sends the same call with the same id                               | The tool result says it may already be applied: the model looks before it redoes it |
| The web process died while settling      | Sends the same `settle`                                            | Ends as its card or ask did; `failed` if the worker died too                        |
| The database refuses a write             | Hears 503, and sends the same request again                        | Goes on once the write is stored; the work itself is not done twice                 |
| The database can never store it          | Hears 500, and settles `crashed`                                   | `failed`, with a reason                                                             |
| The worker dies                          | Nothing                                                            | Its lease runs out, and the run starts again with a note; the frames it drew stay   |
| The worker dies on comments or feedback  | Nothing                                                            | `failed` once its lease runs out, and what it had taken with it: Retry works        |
| The web process restarts under them      | Drops the run at its next request (410)                            | `failed` as soon as the web process is back, and what it had taken: Retry works     |
| The worker gets `SIGTERM`                | Claims nothing more, waits `DOOP_RUNNER_GRACE_MS`, ends its leases | Resumed at once by another worker                                                   |
| A person presses Stop                    | Hears it (step 6), or a 410 at its next request                    | `stopped` at once, as inline                                                        |
| Postgres drops the connections           | Opens them again; so does the web process                          | Goes on, while the lease can be renewed before it runs out                          |

**A 200 means that it is in the database**: the frames, the cards, the chat, the run's events and the answer
itself. The one thing that comes later is streamed text, stored by the `progress` batch that carries the
`turn` event. The last answer is kept with the state of the run (`agent_jobs.last_call`, `state`), which is
how a web process that just started goes on where the last one stood. A tool that only reads is made again.

A refused write is kept in order (`server/db/writeLog.ts`) and written again when the worker sends its
request again. When the run is over, a person's Stop included, the web process writes the rest by itself,
every 5 s until it is stored.

### The access

It opens one run, with the tools of its job, as the person who asked: their right on the canvas is read
again at every request, and a person who lost it ends the run `failed`. The web process refuses it when
the run settles, is stopped or resumed, or when the lease ran out or changed hands. A tool call under way at
that moment ends first, and what it wrote stays with the run.

No row of `agent_jobs` stays for good:

- One that opened no job is deleted at once, by the web process or by the worker.
- One whose run is over loses its state at once, or at the next start when the web process and the worker
  both died, and is deleted a day later.
- One whose worker died before it opened it is deleted a day after the run could have ended.
- All of them are deleted when the web process starts in inline mode.

### What separate mode does differently

- **Work that stays in the web process**: `open` answers `kept`, and it runs there as inline does, so a
  web restart still cuts it off (and resumes it). These are the connections that run in a person's desktop
  app (Claude Plan and other local agents), the Gemini cloud pilot, and the cards that read a GitHub
  repository (sketch, design system).
- **One card per run**: inline, cards waiting together for the same person are worked in one conversation.
  A worker takes them one after the other, each with its own review.
- **Comments and feedback** are worked by the workers too, in one run for each agent and person who wrote
  them. They are the one kind of work that cannot be [resumed](#resume): a restart of the web process
  fails them, as inline, and so does the death of their worker. Each has its Retry.

## Not yet

- A finished step shows the time it took, not what it found ("14 layers", "6 colours · 1 font"): no
  event says it.
- An outside agent has no way to ask: it finishes its card, or fails it with the reason.
- `set_status` task lines and the auto task are still written as before, beside the runs. No list
  shows them any more: the line an outside agent is on is the title of its card.
- Who stopped a run is on its page and not on its row after a reload: the list does not carry it.
