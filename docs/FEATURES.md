# Diazo features

Status: current, updated 2026-12-22

What this fork adds on top of [kgoedecke/doop](https://github.com/kgoedecke/doop), and the
upstream pull requests it merged ahead of upstream. Resync notes are in
[runbooks/upstream-resync.md](runbooks/upstream-resync.md) and the deploy recipe in
[runbooks/k3s-deploy.md](runbooks/k3s-deploy.md). The README sums them up in
[What it does today](../README.md#what-it-does-today).

## Features added in this fork

- **Diazo's own identity** — doop's name and logo are trademarks, so the fork is Diazo: its mark
  (an ink-outline D and a blue print D), the "diazo" wordmark, the Diazo Agent's face in the
  agent's colour (animated while it works), Diazo in every interface string, email and agent guide,
  `@diazo` mentions (`@doop` still routes), the desktop app `Diazo.app` (`dev.bryann2k.diazo`,
  data copied over from the doop shell on first launch) and the install scripts. Internal
  identifiers (`data-doop-*`, `DOOP_*`, tables, MCP tool names) are unchanged
  ([DESIGN.md, Marks](DESIGN.md#marks-diazo)).
- **Abyss, the look** — dark first (deep water) with a real light theme, Geist and Geist Mono
  self-hosted, the radius scale 6 / 10 / 16 / 22 / 999, glass surfaces (`glass`, `glass-strong`,
  solid without `backdrop-filter` or under reduced transparency), the slow Abyss easing, one blue
  action colour and cyan "life" for the agent only. The agent's living signature is an ASCII
  jellyfish (`AsciiJellyfish`, `JellyGlyph`): 30 fps at most, paused when hidden, still under
  reduced motion ([design/abyss.md](design/abyss.md)).
- **Abyss Home and sign-in** — signed-out screens (sign in, sign up, password reset, OAuth consent,
  the desktop hand-offs) are one glass card over the jellyfish. Home's composer is the hero: a
  rotating suggestion as ghost text (Tab takes it, Esc clears it, still under reduced motion), the
  suggestions and slash commands in a menu under it, Import and "Connect your existing designs" in
  its "+" menu. Below it, Recent with All / Owned by me / Shared with me. The app rail is a slim
  icon column; workspaces moved into a switcher over the page, Integrations and the agents list
  into the account menu.
- **Abyss editor shell** — the canvas comes first: no side panel opens by default. Two glass
  islands at the top, so no chrome sits on a frame (left: the Diazo mark's menu with Home,
  Settings, help and shortcuts, the canvas name, the page switcher, a Layers toggle; right:
  presence, Play, Share) and one 44px glass bar at the bottom centre: Talk and Ask, Select, Hand,
  Mark, Frame, Rectangle, Ellipse, Text, Comment and "…" (undo and redo, the vector path and zoom
  tools, prototype mode, Layers, Import, Export, Motion, page settings, find, history, canvas
  info, the agent views, each with its glyph and key cap). The chrome is 13px, its meta 12px. Talk
  is dictation through the browser's speech recognition (`useDictation`, hidden where there is none)
  into Ask, the sheet that rises from the bar. Agents' runs are glass cards above the bar (two, then
  "n more"); Layers is summoned (toggle or L) and the Inspector follows the selection, both as glass
  islands. Frame names carry a status dot, with their tags on hover; the zoom level is a small glass
  pill in the corner. In review the bar turns into Fix / Keep / Idea with counts, an eraser and Send
  review ([design/abyss.md](design/abyss.md)).
- **Review notes in the margin** — in review mode a note sits outside its frame, 16px from the edge
  and 236px wide at every zoom, on the side its mark is on and level with it; the notes of one side
  stack without covering one another. Where the window or a neighbouring frame leaves no room, it
  goes back beside its mark, once the camera rests. The frame's name is followed by its open marks
  (1 fix, 1 keep, 1 idea; the digits alone on a narrow frame) and nothing else.
  `src/lib/noteColumns.ts` picks the side, `NoteColumns.tsx` lets the browser stack the notes.
  Outside review mode the canvas shows the designs alone. A mark opened from the Comments panel, or
  from a link, shows with its note until the note closes.
- **Abyss dialogs** — every dialog, sheet and confirm shares one glass language: a 15px title with
  quiet context after it, right-aligned actions with one blue action at most, the × last in focus
  order. Share follows mockup 09 (invite line, people with their access, link access and workspace
  as rows, the community gallery as a switch). The command palette has a big quiet search line and
  key caps. Arrows are gone from the UI and ESLint keeps them out. Home's composer has a mic before
  Create that dictates into the field where the browser has speech recognition
  ([design/abyss.md, Dialogs](design/abyss.md#dialogs)).

- **⌘F across every page** — a palette: This canvas (this page or all pages), Library or All as
  one segmented control, results in sections (canvas matches, then library items with their
  thumbnail, kind, category and variants), a large side preview with variant chips and Insert /
  Go to, and the keys in the footer (↩, ⇧↩, ⌥↩ variants, ⌘C). The preview runs the item live:
  its animations, transitions and scripts play and hover demos react under the pointer, paused
  while off screen. Agents get the same search with the `find_in_canvas` MCP tool.
- **Insert from ⌘F** — hovering a result moves the live preview onto that variant without
  reloading it. Clicking a library item (a row the library index answered) while a frame is selected inserts a
  copy: its HTML plus only the CSS that matches it, scoped with `@scope`, with fresh
  `data-doop-id`s, the SVG symbols and gradients it points at (ids prefixed per insert), nothing
  that runs (no scripts, handlers or `javascript:` URLs), and `data-doop-ref` /
  `data-doop-ref-lib` / `data-doop-ref-rev` keeping the item, its library and its revision. You can also drag the
  row onto any frame; a line shows the drop slot between elements. ⇧ click goes to the item,
  ↩ / ⇧↩ / ⌘C do the same from the keyboard. A box beside the copy sends an instruction to the
  chat (**Adapt**, through the plan → Go flow) or removes the copy (**Undo**).
- **Design libraries** — a canvas becomes a library (File → Turn into a library…): its frames are
  indexed as items, a family with its variants, each with a kind, a category and tags, read from
  the frame names (`<id> — <label>`), `§` section frames and the sheets' cells, or from
  `data-doop-item` / `data-doop-variant` markers. Converting changes no frame. ⌘F has a Library
  scope answered by the index: one row per family, its variants under it, kind chips, and insert
  as before. The Libraries page (rail → Libraries, `/libraries`) lists them as tiles; a library's gallery
  (`/l/<id>`) filters by kind, category and search and opens an item with every variant side by side;
  "Use" inserts it into the frame the gallery was opened from (⌘F → Open in gallery), or into a
  canvas and frame picked there, and the canvas opens with the block picked.
  A frame's menu has "Add to library…": the library's rules give each copy an id, its variants'
  markers, the SVG definitions it points at, a category, a page and a status (a low lint score can
  keep it a draft), shown as a dry run first; the frames themselves are not changed.
  Who can use a library is set in its share dialog: the people with access, its workspace, or —
  only with `DOOP_PUBLIC_LIBRARIES=true`, off by default — every account on the instance, after a
  warning that library content is often a vendor's. A public library is searched, browsed and
  inserted from (Community has a Libraries shelf: Use, Copy), never opened as a canvas.
  A block inserted from a library shows "From library" in the element panel, with Update when its
  item has a newer revision (a fresh copy in its place, one undo step, after a confirmation).
  Agents call `list_libraries`, `get_library`, `search_library`, `get_library_item` (with the item as
  a scoped block) and `insert_library_item`, which places the copy for them; `import_to_library` and
  `set_library_item` write to one while `AGENT_LIBRARY_WRITES` is on (the default).
  An item whose frame holds a component goes in as a linked instance ("Promote to component" makes
  one). ⌘F everywhere answers libraries from their index, without loading them. Search knows common
  UI synonyms ("login" finds "sign in") and ranks what is used most first. A library can let a
  model describe and tag its thin items (off by default, 200 a day, suggestions wait in the inbox).
  `scripts/pull-library.ts` copies a library from another doop or Diazo instance
  ([runbooks/design-library-migration.md](runbooks/design-library-migration.md)).
  The category tree the convert wizard proposes drops page numbers ("16 "), alphabetical splits
  ("· A–L") and continuations, and folds the categories that then collide.
- **Organise a library with AI** — Libraries → Organise with AI (also offered by the convert
  wizard): tick several canvases, and a model on your own connected account reads their items,
  folds the duplicates (same markup, or the same name and text across canvases; the first canvas
  ticked wins), proposes ONE category tree of up to three levels from the items themselves (no
  numbers, no A–L splits) and files every item, a family's cards together. You review it: counts and
  thumbnails per category, rename, merge, move, remove, add, move items, see what stayed
  unclassified and what is already in another of your libraries. Create library then makes a new
  canvas with one page per category, the frames copied there in a tidy grid, and turns it into a
  library with that tree; the canvases you picked are never changed. About one model call per 60
  frames (7,000 frames ≈ 120 calls), resumable after a restart, retry from where a failed run
  stopped. Agents can start one (`start_library_curation`) and read it (`get_library_curation`);
  the human applies it.
- **Start a library from scratch** — New library → Start empty: a name, what it is for, and starting
  categories typed one per line (`Components/Buttons`) or suggested by your model from one line.
  The gallery of an empty library says how to fill it: Add to library… on any frame (now with a
  category), a website import then Add to library…, or an agent with `import_to_library`.
- **"We already have it"** — every import into a library is checked against all your libraries
  first: the same page (a website import's address, normalised: no tracking, scheme or `www`), a
  copy of the same frame (every copy records where it came from) or the same content, or a near
  copy (name and text sharing 80% of their words). Add to library… then shows "Already in
  <library> → <category>: <item>" with Open, Import anyway and Add as a variant. Agents get the
  match back from `import_to_library` instead of a second copy (with `force` / `as_variant_of` once
  the human decides) and can ask first with `check_library`.
- **Library previews that are ready** — after a library is indexed, and at boot, the server renders
  the item thumbnails it does not have yet in the background (gallery order first, a few at a time,
  never in the way of a person or an agent), and the gallery says "Preparing previews · N / M"
  meanwhile. A thumbnail shows the item's demo, not its sheet card: the label strip and caption are
  left out, scripted and animated demos are given time, a pointer over them and their animations
  moved past the first frame, and the result is trimmed and framed at the tile's 4:3 on the demo's
  own background. A tile loads only on screen, shows a skeleton, and waits out a busy renderer
  instead of breaking. `RENDER_BACKGROUND_CONCURRENCY` sets how many pages that work may hold.
- **Reference library** — store design-library items as references, find them with
  `find_references`, and attach them to plan cards (thumbnails, remove button, Settings card). Up to
  20 canvases; the workspace's design libraries come along without being picked. On a design
  library `find_references` answers from its index (families, with `item_id`), and a plan may name
  the item, which is checked and shown with its own image.
- **Ask** — one conversation with the agent and one field, on a sheet above the bar (on a phone, a
  sheet from the bottom). The canvas stays live behind it: what you select attaches itself to the
  next ask, `@` points at a frame or a page, `/` names a skill or runs an action (new thread, attach
  images, compare models, connect AI), and images come by the paperclip, a paste or a drop. Everyone
  on the canvas follows the agent's turn live: where it stands and for how long, its steps, its words
  as they come, then what it leaves you to settle. That is a question with answers to pick from, a
  plan (Go design, Revise, Edit, Cancel) whose screens you then follow in place, or frames to keep or
  revert. An ask that failed says why, with a Retry. New thread starts another conversation, with a
  few asks tied to the canvas to start from and the recent conversations to go back to. New frames
  land beside the sheet, not under it. The thread follows new lines while you read at its end;
  scrolled up, "Jump to latest" (or "New messages") brings you back. The agents' tasks, their
  activity, Memory, the usage and the comments are views of the same sheet, in the bar's "…" menu.
  See [runs.md, The thread](runs.md#the-thread).
- **Canvas skills** (upstream issue #380) — named know-how per canvas: a saved brief, or "how we
  do a pricing page here". Agents see each skill's "when to use it" line and load the matching
  one on their own (`list_skills`, `get_skill`, `set_skill` over MCP, and the same tools for the
  resident agent). Typing `/name` in an ask, or picking it from the field's `/` list, loads it
  for sure. You manage skills in the Memory panel.
- **Link a local project** (desktop app) — link a canvas to a folder on your Mac. The agent can
  only list, read and search it (`repo_list`, `repo_read`, `repo_search`); the path stays on the
  machine.
- **Anti-slop lint** — a rules engine checks every frame (client iframe or server renderer), a
  badge on the frame and a Quality section in the Inspector show the result. The resident agent
  reads it after each of its changes and fixes what it can. What is left never fails a run: its
  frames still go to your review. Agents call `lint_frame`.
- **Frame checks** — the server renderer lays each frame out at 375, 768 and 1440px (horizontal
  overflow, clipped text, tap targets under 44px) and walks it with the Tab key (WCAG AA text
  contrast, visible focus, tab order). An A11y badge on the frame and the Inspector's Quality
  section show the result, stored on the frame. Agents call `check_frame`. A first pass at the
  frame's own size reports layout problems with the element and a short message: content past the
  frame's right or bottom edge (`FC-OFF-FRAME`), text cut off by an ellipsis or its box (`FC-CLIP`)
  and text or controls overlapping by more than 4px (`FC-OVERLAP`).
- **Send to Orca** (not usable yet) — the server and the desktop app each have their part of
  sending a ready-for-dev frame to an Orca worktree, on this Mac or a paired environment (the
  `vps` target). The editor has no button for it yet, and the web app does not pass the job to the
  desktop app. The server builds the brief, keeps the task and broadcasts its state; the desktop
  app creates the worktree and starts a coding agent in it after a native confirmation. The agent
  reads its brief — the frame's PNG export, the canvas's design tokens and code links — over MCP
  (`get_handoff`) and reports with `update_dev_task`; nothing writes into the worktree and no
  absolute path ever reaches the server ([docs/orca.md](orca.md)).
- **Zoomed-out frame pictures** — frames too small for live documents show stored previews at
  their on-screen width. Edits keep the previous picture until its replacement loads. Unchanged
  previews survive a server restart, and moving a frame does not render it again. A neutral
  placeholder and bounded retries cover cold or busy renderers. Preview work starts on demand.
- **Live frames** (desktop app) — a frame that shows a local dev server (`localhost` only) with a
  LIVE badge, created from the import picker or with `create_live_frame`, and snapshotted at the
  frame's size.
- **Drift review** — compare a frame with a live URL: pixel score, drift cards, a compare modal
  and a CI webhook. Agents call `compare_with_url`; the desktop app fetches local URLs
  (loopback GET/HEAD only).
- **Built page** — a signed preview-deploy webhook per canvas (Import → Preview deploys, secret
  shown once). Each route the deploy lists is captured onto a "Built" page beside a snapshot of
  its designed frame (matched by route mapping or name), scored as a drift comparison, and
  rewritten in place on the next delivery. Payload and CI recipe in
  [docs/built-page.md](built-page.md).
- **All-in-one install, local or remote** — `scripts/install.sh` (`curl … | sh`) detects the
  system and offers two modes. Local (the default, or a one-question prompt) sets up the server
  on this machine — Apple's `container` on macOS (a LaunchAgent starts it at login), Docker or
  Podman on Linux (a systemd user unit instead) — and the app pointed at
  `http://127.0.0.1:4400`. `--remote <url>` installs only the app and writes its `server.json`
  after checking the address the way the app does (https, or http on this computer) and that
  `/api/locale-config` answers; nothing runs on the machine. Both install the `diazo` command
  (start, stop, restart, status, logs, update, open, uninstall); `--app-only`, `--server-only`,
  `--use-local`, `--dry-run`. The app's Diazo → Local Server menu (macOS, desktop 0.16) shows the
  server's status and starts, stops or restarts it, opens its logs and switches the app to it;
  Settings → About shows the same status ([Install](../README.md#install)).
- **Local install on a Mac or Linux box** — one `curl … | sh` runs Diazo in a single container on
  `127.0.0.1:4400`, with PGlite and uploads in `~/.diazo/data` (an older `~/.doop` is kept in
  place) and secrets generated on the machine; Apple's `container` on macOS, Docker or Podman on
  Linux ([Install](../README.md#install)).
- **Desktop app from this repo** — `scripts/install-desktop.sh` (`curl … | sh`) installs the app
  from a `desktop-v*` release of this repo, checked against its SHA-256: `Diazo.app` on macOS
  with no Apple signing needed, the `.deb` or `.rpm` package on Debian/Fedora-family Linux, the
  AppImage elsewhere (`--appimage` forces it); on Windows
  `scripts/install-desktop.ps1` (`irm … | iex`) runs the setup silently and can write the server
  choice (`-Server`, or `DOOP_DESKTOP_SERVER`). The app then updates itself from the same
  releases, signed with this fork's own updater key ([Desktop app](../README.md#desktop-app)).
- **Usage meter** — every model transport reports its tokens, each resident run lands in an
  `agent_runs` ledger with its time and cost (the provider's figure, else a per-model price
  table), and a Usage tab shows the totals per run and per model. Agents call `get_usage`.
- **Runs and live events** — every card, chat ask, review sweep, duel side and automation step
  is a run (`runs`, `run_events`, migration 0086) with a state machine in `shared/runs.ts`
  (queued, running, needs_input, needs_review, done, failed, stopped), its model, effort, tokens
  and cost, and an ordered event list: state changes, tool steps, frames touched, plans,
  questions, usage, errors and the model's text streamed in ~100 ms deltas by every transport.
  The canvas room sends `run` and `run:event`; `GET /api/runs/:id?after=` pages the events by
  seq for a client that joins mid-run; Stop is its own state. Ask shows it as the agent's turn, and
  line by line in Runs. See [runs.md](runs.md).
- **Outside agents as runs** — an MCP agent's `set_status` lines open an `external` run (each
  status a step, each frame it touches a `frame_touched`), ended by `set_status("")`, by Stop or
  when its presence expires. With edit access it lists queued cards (`list_queued_cards`), claims
  one atomically (`claim_card`, which returns the card's brief and keeps the resident off it) and
  closes it with `finish_card`. Stop reaches it in its next tool result; a claimer silent for ten
  minutes hands the card back to the queue as a new attempt. See
  [runs.md, Outside agents](runs.md#outside-agents).
- **Durable agent queue** — the resident's runs are leased by a runner (migration 0087: a
  compare-and-set lease renewed every 15 s), capped at two executions and 20 minutes each by
  default. A run whose runner stopped is queued again with `attempt + 1` and a note of what the
  cut-off attempt did, twice at most, then fails; outside-agent claims survive a restart.
  `/healthz` reports the runner. See [runs.md, The queue](runs.md#the-queue).
- **Agent workers** — `DOOP_AGENT_RUNNER=separate` moves the agent's model loop out of the web server,
  into one or more `bun run worker` processes on the same Postgres. A restart of the web server no
  longer cuts a card or an ask in progress, a worker that dies has its run started again with every
  frame kept (comments fail with a Retry in both cases), and two workers never take the same run. Inline stays the default. The contract between the two is
  JSON over HTTP, tools over MCP, with an access that opens one run and ends with it (`agent_jobs`,
  migration 0091). See [runs.md, Modes](runs.md#modes).
- **A run that waits for you** — a card or an ask can put a question (two to four options, one
  suggested, a line of why) or a plan to the person, and the same run carries on after the answer
  (`needs_input`, `POST /api/runs/:id/answer`). A run that changed frames ends on a review
  (`needs_review`): Keep or Revert per frame or for all, with a conflict check, an undo in the version
  history and an outcome on the run (migration 0089, `run_frames`). Cards finished by an outside
  agent go through the same review, and the frames of a stopped or failed run can still be reverted.
  Both are settled in the thread of Ask, or in its tasks view, which opens on what waits. Each frame
  says after its name what a run is doing with it: drafting (with the step), waiting for an answer,
  new or changed until somebody decides. The frame being drawn has a cyan ring and glow with its agent beside it, and while it is empty the sketch of
  a page with two small jellyfish; an agent that has no frame yet gets a placeholder that looks the
  same ([runs.md, On a frame](runs.md#on-a-frame)). See
  [runs.md, Questions and plans](runs.md#questions-and-plans) and [Review](runs.md#review).
- **An ask with a context** — an ask, an answer or a reply can point at frames, one element, pages
  and attached images. The server checks them against the canvas, keeps them with the line
  (migration 0090) and gives the agent their names, sizes, page, HTML and images. In Ask's field
  each is a chip, and on a line already sent a way back to it. See
  [runs.md, What an ask carries](runs.md#what-an-ask-carries).
- **An ask that draws** — the chat agent answers a question in words and starts a clear change at
  once (`start_design`): the same run goes on in the design loop, then waits for its review. Larger
  work still gets a plan card, whose cards know their thread. Only the ask of someone who may edit
  draws. See [runs.md, An ask that draws](runs.md#an-ask-that-draws).
- **Steps an agent says** — the design loop can name its two to six steps once and say which one it
  is on; the run's row carries "3 of 5" to the room, REST and the runs list. See
  [runs.md, Steps](runs.md#steps).
- **Runs list** — `GET /api/canvases/:id/run-list` pages a canvas's runs by cursor with filters
  (needs me, working, settled, agent, kind, chat thread), a count per filter, the runs and cost since a given
  time and each queued run's place in line. What a run cost now reaches editors only, over REST
  and in the room. See [runs.md, The runs list](runs.md#the-runs-list).
- **Runs in Ask** — every run of every agent on the canvas, the Diazo Agent, Claude Code or Codex
  alike, one word away from the conversation. Filters (All, Needs me, Working, Done) with their
  counts, an agent filter, "Needs you" and "Working" first and then a group per day, older runs on
  scroll. A run opens in the list's place: its model, time, tokens, cost (editors only) and effort,
  a timeline in plain words that leads to each frame, the question to answer or the frames to keep or
  revert, and Stop, Cancel, Retry or Open. See [runs.md, Runs in Ask](runs.md#runs-in-ask).
- **Run cards** — the same runs above the bar while Ask is closed, one card each: queued, working with
  its step and its time, a question, a plan, frames to review, done, failed and why, stopped and by
  whom, with the one action that fits. What waits on a person comes first; two show, then "n more",
  which opens Runs. A finished one leaves after 8 seconds, a failed one stays until it is retried or
  put away. See [runs.md, The cards above the bar](runs.md#the-cards-above-the-bar).
- **Leave a card for an outside agent** — a waiting card can be for anyone (the default) or left
  for an outside agent, any or one by name: the resident never takes it, it spends no resident
  task, `list_queued_cards` shows it first to the agent it names and `claim_card` refuses it to the
  others. A queued run's page has the control. See [runs.md, Who takes a card](runs.md#who-takes-a-card).
- **One effort scale** — Low, Medium, High and Max on every connection, each mapped to the
  provider's own levels per model (`shared/effort.ts`), Medium when nobody chose. A model without
  an effort control says so, and the run records what the model really ran at. See
  [effort.md](effort.md).
- **Model preferences per person** — starred models in their order and the last pick are kept on the
  account (`agent_preferences`, migration 0088), so they follow the person to another browser; a
  starred model that is gone stays, marked unavailable.
- **Run replay** — every frame version and activity line a resident run writes carries its run
  id: open a run from the Usage tab to see its timeline and each frame before and after, then roll
  the whole run back in one undo step (frames edited since need a confirmation).
- **Component ↔ file mapping** — map a component or a frame to its file and export in the linked
  repo (`code_links`). The Inspector's Code row suggests the file from `repo_search` /
  `repo_list`; `get_component`, `get_frame` and a dev task's brief carry the
  mapping. Agents call `set_code_link` and `suggest_code_links`. Read-only on the repo.
- **Token sync with the repo** — the Tokens panel reads the linked repo's CSS variables
  (`:root`, `@theme`, dark blocks as a theme) and Tailwind v3 theme, parsed without running them,
  shows the diff, and applies the ticked values in doop. The other way, doop's values become a
  unified patch against the repo's style files, written by the desktop app's `repo_apply_patch`
  only after its native dialog lists every file and the diff (needs a desktop release).
- **Frame → code** — the Inspector exports a frame as a React (`.tsx` + `.css`) or Astro component:
  raw values equal to a token become `var(--token)`, mapped components are imported from their
  files. A diff preview against the repo comes first; the write goes through `repo_apply_patch`
  and then maps the frame to its new file. Agents call `export_frame_code` (returns the files).
- **`doop` CLI** — `bun run doop`, code in `cli/` ([usage](cli.md)): link a project folder to a
  canvas with `.doop.json`, `open` it, `find` frames, `pull` / `push` a frame as an HTML file
  (a push is refused when the frame changed on the canvas since the pull), `doop wait` (blocks
  until a review is sent or a comment for an agent arrives, then prints its id and a one-line
  summary), and `doop mcp install` for Claude Code, Codex and Devin. It authenticates with an
  agent key.
- **Model menu** — one quiet word in the foot of Ask's field and of Home's composer, "GPT-6.3 Astra ·
  Medium": what the next ask runs on. Its menu opens above the field, on the person's favourite models
  (one click picks, a click on the star adds or removes), then on every connection, each with its
  logo and its own name. A connection opens beside it on its newest models, with what each is for
  ("complex work", "quick edits"); the rest is under "More models (N)", and a long list has a search
  field that takes what is typed anywhere in it. Under them, one effort slider over the levels the model has,
  Compare two models on a canvas, and Model settings. On a phone it is a sheet. Favourites and the
  last pick follow the person from one browser to the next. The models are the ones the connection has
  today, by name and version: asked of the provider with the person's own key, or of Claude Code,
  Devin and Grok on their computer. A list that cannot be read says why. OpenRouter, DeepSeek and Kimi
  still show a list written with each release.
- **Model duel** — Compare two models, in the model menu or in the `/` list of Ask, sends one brief to
  2-3 models, each picked from what the connection can actually run. The dialog is just the brief,
  with three compact slots in its foot (Model 1, Model 2, an optional Model 3); each opens the same
  model menu and can be cleared. One effort slider serves every model of the duel, and the same model
  twice is refused with the reason before Start.
  Each designs into its own sibling frame. A comparison card
  shows each render with its cost, time, effort and lint score, and the one you keep is saved as
  a canvas decision while the others are archived (hidden, not deleted).
- **Devin and Grok on the desktop (ACP)** — Settings → Diazo Agent lists **Devin** and
  **Grok** when the desktop app can run them: the shell starts the CLI already installed
  and signed in on the computer (`devin acp`, `grok agent stdio`) and drives it over the Agent
  Client Protocol, with the run's Diazo MCP server, the way the Claude Plan runs Claude Code. Each
  is a connection of its own, in the model menu and the model duel, with its models (what
  `devin models` / `grok models` list) and effort (Grok's `--reasoning-effort`; Devin's effort
  picks the model variant, `swe-2` + Max → `swe-2-max`).
  Permission requests are granted for Diazo's canvas tools only. Needs a desktop release.
- **Self-hosting** — Docker image `ghcr.io/bryann2k/diazo:main` (also `:latest` and
  `:sha-<commit>`; amd64 + arm64) built on every push to `main`, k3s manifests in `deploy/k3s/`
  with a persistent volume for uploads, exposed through Tailscale Serve only (no ingress, no
  Funnel).
- **Update check against this fork** — every image knows its commit and build date
  (`GET /api/version`, Settings → General → About). The server asks GitHub, at most hourly and
  without a token, for the newest `main` commit whose image build succeeded and compares it with
  the running one; instance admins (and a local install's user) get an "Update available · N new
  commits" card, in the browser and the desktop app, with the commit titles, a link to the compare
  page and the command for their install (`diazo-local update`, `docker compose pull && docker
compose up -d`, `kubectl -n doop rollout restart deploy`). Dismissed per build;
  `DOOP_UPDATE_CHECK=false` turns it off.
- **Agents add fonts** — the `upload_font` MCP tool adds a TTF/OTF/WOFF/WOFF2 file (10 MB, one
  face) to a font library, as Settings → Fonts does: the canvas's (its workspace's, else its
  owner's) or a named workspace's, for whoever may change that library. The file comes by URL,
  as a one-time `curl` upload or as base64; the answer names the family, weight and style read
  from the file and the CSS to write, and Diazo adds the `@font-face` to the frames.
- **Demo and README screenshots** — `scripts/seed-demo.ts` boots a local instance seeded with an
  invented product (Fieldnote), with a scripted stand-in for the model API and a fake desktop
  device serving a demo repo, so the agent, usage, duel, curation and repo features run without a
  provider. `scripts/readme-shots.ts` takes the README screenshots from it.
- **Redesign 2026-11 (Cyanotype bench)** — the interface follows the redesign frames of the canvas
  "redoop — Redesign 2026-11": a graphite palette with signal blue for people and selection and
  agent orange for anything an agent does, Atkinson Hyperlegible Next / Mono with Familjen Grotesk
  for headings (self-hosted), named motion tokens (durations, three `linear()` springs, a 30 ms
  stagger) with a reduced-motion fallback, restyled primitives (gliding tabs and segmented
  controls, number roll, agent thinking line), the floating editor shell (title and presence in
  one island, Import / Export / Motion / Play / Share in another, Connect AI in the agent panel),
  the orange beam round a frame an agent is writing, the new composer and the dotted home hero
  ([DESIGN.md](DESIGN.md)).
- **Motion Studio (timeline UI)** — the bar's Motion button opens a timeline under the stage for
  the page: transport and timecode, a ruler, the camera lane with its keys, the shots between them
  and any element lanes, one playhead to scrub. Playing or scrubbing moves the editor's own view
  through the camera's shots (cuts instead of glides under reduced motion). "Key the camera here"
  keyframes the current view at the playhead; "Animate storyboard" asks the Diazo Agent to turn
  the page's frames into shots and camera moves. Export renders MP4 or WebM in the browser
  (MediaRecorder over a compositor that draws every frame from the time alone) or, in a desktop
  shell that offers it, frame by frame with ffmpeg through the `/c/<id>/motion-render` harness.
  Built against the contract in `docs/motion-api.md` (`feat/motion-backend`); the client types in
  `src/lib/motion/contract.ts` are an adapter until that branch merges.
- **Motion Studio pro — the director kit and the effect stack (backend)** — on top of the MVP
  contract: a `Direction` on the composition (treatment, beats with per-shot seconds and handovers,
  look, pass budget) that `animate_storyboard` consumes; preset tools writing editable keyframes
  (`apply_camera_preset`, `apply_transition`, `apply_text_animation`); agent-visible render checks
  (`get_scene_snapshot` contact sheets, `check_scene`, `critique_scene` with a bounded rubric loop);
  and a P1 effect stack — 43 registered effects on tracks with `fx:<id>.<param>` keyframe lanes,
  blend modes, adjustment layers gating stacks over clip windows, named looks as adjustment tracks,
  a deterministic filmic shutter (`motionBlur`), and a WebGL2 pass in the compositor with a GLSL
  body for every registered effect (lint rule MO-14 still guards anything unregistered). Same
  tools on MCP and the resident agent through `execMotionPro`.
- **Motion Studio ("Rostrum") — a page can be a film (backend, MVP)** — an ordinary page gains a
  seekable, deterministic timeline: duration/fps/size, camera tracks over the page's world,
  per-element property tracks, clips, audio and captions (contract in `shared/motion.ts`, API in
  `docs/motion-api.md`). `shared/motionRuntime.ts` evaluates the frame state at time t as a pure
  function — the player seeks, never runs clocks — and `shared/motionLint.ts` flags non-seek-safe
  markup (wall clocks, free-running loops, unseeded random, CSS animations, GSAP, autoplaying
  media). Compositions persist per page with bounded version history, copy with page/canvas
  duplication and broadcast live over the canvas room (`composition`, `composition:playhead`,
  `render:progress`). REST under `/api/canvases/:id/pages/:pageId/composition` (+ `/renders`,
  `/api/renders/:id` upload into `/a/` assets) behind the view/edit gates; agents get
  `get_composition`, `set_composition` (whole body or ops), `animate_storyboard`, `lint_motion`
  and `render_composition`, resident-agent included. `animate_storyboard` reads each shot's
  frame for its notes (mouvement / transition / son / voix off / notes labels, FR and EN) and
  its animatable elements — `data-doop-id` targets stamped the way comments stamp theirs — and
  every `set_composition` reports the noted shots still without an element track, so the film
  gets animated elements, not just camera cuts. Renders are queued jobs: the browser renders
  them (MediaRecorder/WebCodecs) or the desktop shell does deterministically — a hidden webview
  seeks the page frame by frame and a local, allowlisted `ffmpeg` encodes, all behind
  `__DOOP_MOTION_RENDER__`. Phases 2 to 5 add transitions, camera presets and text animators,
  `3d` clips (a glTF asset with a fallback image, driven by time, scroll or pointer), media rows
  (speed, cuts, beats, transcript, recipe, ducking, captions), `generate_video` on OpenRouter and
  Gemini keys, a speech engine (installed models in the desktop shell, cloud providers on the
  user's own key, custom models and cloned voices), a Blender op relay whose write and render
  tools need a grant in the shell, `blender` and `server` render targets — the server one under
  60 s / 1080p / 30 fps / one-per-account caps on the instance's headless Chromium — Lottie and
  HyperFrames import/export of the transform subset, and the motion duel (each pick animates its
  own copy of the storyboard page).

- **Speech job backend (phase 3, partial)** — persisted jobs and preferences,
  explicit cloud estimates on connected user keys, owner-scoped desktop relay,
  word-timed media transcripts and voice-over audio clips with their recipes.
  REST, MCP and resident tools share one service. Installers and real local engines
  are pending; unpinned catalog downloads are blocked. Contract: [speech-api.md](speech-api.md).

- **Review Ink** — the Mark tool (the bar, key M) draws on frames: a smoothed pen, a straight arrow
  with Shift, and three inks, red fix, green keep and blue idea (keys 1, 2, 3). Ink sits above the
  frames in canvas space and never changes their HTML. Strokes drawn close together in time and
  space form one numbered mark with a note. Each mark is a root comment thread with `ink`,
  `intent`, `targets`, `refs` and `review_id`, kept as a draft in its author's review (`reviews`
  table) until "Send review" hands every mark to the agents. The hit-test records the elements a
  mark encloses, crosses or points at (`data-doop-id` or a selector, tag, text, box in frame px),
  an image region on a pasted screenshot, and the frame a stroke ran on to. `get_review` gives
  agents a JSON brief plus one picture per frame with the ink and badges and a 2× close-up per
  mark, numbered as on the canvas; `claim: true` takes the open marks. `get_comments` adds an
  `ink` summary, and `reply_to_comment` and `resolve_comment` work on marks as on any thread.
- **Frame statuses and the review loop** — a workspace lists its own frame statuses, each in a
  fixed category (draft, review, approved, done); the defaults are Draft, Changes requested,
  Ready for review, Approved and Implemented, and old `ready_for_dev` / `needs_review` data reads
  as Approved / Ready for review (`workspaces.frame_statuses`, migration 0084). The Inspector's
  status chip picks one; the badge above the frame and in Layers shows it. Sending a
  review moves each frame with a fix mark to Changes requested; resolving its last open mark moves
  it to Ready for review; nothing reaches Approved on its own. Agents see the status in
  `get_canvas`, `get_frame` and `get_review`, and set one with `set_frame_approval` only when a
  person asks. The loop: `doop wait`, `get_review`, fix, `check_frame`, `resolve_comment`.

## Merged upstream PRs

| PR   | What it brings                                                                          |
| ---- | --------------------------------------------------------------------------------------- |
| #412 | Off-screen frames are culled and show their preview render instead of a blank box.      |
| #314 | Level of detail: a budget of live frames, the rest render as server images.             |
| #434 | The stage no longer re-renders on every zoom frame.                                     |
| #435 | The stage box is read once per wheel flush.                                             |
| #436 | The layout zoom is kept across small zoom changes.                                      |
| #437 | Camera CSS variables are written only where they are read.                              |
| #439 | Panel resize keeps its mark until the last dragged edge is released.                    |
| #399 | A wedged Chromium renderer is relaunched instead of hanging every render.               |
| #456 | Hardened renderer (leases, queues, pixel limits, `/healthz/renderer`), `.ico` favicons. |
| #277 | `edit_frame_html` inserts the replacement text literally.                               |
| #390 | No more ghost presences when two joins overlap.                                         |
| #505 | Security: frame CSP, non-root container, gated agent style-guide writes.                |
| #462 | Cut (⌘X) frames and layers through a shared canvas clipboard.                           |
| #476 | Image placement at native size, HTTP upload-and-place endpoint.                         |
| #457 | OpenCode in the Connect AI picker.                                                      |
| #506 | External stylesheets synced into frames, with their `url()`s and fonts resolved.        |
| #688 | Security: MCP OAuth asks for consent before the first code for a client.                |
| #690 | An MCP connection finishes after an email sign-in.                                      |
| #719 | Connected agents in Settings, and refresh-token rotation (from the PR's own commits).   |
| #784 | The Diazo Agent's component and library tool calls are checked against MCP's shapes.    |
| #449 | Auth rate limits read the client IP from a configured header.                           |
| #280 | Security: the GitHub frame base href escapes the branch and directory.                  |
| #871 | Hashed assets are cached as immutable.                                                  |
| #515 | `get_canvas` and the resident kickoff carry `existingStyle` (colours, fonts, repeats).  |
| #501 | Whole-frame writes answer with the blocks and colours to reuse as components or tokens. |
| #573 | Guide order tokens, components, screens (libraries first) and `create_components`.      |
| #716 | Canvas-scoped webhooks over MCP, and the `frame.updated` and `review.sent` events.      |
| #509 | `export_layer` (PNG, JPG, SVG) over MCP, in the resident and in the Design panel.       |
| —    | Set as thumbnail (frame menu, `set_canvas_thumbnail`): Home previews that frame.        |
| #658 | Following an agent tracks the frame it works on, through its idle spells.               |
| #547 | `update_canvas` renames a canvas; `duplicate_canvas` copies one over MCP.               |
| #612 | ⌥ held shows distances from the selection to what the pointer is over.                  |
| #707 | ⌥-drag duplicates live (was ⌥⇧); Ctrl mid-drag skips snapping.                          |
| #741 | Pasted images resize in proportion; ⌃ squishes (Mac), ⌘/Ctrl crops; ⌥ from the centre.  |
| #857 | The Text tool edits the text layer under the pointer.                                   |
| #594 | @mention people in comments and Review Ink notes (emailed); copy a link to a thread.    |
| #543 | Number fields double as sliders; their icon or unit scrubs the value.                   |

Dropped: **#299** (older component library). Merging it would add a second component system next
to upstream's.

Partial: **#707** copies one layer per ⌥-drag; a multi-pick of layers moves instead, since Diazo
lacks upstream's multi-layer copy. **#594** sends the picked ids with comments and replies only: a
Review Ink note stores its text alone, so a name several people share reaches nobody there.
**#748** (interactive crop mode) is not merged: it targets every image and CSS background inside
a frame through runtime messages Diazo's single-file frame runtime does not have yet.

Partial: **#784** checks only the resident tools that already share a zod shape with MCP. Upstream
also checks the 36 tools that **#782** moved into `server/agentToolShapes.ts`; Diazo has not taken
that refactor, so its other resident tools keep their hand-written JSON Schema and are not checked.
