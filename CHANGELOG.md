# Changelog

What changed in Diazo, newest first. Read by users, instance admins and contributors.
Status: current through the fork's first changes, updated 2026-12-22

The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/). Versions follow [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html), 0.x, so a breaking change bumps the minor.

Diazo started on 2026-11-12 from doop 0.14.0. Versions up to 0.14.0 are doop's own; their notes stay in doop's repository and in this file's git history. The desktop app has its own log in [desktop/CHANGELOG.md](desktop/CHANGELOG.md). Every change below is on `main` and ships in the `:main` image; the fork has not tagged a web release yet.

## [Unreleased]

- Ask is rebuilt as one conversation with one field, in place of the Chat and Agents tabs. The same
  field asks a question, asks for a change, answers the agent and changes its plan. What you select
  on the canvas attaches itself, "@" points at a frame or a page, "/" names a skill or runs an
  action, and images come by the paperclip, a paste or a drop. A send that fails keeps what you
  wrote and attached.
- In that conversation, everyone on the canvas follows the agent live: where it stands and for how
  long, its steps, its words as they come. You answer its question, approve or change its plan, and
  keep or revert its frames in the same place. Stop and Retry are on its line.
- The agent remembers a long conversation. Past 200 lines on a canvas, or 100 after a restart, it
  answered without knowing what was said before, and a reply to its question started another request.
- The canvas stays in view behind Ask, and new frames land beside it. New thread starts another
  conversation, with the recent ones listed under it. The runs, the agents' activity, Memory, the
  usage and the comments open in the same sheet, from "…".
- Runs, a word at the head of Ask, lists the work of every agent on the canvas, the Diazo Agent,
  Claude Code or Codex: what needs you on top, then what is being worked on, then the rest by day.
  Filter it by state or by agent, and scroll back as far as you like. A dot beside the word says that
  one waits for you. People who can only view the canvas can read it too, without the costs.
- Open a run to see what it did, line by line and live: the model, the time, the tokens, the cost (for
  people who can edit) and the effort, and a way to each frame. Answer it, keep or revert its frames,
  stop it, cancel it or retry it there. A card still in the queue can be left for an agent you connect
  yourself, any or one by name.
- The cards above the bar follow the same runs, one card for each, whichever agent works it. What
  waits for you comes first: a question, a plan, frames to review, a failure and why. Those stay until
  you deal with them or put them away. A finished or a stopped one leaves by itself after a few
  seconds, and "n more" opens Runs. The cards wait while your pointer is on them.
- Ask, Layers, the cards and the other panels that open over the canvas now ease into place, as their
  design had it. They used to appear at once.
- The model menu shows the models each connection has today, by name and version. They are asked of
  your provider with your own key, or of Claude Code, Devin or Grok on your computer, so a new model
  is there the day it comes out and one your account does not have is not offered. Nothing is called
  "Latest Opus" any more. When a list cannot be read, the menu says why instead of showing an old
  one. Seeing Claude's models by version needs the next desktop app. OpenRouter, DeepSeek and Kimi
  still show a list written with each release.
- In that menu every provider has its logo and its own name: Claude, Devin, ChatGPT. "Claude Plan" is
  now Claude and "Devin (desktop)" is Devin, in Settings and on a run as well.
- A new connection starts on the newest model of its kind that your account has. What you picked or
  starred before keeps working, under its real name.
- One control now picks the model and its effort, in Ask and on Home. Its menu opens on the models you
  starred, then on each connection you have. A connection leads with its newest models and says what
  each is for; the older ones are under "More models", or a search away. Your favourites and your last
  choice follow you to any browser you sign in from.
- The effort is one slider, with only the levels the model has, and what it shows is what is sent.
  Compare two models is in the same menu, and a duel has one effort for all its models.
- Devin on your computer now lists a model once for each speed it is sold at, and no longer once for
  each effort.
- Fix the note that asks a guest to sign in or sign up: it was hidden behind the bar. On a phone, an
  empty pill no longer sits in the corner.
- The app now looks like its approved design, in dark and in light. What is active or raised is
  lighter than its panel, not darker. A white frame behind a panel no longer leaves a grey stain
  on it. Icons are a little bolder, with the design's own drawings. Buttons are round-ended, and
  fields, menus, switches, tags, key caps, faces and review marks follow the design too.
- In the editor, the agent's cards show its jellyfish, and fold into one line while the
  properties are open: "Diazo is drafting Pricing", and how many more. The page switcher's menu
  ends with "Add page".
- On Home, the menu under the prompt opens on "/" or the down arrow, no longer on its own, and
  your drafts are in the "+" menu. The jellyfish no longer leave the water empty after a while.
- A frame on the canvas has a thin edge and a soft shadow, so a white frame stands out in light.
- The Diazo Agent shows its jellyfish among the people on the canvas while it works.
- Small texts that were too pale in light are darker: units, status tags, counts, error messages.
- Each frame tells what the agent is doing with it, next to its name: "drafting · 3/5" while it is
  drawn, "waiting for your answer" when a question is about it, then "changed by Diazo" or
  "new, by Diazo" until you keep or revert it. Everyone signed in on the canvas sees it live. Zoomed
  out, the first word stays.
- Fix a run that stayed "working" on the canvas after it had ended, when its page was slow to read it.
- The first time you open a large canvas, the pictures of its simple frames arrive sooner. A frame with
  a script, an animation or a linked SVG or GIF takes as long as before.
- Fix pictures and image exports of a frame that sometimes came out in a fallback font, when its web
  font was slow to arrive.
- Review notes no longer cover the design: in review mode each one sits in the margin beside its
  frame, level with its mark, and the frame's name is followed by its counts (1 fix, 1 keep, 1 idea).
  A selected frame shows its name alone: status, lint and accessibility are in the Inspector.
- Outside review mode, the canvas shows your designs without the strokes and numbers of a review.
  They come back with the Mark tool, or one at a time from the Comments panel.
- The Layers panel and the frame's Inspector are laid out again, shorter and quieter. The word at
  the head of Layers opens its menu (Components, Variables, Libraries, New frame, Collapse all),
  the pages open from its foot, and "/" searches it. The Inspector sets a frame to a desktop,
  tablet or phone width in one click, shows the design's fill and padding, and keeps exports,
  History, Rotate and Delete behind "…".
- Every right-click menu reads the same way: one width, an icon before each command, the commands
  of a frame and of an element in the same order. A command that cannot run says why when you point
  at it, "Unlock it first" for instance.
- The remaining panels follow the design too: Components, the library panel, its inbox, its rules
  and its items, the search results, Account, sign-in, agent keys and Memory. When something does
  not load or save, the panel now says so, often with "Try again"; it used to look empty, or to say
  nothing. Long names no longer run out of their panel.
- So do the dialogs: tokens, skills, connected agents, deleting your account, and the four of a
  library (add to it, turn a canvas into one, organise it with AI, start a new one). Every error has
  the same look, and says what happened or what is expected instead of a raw answer or "Invalid".
- On a phone: a message shows over an open panel instead of under it, the open tab of Settings is
  in view, token fields have room, and the categories of a library no longer run off the screen.
- Fix "Organise with AI", whose Unclassified tab could open empty.
- Pages can be filtered and renamed on a phone: what you typed went to the canvas tools. On a
  computer, Rename in a page's menu now opens the name ready to type.
- The name of a hidden layer stays readable.
- Fix the getting-started card, which could cover the pages of the Layers panel, and the bar in a
  narrow window. It now waits while Layers is open.
- For people who host Diazo: the agent can run outside the web server. With Postgres,
  `DOOP_AGENT_RUNNER=separate` and one or more `bun run worker` beside the server, a restart or an
  update no longer cuts a card or an ask in progress, and long work no longer shares a process with
  the people on the canvas. A comment it was working on still fails, with a Retry. Without them nothing
  changes. How to run it: [docs/runs.md](docs/runs.md#modes).
- A card or an ask cut off by a restart just after its last frame was drawn now goes to your review.
  The agent used to be told to draw it again, or the card came back with a question.
- A comment to the agent whose work runs past its time limit now says so and offers Retry. It used to
  stay "at work" until the server restarted.
- Ask can draw. A clear change, or one or two frames, starts at once from the chat, in the same
  request, and waits for your Keep or Revert. A question still gets words only, and larger work
  still gets a plan to approve first. Only people who can edit the canvas can have something drawn.
- The agent now waits for you instead of guessing or giving up. When a card or an Ask request
  needs a decision, it asks, often with a few answers to pick from, and goes on with the same
  request once you answer, in its thread or with one press. A card that is too vague gets a
  question, no longer an error. A proposed plan waits the same way: Go design, Cancel, or say
  what to change.
- You decide what stays. When the agent has changed frames, the request waits for your review:
  Keep or Revert each frame, or all of them. Revert puts a frame back as it was before, or
  removes a new one, asks first if someone edited it since, and can be undone from the version
  history. It works for cards finished by the agents you connect yourself too, and for what a
  stopped or failed request left behind.
- Fix a request that ended as failed, "with unresolved lint errors", although its page was drawn.
  The contrast check took every dark ground for white, so light text on a dark button or page
  counted as unreadable. It now measures the ground the text is on, and each frame is checked again
  the next time you open it. What a check still says no longer fails a request: you decide.
- Fix the list of your other canvases' components, which the agent and the Components panel could
  not read while one of those canvases had not been opened since a restart.
- Fix an Ask request that was still in the queue when the server restarted: it was never picked
  up again.
- Effort now does what it says on every model you connect: Low, Medium, High and Max
  reach each provider in its own terms, Max is the most a model offers, and a request
  with no choice runs at Medium. Before, a choice made for a request was ignored on an API
  key other than OpenAI's. Each run records the effort its model really used, or none for a
  model that has no such setting. Both sides of a model duel run at the same effort, so the
  same model can no longer be picked twice.
- What a run cost is shown to people who can edit the canvas, no longer to everyone who can
  view it.
- The `diazo` command reads an id that starts with "-" (about one in 64) as an id: `diazo link`,
  `pull`, `open` and `--canvas`/`--frame` no longer fail on it with an unknown option.
- Agent work survives a restart: a card or an Ask request the agent was working on when the
  server stopped is picked up again, and the agent is told what the first try already did.
  After two such tries it stops with a clear reason. A card an outside agent claimed stays
  claimed across a restart. A run now stops after 20 minutes, and the server runs at most two
  at once by default (instance admins: `DOOP_RUNNER_CONCURRENCY`, `DOOP_RUN_TIMEOUT_MS`).
- Restyle Diazo with Abyss: a deep-water dark theme by default (light stays
  one click away in Settings, Appearance), Geist and Geist Mono self-hosted,
  softer radii, glass surfaces and the slow Abyss easing. The agent's colour
  is now a cyan "life"; blue stays the action colour.
- Sign in and Home on Abyss: one glass card over the jellyfish for every
  signed-out screen; on Home the composer is the hero, with a suggestion you
  take with Tab and the commands under it, then your recent canvases (All,
  Owned by me, Shared with me). The sidebar is now a slim icon rail;
  workspaces are in the switcher at the top of Home, Integrations and your
  agents in the account menu.
- Rework the editor around the canvas: one quiet top line, one glass bar at the
  bottom (Talk, Ask, the tools and "…"), Layers on demand (L), the Inspector only
  with a selection, the agent's tasks as cards above the bar and the chat as an
  Ask sheet rising from it. Talk dictates into Ask where the browser supports
  speech recognition. Review mode turns the bar into Fix / Keep / Idea.
- Settings, Workspace, Libraries, Automations, Integrations, Community and
  Admin on Abyss: the slim rail, a quiet title with the page's one action,
  panes as quiet tabs, sections without boxes and lists as calm rows. A
  canvas, library, automation or workspace that is not there, or a canvas you
  may not open, now says so on one calm page with the way back (a canvas you
  may not open used to send you to Home without a word).
- Give every dialog the same calm glass look: Share is rebuilt (invite, people,
  link access and workspace on one card), actions sit on the right with one blue
  button at most, and the command palette shows shortcuts as key caps. Arrows
  are gone from buttons and labels. Home's composer gets a mic to dictate a
  brief where the browser supports speech recognition.
- Tighten the editor chrome: the top line is two glass islands, so the canvas
  name and the page no longer sit on a frame; the bar is 44px with 13px labels;
  task cards, menus, frame names and the zoom are smaller; every entry of "…"
  has its glyph and key cap. In Ask, recent tasks are one calm row each, the
  effort menu is one line per level and the composers send with a Send button.
- Follow the agent while it works: a request in Ask and a task card now show
  its steps, the frames it touches and its answer as it streams, with Stop on
  the run itself. Every request is kept as a run (queued, working, waiting on
  you, done, failed or stopped) with its model, effort, tokens and cost, and a
  run cut off by a server restart now says so.
- Agents you connect yourself (Claude Code, Codex, Cursor…) now show up as
  runs too: their status lines become steps you can follow and stop, with the
  frames they touch. With edit access they can take a card waiting on the
  board, work it and finish it, and the card shows which agent has it. Stop
  keeps what they already made; an agent silent for ten minutes hands its card
  back to the queue.
- No glyph carries an arrow any more. Export and download show a disk, upload an
  image or a file with a plus, reply a speech bubble, retry and reload an open
  ring, sign out an open door, and restarting a prototype goes back to the start.
- Add the partial speech job backend: estimates, persisted transcripts, voice-over
  audio clips, secure desktop relay, and matching canvas tools. Local engine
  installers and the speech sidecar remain pending.
- Extend the Motion Studio backend through phases 2 to 5: transitions, camera
  presets, text animators and 3D clips on the composition contract; GIF and
  PNG-sequence renders; media rows with transcripts and ducking; video
  generation on OpenRouter and Gemini keys; the speech engine catalog with
  desktop installs; the Blender op relay behind grants; server-side renders
  (webm/pngseq, 60 s, 1080p, 30 fps, one per account); Lottie and HyperFrames
  interchange; and the motion duel.
- Internal: the 68 canvas tools that agents over MCP and the Diazo Agent both use are defined once
  (`server/tools/`, see docs/tools.md); the Diazo Agent's calls to them are checked like MCP's.


### Added

- Frame statuses: each workspace lists its own (Draft, Changes requested, Ready for review, Approved and Implemented by default), shown above every frame and picked in the Inspector. Sending a review moves frames with a red mark to Changes requested; resolving their last mark moves them to Ready for review. Only a person approves.
- `diazo wait` blocks until a review is sent or a comment for an agent arrives on the linked canvas, then prints its id and a one-line summary (`--json` for the whole payload, `--timeout` to give up).
- Frame checks report layout problems at the frame's own size: content past its edge, text cut off, and text or controls overlapping.
- Agents read frame statuses in `get_canvas`, `get_frame` and `get_review`, and set one with `set_frame_approval` when a person asks.
- Agents adding to a canvas reuse its look: `get_canvas` and the Diazo Agent's kickoff list the colours, fonts and repeated blocks the frames already share (`existingStyle`), and every whole-frame write answers with the blocks and colours to turn into components and tokens.
- The agent guide sets up the system first: tokens, then components (from the design libraries first, then `create_components`, up to 12 in one call), then screens composed from them.
- Agents can add webhooks to one canvas when you ask (`create_webhook`, `list_webhooks`, `test_webhook`, `delete_webhook`); you get an email for each, and Settings → Webhooks marks them. Two new events: `frame.updated` (once edits settle) and `review.sent`.
- Export one layer as PNG, JPG or SVG from the Design panel's Export section, or with `export_layer` (MCP and the Diazo Agent).
- Set as thumbnail: pick the frame Home previews a canvas by (frame menu, or `set_canvas_thumbnail`).
- Follow an agent: click its face to follow it to the frame it works on; the follow waits through its idle spells.
- Agents rename a canvas with `update_canvas` and copy one with `duplicate_canvas`.
- Hold ⌥ with something selected to see its distances to the frame or element under the pointer.
- ⌥-drag a frame, shape or layer to drag a live copy and leave the original in place; one undo removes the copy. Hold Ctrl mid-drag to skip snapping.
- Resize a pasted image in proportion; hold ⌃ on a Mac to squish it, ⌘ (Ctrl elsewhere) to crop it. ⌥ on a grip resizes any frame from its centre.
- The Text tool edits the text you click on; a click on empty space still starts a new text.
- Type @ in a comment, a reply or a Review Ink note to mention someone the canvas is shared with; they get an email. Copy a link to a comment from its pin, its thread or the Comments panel.
- Number fields in the inspector double as sliders, and their icon scrubs the value.
- Review Ink: draw on frames with the Mark tool (key M) in red (fix), green (keep) or blue (idea), add a note to each numbered mark, check the list in the review panel and send the review to your agents in one go. Agents read it with `get_review`: each mark, the elements under it and pictures of the ink.
- Design libraries: turn a canvas into a library with rules, then browse it in a gallery (`/libraries`, `/l/<id>`), search it from ⌘F and the Layers panel's Library tab, and insert an item into a frame as a linked block that offers updates.
- Library imports with a dry run, a lint gate and token mapping, an inbox for review, public libraries on the Community page, and item thumbnails rendered in the background.
- Organise with AI: one proposed category tree for several source canvases, reviewed and then applied to a new library canvas. "Start empty" makes a library from scratch.
- AI descriptions and tags for thin library items, off until a library manager turns them on.
- Duplicate checks: a library says when it already has an item, by page URL, content or similarity.
- ⌘F as a palette across every page of a canvas, a library or everything you can open, with a live preview that plays its animations and hover states.
- Model duel: one brief to two or three models, each in its own slot with its own reasoning effort, compared on a card with render, cost, time and lint score; the pick is kept as a canvas decision.
- Frame lint (anti-slop rules) and frame checks (overflow, clipping, tap targets, contrast, focus) in the Inspector's Quality section, with the `lint_frame` and `check_frame` tools for agents.
- Run history: every agent run is recorded with its model, tokens and cost (Usage panel, `get_usage`), its timeline of frame changes, and a one-step rollback of the whole run.
- Canvas chat: a thread list, a composer with a model picker, plan cards and "Go design".
- Canvas skills: named know-how per canvas, loaded by agents when the task matches, and picked from the composer's `/` menu.
- Link a canvas to a local project through the desktop app: agents read and search the repository, frames map to code files, design tokens sync both ways as a reviewed patch, and a frame exports as a React or Astro component.
- Live frames: a frame that shows a local app running on this Mac, in the desktop app.
- Drift review: compare a frame with a live URL, from the canvas or from CI.
- Settings → Agent keys → Connected agents: the agents you approved in the browser, with when each connected and was last used, and a Disconnect that signs one out at once.
- Built page and preview-deploy webhooks.
- Ready for dev → a Stip change pack, from the Inspector or `create_handoff`.
- The `diazo` command line (`doop` kept as an alias): link a folder to a canvas, find, pull and push frames, and install the MCP server in Claude Code, Codex or Devin.
- Devin and Grok as local agents on the desktop app, over ACP, next to the Claude Plan.
- Every pinned Claude model in the model menus, OpenAI models named one way, and each provider's live catalog.
- `upload_font` for agents, and `upload_asset`'s `place` to drop an uploaded image on the canvas.
- OpenCode in Connect AI.
- Cut with ⌘X and from the frame and layer menus.
- Build identity at `/api/version` and in Settings → About, and an "Update available" card for admins when a newer image of `main` is built.
- One-command install on a Mac: the local server in Apple's `container`, and the desktop app through a curl script.
- The installers detect the system: the desktop app installs on Linux (.deb, .rpm or AppImage) and Windows (a PowerShell script), and the all-in-one install offers a local server (Docker or Podman on Linux, with a systemd user unit) or a remote one (`--remote <url>`, checked like the app's own server choice).

### Changed

- **Breaking:** the product is now Diazo and its agent the Diazo Agent (`@diazo`), with its own marks. Internal identifiers keep the doop name, so data, keys and integrations carry over.
- The repository, the container image and the update check point at `BRYANN2K/diazo`. The desktop app is `dev.bryann2k.diazo` and updates from the fork's own feed and signing key.
- A canvas opens on one page and loads the other pages' HTML on demand; only the frames in view are live; room messages and API responses are compressed.
- The find bar is a palette with sections and a preview pane.
- The chat opens with canvas suggestions, a turn layout, a jump to the latest message and a calmer composer.
- Server renders go through one bounded gate, recover from a wedged Chromium, and can run in a remote Chrome over CDP.
- Work merges through `dev` and `staging` before `main`; CI runs on all three.
- The model picker splits into two pills: the model opens a short searchable menu grouped by
  connection (recommended entries up front, the rest under "Older"), and the reasoning effort
  gets its own radio popover with a dial glyph on the pill. Duel slots split the same way.
- Hashed app files (scripts, styles, fonts) are cached by the browser for a year; `index.html` is still checked on every load.
- Auth rate limits can read the client IP from a header your proxy sets (`AUTH_IP_HEADERS`, or `AUTH_TRUSTED_PROXIES`), so visitors behind a multi-hop proxy no longer share one limit. Unset, nothing changes.

### Fixed

- Animate storyboard animates the shots, not just the camera: it reads each frame's shot notes (mouvement / transition / son / voix off / notes, FR and EN) and animatable elements — stamping `data-doop-id`s the way comments do — and `set_composition` reports the noted shots still without an element track until the film is done.
- Uploaded assets survive a container restart on the k3s deploy (persistent volume for `/app/data`).
- A delivered card run is recorded as done, not stopped.
- Duel entries are labelled by model name, not by raw id, and no duel card shows when a list answer is not a list.
- Synced stylesheets resolve their `url()`s against the sheet, so synced fonts load.
- A culled frame shows its preview render instead of a blank box.
- A zoomed-out canvas shows frame designs instead of white boxes, with stored pictures sized to the zoom and a neutral placeholder while they load. Unchanged pictures survive restarts and moves; edits replace them without caching an older design as current. Busy renderers and network interruptions retry, off-screen pictures can leave the memory cache, and a frame going live fades its picture away.
- Presence: no ghost presences on overlapping joins, and a leave is broadcast when a connection switches canvas.
- `edit_frame_html` inserts its replacement text literally.
- Settings → Diazo Agent: Connect on a Devin or Grok desktop agent did nothing — the shell refused the agent commands, and the row hid the error. Connect now shows progress and any error under the row.
- An unsent Agents-tab composer draft survives a reload or an app relaunch: the text is parked per account and canvas in the browser, removed on sign-out, and pruned past 30 days or 50 canvases.
- Connecting an agent after signing in with email and password now reaches the consent page instead of stopping on the sign-in form.
- The Diazo Agent's calls to the component and design-library tools are checked against the same parameters as over MCP: a wrong type, a missing parameter or a value past its limit is refused with what is wrong.

### Security

- An agent connecting over OAuth always shows the consent page the first time, even when it does not ask for it, and a code waiting for approval cannot be traded for a token. Before, anyone could register an agent and get a token to a signed-in person's account from one link. An agent already connected keeps working; one that never went through the consent page shows it once, the next time it signs in through the browser.
- A refresh token stops working a minute after an agent trades it for a new one, so a copied token file no longer stays valid for 30 days.
- A GitHub repository's branch and folder names are escaped in a synced frame's base address, so a quote in them cannot inject markup.
- The desktop app no longer gives doop.design (upstream's hosted service, which this fork does not control) access to the app's native features. Only the server the app opens gets them. With nothing chosen the app now opens the Diazo server on this computer (`http://127.0.0.1:4400`) and offers to choose another when it does not answer. Needs a desktop release.

[Unreleased]: https://github.com/BRYANN2K/diazo/compare/v0.14.0...main
