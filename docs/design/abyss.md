# Abyss: Diazo's design rules

The design system of Diazo since December 2026, for people and agents who build its UI. Read it before you touch a screen, a token or a component.
Status: being replaced since 2026-12-24 by [interface.md](interface.md), lot by lot. A screen that is rebuilt follows that page; the others follow this one until their turn. Rule 4 (no arrows), [Icons](#icons) and [Motion](#motion) hold for both.
Last updated 2026-12-22 (DIA-25: the fills, glass, icons and details of the mockups; lot A: tokens, type, glass, jellyfish; lot C: the editor bar; lot D1: dialogs, the no-arrow lint rule; lot C2: the compact editor chrome; lot D3: no arrow strokes in any glyph).

Abyss makes Diazo calm, light and canvas-first. The canvas is deep water. The chrome is thin glass that shows up when you need it. The agent is the only thing that moves on its own: a bioluminescent ASCII jellyfish.

The tokens live in [`src/styles.css`](../../src/styles.css), and the Storybook pages Foundations and Marks/Jellyfish show them live. [DESIGN.md](../DESIGN.md) lists the components that use them.

## The rules

These eight rules are Bryan's. They are not open to debate in a pull request; change them with him first.

1. **Canvas first.** The editor has no permanent side panels. People summon Layers, and the inspector shows up with a selection.
2. **One bar**, at the bottom centre of the editor. It holds Talk and Ask, then Select, Hand and Mark, then Frame, Rectangle, Ellipse and Text, then Comment, then "…" (the approved light editor, 08). Undo and redo are not in the bar: they are ⌘Z, ⇧⌘Z and an entry in "…", with the tools the bar does not show (the vector path, zoom) and the canvas's other commands.
3. **Agent tasks stack just above the bar.** Show two at most, then "n more". They never go in a side panel.
4. **No arrows.** Buttons and links carry no ↗ or → icons. The visible chrome has no undo or redo arrows, and nothing has decorative or hand-drawn arrows. No glyph carries an arrowhead or an arrow stroke either, even one that only holds an arrow inside it (download, upload, share, reply, sync). Say it in words, or use a glyph without an arrow: export and download are Save (the disk), upload an image is Image plus, add a font is File plus, reload, refresh and retry are the open ring, sign out is the open door, reply is the speech bubble, restart a prototype is Skip back. Chevrons on dropdowns and trees are allowed, and so are the pointer of the Select tool and the key caps (⌘ ⇧ ↵ ↩ ↑ ↓). Prototype connectors on the canvas keep their arrowheads: they show a link's direction in the user's design, not chrome. ESLint enforces it across `src` (arrow characters, and every lucide glyph with an arrow; see [CODESTYLE.md](../CODESTYLE.md)). The banned lucide names, checked against each SVG:
   - Families (any name that starts so, or contains Arrow or Sync): `*Arrow*`, `*Sync`, `Move*`, `ExternalLink*`, `Undo*`, `Redo*`, `Corner*`, `Download*`, `Upload*`, `Reply*`, `Refresh*`, `Rotate*`, `Repeat*`, `Iteration*`, `Trending*`, `Navigation*`, `Signpost*`, `Fold` / `Unfold` + `Horizontal` / `Vertical`, `HardDrive` / `Cloud` + `Download` / `Upload`, `File` / `Folder` + `Input` / `Output` / `Down` / `Up`, `Image` / `Monitor` / `Book` + `Down` / `Up`.
   - Single glyphs: `Share`, `MessageSquareShare`, `ScreenShare`, `History`, `LogIn`, `LogOut`, `Import`, `ArchiveRestore`, `Scaling`, `Shuffle`, `ListRestart`, `ListEnd`, `ListStart`, `SortAsc`, `SortDesc`, `WrapText`, `TextWrap`, `Maximize2`, `Minimize2`, `Expand`, `Shrink`, `PictureInPicture`, `Replace`, `ReplaceAll`, `Merge`, `Split`, `Combine`, `Recycle`, `Forward`, `PhoneForwarded`, `MessageSquareReply`, `MessageCircleReply`, `Milestone`.
   - Allowed because they draw no arrowhead: `Share2` (the node graph), `Maximize` and `Minimize` (four corners), the `Chevron*` and `PanelLeftClose` / `PanelLeftOpen` / `PanelRightClose` chevrons, `Play`, `SkipBack`, `StepBack`, `StepForward`, `Rewind`, `FastForward` (triangles), `FlipHorizontal2` / `FlipVertical2` (mirrored triangles), `MousePointer*` (the Select pointer), `SendToBack`, `BringToFront`, `ScreenShareOff`, `PictureInPicture2`.
5. **No AI-template tropes.** No eyebrow pill above a heading, no mono tagline in a pill, no decorative row of chips. No coloured accent word in a headline. No centred stack of pill, headline, input and chips.
6. **Cyan life is the agent's colour.** Use it for a frame the agent is drawing, its cursor, its task cards and the jellyfish. Blue is the only action colour.
7. **Dark first, with a real light theme.** Text contrast is at least 4.5:1, or 3:1 from 18px up.
8. **Slow, organic motion.** Use `cubic-bezier(.23,1,.32,1)`. A press is `scale(.97)` over 160ms. The jellyfish draw at 30 fps at most, pause off screen or in a hidden tab, and hold a still frame under `prefers-reduced-motion`.

## Colour

Colours are role tokens, and each role has a dark value ("deep water", the default) and a light value ("clear water"). Write the Tailwind class of a role (`bg-surface`, `text-ink-3`), never a hex value. ESLint rejects hex colours in screens.

| Role            | Token                           | Dark                            | Light                           | Use                                                                                                                                              |
| --------------- | ------------------------------- | ------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ground          | `--ground`                      | `#07090E`                       | `#EDF0F3`                       | The canvas and the app backdrop.                                                                                                                 |
| Paper           | `--paper`                       | `#0C1017`                       | `#F6F8FA`                       | A page.                                                                                                                                          |
| Surface         | `--surface`                     | `#11151D`                       | `#FFFFFF`                       | Cards, menus and islands; the solid form of glass.                                                                                               |
| Fill            | `--fill`                        | white 5%                        | ink 4.5%                        | At rest: a field, a track, a box, a key cap.                                                                                                     |
| Fill 2          | `--fill-2`                      | white 9%                        | ink 7.5%                        | A button, a chip, a tag, a row under the pointer or chosen.                                                                                      |
| Fill 3          | `--fill-3`                      | white 14%                       | ink 11%                         | What is on: the active tool or tab, a switch's track, a button under the pointer.                                                                |
| Line            | `--line`                        | white 12%                       | ink 12%                         | A 1px ring or rule.                                                                                                                              |
| Frame edge      | `--frame-line`, `--frame-shade` | white 6%, black 55%             | ink 8%, `#10203C` 28%           | The hairline and the soft shade of a frame at rest on the canvas.                                                                                |
| Veil            | `--veil`                        | `#05070B` 35%                   | `#0C1420` 12%                   | The canvas behind the open Ask sheet, which stays live.                                                                                          |
| Ink             | `--ink`, `--ink-2`, `--ink-3`   | `#EDF1F7`, `#A8B2C1`, `#8A95A8` | `#0C1420`, `#465264`, `#5A6576` | Text: primary, secondary, meta.                                                                                                                  |
| Action          | `--action`                      | `#2E64F5`                       | `#1F5AF0`                       | The blue action fill: Talk, Invite, Send review. Text on it is `--on-action`.                                                                    |
| Action ink      | `--action-ink`                  | `#8CB0FF`                       | `#1A4FD6`                       | A blue link or action written as text.                                                                                                           |
| Signal          | `--signal`                      | `#4C82FF`                       | `#2563EB`                       | People, selection and focus: outlines and rings.                                                                                                 |
| Life            | `--life`                        | `#5EE6D6`                       | `#087268`                       | The agent, and only the agent. `--agent` resolves to it. Written as text it is `--life-ink`, darker in light (`#07665D`).                        |
| Fix, keep, idea | `--fix`, `--keep`, `--idea`     | `#FF6B6E`, `#3DDC97`, `#6EA8FF` | `#D93A3F`, `#13865A`, `#2563EB` | The three Review Ink marks. Each has a `-wash`, and a `-solid` for the numbered badge: white text on it holds 4.5:1 in both themes.              |
| Warn            | `--warn`                        | `#F5B65B`                       | `#A86206`                       | A pending or risky state, a hovered frame. `--caution` resolves to it.                                                                           |
| Danger, ok      | `--danger`, `--ok`              | fix, keep                       | `#B3262D`, `#0B6646`            | Failure and done, always with an icon and text. In light they are darker than fix and keep so their text passes on a wash, even over the canvas. |

The three fills are light laid over whatever is below, not greys. The same class lifts a control by the same step on a page, on glass and in a dialog, and a panel never shows a hole darker than itself. An active state is `bg-fill-3`, never `bg-ink`. Text on `--fill-3` is ink or ink-2: ink-3 drops under 4.5:1 there.

The names from before Abyss (`paper-deep`, `sub`, `well`, `ink-soft`, `ink-faint`, `brand`, `success`, `warning`, `agent`, `caution`) are still aliases of these roles. A screen that uses them takes on Abyss without changes. New code uses the role names.

Put white text only on an `--action` fill. On `--signal` (`#4C82FF`) in dark, white text reaches 3.5:1, which fails.

## Type

- **Geist** (400, 500, 600) carries all of the chrome and its headings.
- **Geist Mono** (400, 500) is for ids, sizes, key caps, code and the jellyfish's ASCII, and for the 11px meta written on the canvas: the zoom, counts, a run card's meta line.
- Both faces are self-hosted woff2 files in `src/assets/fonts`, under the OFL licence ([ADR 0012](../adr/0012-self-host-the-ui-fonts.md)). The `'Doop Keys'` subset follows each face in its stack to draw ⌘ ⌥ ⇧.

The UI uses five sizes. The role classes resolve onto them, so one class sets the size, the line height and the tracking together.

| Size | Weight     | Role classes                           | Use                                                                                                                                              |
| ---- | ---------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 36   | 500, -3.5% | `text-display`, `text-title`           | Page titles and the display line.                                                                                                                |
| 15   | 500, -1.2% | `text-heading`, `text-lead`            | Card, panel and dialog titles and ledes, outside the editor chrome.                                                                              |
| 13   | 400        | `text-body`, `text-label`, `text-copy` | The chrome's voice: rows, buttons, fields, prose, the bar's Talk and Ask.                                                                        |
| 12   | 400        | `text-meta`                            | Meta lines: a run's second line, a model, a count, a panel's values.                                                                             |
| 11   | 400        | `text-caption`, `text-micro`           | Captions and group headings. `font-mono` in key caps, for the zoom, a size, a count, what an agent does with a frame and a run card's meta line. |

Weights are 400 for text, for a field's label (in ink-2) and for a panel's section heading, and 500 for buttons, titles and the display line. Use 600 only for badges and the Talk button.

## Shape and space

- **Radius**: each kind of thing has its named corner, and a box is a little rounder than what it holds.
  - 999: `rounded-pill`, for every button, the bar, the islands and chips.
  - 6: `rounded-tag`, for a badge, a checkbox square, a key cap.
  - 8: `rounded-row`, for a row of a list, a menu or a panel.
  - 10: `rounded-control`, for a compact field and a 32px tile.
  - 12: `rounded-field`, for a 40px field, the wide button that goes with it, a tile of the rail.
  - 14: `rounded-menu` for a menu, a popover or a note, `rounded-cover` for a canvas's picture.
  - 16: `rounded-card`.
  - 18: `rounded-panel`, for the editor's side panels.
  - 22: `rounded-sheet`, for a dialog.
  - 26: `rounded-hero`, for Home's composer.
  - 3: `rounded-frame`, for a frame on the canvas and what follows its edge: 3 screen pixels at every zoom.
- **Space** follows 4, 8, 12, 16, 24, 32 and 48. Tailwind's `p-1`, `p-2`, `p-3`, `p-4`, `p-6`, `p-8` and `p-12` are those same steps. Use `--space-N` only in plain CSS.
- **Depth**: a resting control has a fill and no ring. A field adds a thin inner line (`shadow-field`), blue once focused. `shadow-ring` is for a picture or a preview that needs an edge. Islands, menus and dialogs get their shadow from their glass.

## Glass

Glass is the chrome's one material. Three utilities carry it:

| Utility        | Use                                           | Fill (dark)        | Fill (light) | Blur                | Shadow                                            |
| -------------- | --------------------------------------------- | ------------------ | ------------ | ------------------- | ------------------------------------------------- |
| `glass`        | the bar, the islands, run cards, review notes | rgba(16,20,29,.80) | white 80%    | 24px, saturate 165% | 7% inner highlight, hairline, `0 16px 44px -12px` |
| `glass-panel`  | the side panels, for rows of small text       | rgba(13,17,25,.96) | white 96%    | 24px, saturate 165% | the same                                          |
| `glass-strong` | menus, tooltips, the element toolbar, dialogs | rgba(19,24,34,.92) | white 95%    | 30px, saturate 170% | the deeper modal shadow                           |

The glass is smoked. After the blur it dims what is behind it (`--glass-dim`: brightness .5 in dark, low contrast in light), so a white frame under the bar does not leave a grey stain on it.

A material sets its own fill and shadow. `cn()` drops any `bg-*` or `shadow-*` written before it, and one written after it erases the glass, so a control on glass takes `over-fill-2`, not `bg-fill-2`.

Some browsers have no `backdrop-filter`, and some people turn on `prefers-reduced-transparency`. They get the solid fill (`--glass-solid`, `--glass-strong-solid`), so text on glass never depends on what is behind it. Glass has no border; the inner highlight draws its edge.

```tsx
<div className="glass h-11 rounded-pill p-1">…the bar…</div>
<div className="glass-strong rounded-sheet p-5">…a dialog…</div>
```

## Icons

- One stroke, 1.6 on a 24 grid with round caps (`ICON_STROKE`), so a glyph reads as clearly as the 13px label beside it. Never thin it for one place.
- The glyphs the mockups draw have their own paths, in `src/components/ui/icons.tsx` through `drawn()`: the rail, the editor bar, the composer, copy, link, more, zoom. The others come from Lucide through `icon()`. A screen imports both from that file only.
- 16px in a button, 14px in a row or a menu, 18px on the bar, 20px on the rail.

## Dialogs

Every modal, sheet and confirm is one dialog, built on `Modal` (`src/components/ui/modal.tsx`), `Sheet` or `ConfirmDialog`. Share (mockup 09) is the reference.

- **Surface**: `glass-strong`, `rounded-sheet` (22px), 22px on top and 24px at the sides, over the `--scrim` with a 3px blur.
- **Header**: a 15px title at weight 500. Quiet context follows it in ink-3 (`ModalTitle context`): the canvas name, a repo, a price. No eyebrow, no badge, no icon tile unless the dialog is about that source or format (`AppIcon`, 40px).
- **Body**: 13px, the lede and secondary text in ink-2 or ink-3. Lists sit in a `ChoiceList` or a well, not in a bordered box of chips.
- **Footer**: actions right-aligned. At most one blue `action` button; Cancel and Close are ghost or ring. A destructive confirm is ink.
- **Focus**: the first control takes focus; the × comes after the content. The focus ring is the 2px signal outline.
- **Motion**: in over 280ms on the Abyss curve, 6px up from .98; out in 200ms on `ease-exit`. Reduced motion keeps the fade only.
- **Command palette**: a big quiet search line (15px, 56px tall), results grouped under ink-3 captions, each shortcut a small `Kbd`.

## The editor chrome

The mockups drew the chrome at 15px with a 60px bar; at 1440px in the real product that read oversized. Bryan's word on size wins over the mockups: the editor keeps the approved layout and order at this compact scale.

| Part        | Measure                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Top line    | Two `glass` islands, 40px tall, round-ended like the bar, 12px from the top and the sides. Left: the Diazo mark menu, the canvas name (click to rename), "/", the page switcher (its menu ends with "Add page"), the Layers toggle. Right: presence, Play, Share (the one primary). The gap between them is canvas.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Bar         | 44px of `glass` (4px in), 16px from the bottom. 36px icon buttons with 18px glyphs; Talk and Ask 36px tall with 13px labels; one thin rule between Talk and Ask, the tools and "…". 495px wide at 1440 (32px buttons and a 2px gap below 640px, so it fits a 390px phone). Review mode's bar and its hint pill use the same measures.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Run cards   | One per run, 340px wide, 48px tall, 12px above the bar: the state on a 32px tile (the jelly on `bg-fill` while it works, else a dot or a glyph on its colour's tint), a 13px title, an 11px mono meta line whose time goes first when room is short, one quiet action (Answer and Review on `bg-fill-2`). Two at most, then "n more", which opens Runs. A finished or stopped run keeps its card 8s; a failure and a review stay, with an × at the corner under a pointer. While the properties are open the stack folds into one 28px line: the most pressing run, then how many more.                                                                                                                                                                                                       |
| Ask         | A sheet of `glass-strong` on `rounded-sheet`, 680px wide, 10px above the bar, 640px tall at most. The canvas steps back under `--veil` and stays live; the properties wait. Head: Ask at 15px, the canvas's name in `ink-3`, one quiet word, the chevron. A person's words sit at the right on `bg-fill-2`. The agent's turn: a 28px tile, its name, its state in 11px mono, then its steps on `bg-fill` in 26px rows (a tick, the jelly on the live one, a ring for the next). One field: a chip per thing the ask carries, the model in mono, Send in blue.                                                                                                                                                                                                                                 |
| Runs        | A view of the Ask sheet with no tabs: a word in the head opens it and a word goes back. The list stands 672px tall where there is room, so the sheet holds still as it fills; a run is as tall as its story, up to that, except on a phone. A line of filters with their counts, then groups under a 12px heading in `ink-3`. A row is 48px: the 28px tile, the title at 13px/500 over a 12px line, and at the right the state in words beside its mark, over how long it took. Amber only for a run that waits for an answer, cyan only at work. A run opens in the same place: its names, a box of figures on `bg-fill`, the timeline (an 11px mono clock, a 14px glyph, one line of words) and a foot whose one blue button is the decision. Mono is for the run's id and the clock alone. |
| Layers      | A `glass-panel` with 18px corners, 252px wide, from under the top line down to the bar. The word at its head names the open face and opens the menu of the others (Components, Variables, Libraries); a search button and the key L follow. Rows are 30px at 13px. While a frame is selected the others are `ink-3`, and a hairline sets it apart in its own place. The dot of a frame an agent works on is `--life`. The pages sit at the foot and open upward.                                                                                                                                                                                                                                                                                                                              |
| Inspector   | The same material and corners, 288px wide, as tall as its content, no footer. The name at 15px, a quiet "…" (exports, HTML, Rotate, reference, History, Delete) and the ×. Under them the status chip, whose menu holds every status, and who touched the frame last in `ink-3` mono (`Alex · 12m`). Then Frame (W H, X Y, the device chips), Fill, Layout, Code and one Quality line, each a 13px title on a hairline. Fields are 30px high with no unit letters; rotation has a line only when it is not zero.                                                                                                                                                                                                                                                                              |
| Menus       | 30px rows of 13px text in `text-ink`, one 16px glyph column, quiet 11px group headings. The shortcut ends the row, as plain mono text with no cap, so all of them share one right edge; a check sits before it. A command that cannot run says why in a tooltip, never as a bare grey row. A side panel's own actions live in its "…" menu or in the menu of its title, not in rows of buttons.                                                                                                                                                                                                                                                                                                                                                                                               |
| Text        | 13px for labels, rows and names; 12px `text-meta` (tabular numbers) for meta; 11px mono for the zoom, the sizes, the counts and what an agent does with a frame, the zoom on a small pill of the ground's own colour, so it reads over a frame too; key caps 16px tall with 10px mono. Nothing in the editor chrome is above 13px. `text-ink-3` on `glass` is for a meta line, never for the one thing to read: over a white frame it has little to spare.                                                                                                                                                                                                                                                                                                                                    |
| Frames      | At rest a hairline of one screen pixel, corners of 3 and a soft shade, the same at every zoom. The corners round only the view: an export keeps the design's own. The hairline turns blue under the pointer, and a selected frame has a 1.5px `--signal` ring and 8px white grips instead. A frame the agent is drawing has a 1px cyan ring and a soft glow, the same at every zoom, with the agent beside it; while it is empty it shows the sketch of a page with two small jellyfish (`AsciiJellyfish variant="sketch"`), and only one sketch moves at a time.                                                                                                                                                                                                                             |
| Frame names | A status dot and the name, then, in 11px mono, what an agent does with the frame (`drafting · 3/5`) and in review its open marks by kind (`1 fix 1 keep 1 idea`, the digits alone under 230px on screen). The status, lint and checks tags show only on an unselected frame under the pointer, outside review: a selected frame shows its name alone.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Review Ink  | Strokes in `--fix`, `--keep` or `--idea`, never under 3 screen pixels, with a soft glow; a numbered badge on the `-solid` colour. Its note is 236px of `glass` on `rounded-menu` in the frame's margin: 16px out from the edge on the side of its mark, the first line level with the badge, 8px between two, signed in 11px mono with a first name and a short time (`Alex · 1m`). It goes beside the mark when the margin is too narrow, and the one being written wears a 1.5px ring in its mark's colour. Outside review mode, only an opened mark shows.                                                                                                                                                                                                                                 |
| Phone       | Below 640px Talk and Ask keep their glyphs, the islands keep the mark, the name and Share, Layers and Present move into "…", and the run cards keep to the left so the zoom pill keeps its corner above the bar. Ask is a sheet from the bottom.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## Motion

- **Curve**: `ease-abyss`, `cubic-bezier(.23,1,.32,1)`, for every move of the chrome. `ease-out` is the same curve.
- **Press**: the `press` utility scales to .97 over `--dur-press` (160ms).
- **Durations**: `--dur-instant` (80ms) to fade a hover in, `--dur-fast` (140ms) to fade it out. Then `--dur-base` (200ms) for an element entering, `--dur-slow` (280ms) for a panel and `--dur-slower` (420ms) for a number roll. `src/lib/motion.ts` mirrors them for script.
- **Never animate** zoom, pan, arrow-key nudges, undo or redo, typing or Tab selection.
- **Reduced motion**: a transform becomes a 120ms fade, and the shimmer, the beam and the jellyfish hold still. A global rule in `src/styles.css` enforces it; script animation goes through `animate()`.

## The jellyfish

The jellyfish is the agent's living signature: a procedural ASCII renderer, our own code, in `src/components/abyss/`. It adds no dependency.

`<AsciiJellyfish />` fills its box with a canvas:

```tsx
<div className="relative h-[560px]">
  <AsciiJellyfish count={6} avoid={[[0.28, 0.72]]} className="absolute inset-0" />
</div>
```

| Prop      | Default    | Meaning                                                                                                                                                                                               |
| --------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `variant` | `hero`     | `hero` is a background field of jellies rising slowly, for Sign in and Home. `mini` is one jelly of dots pulsing in place. `sketch` is two small ones over the empty frame an agent is about to fill. |
| `count`   | 5          | The number of jellies in a hero field.                                                                                                                                                                |
| `density` | 1          | The density of the glyph grid. At 1 a cell is 7x11px; 2 halves it.                                                                                                                                    |
| `size`    | 90         | A hero jelly's base radius in px. Sign in uses 118.                                                                                                                                                   |
| `violet`  | 0.2        | The share of violet jellies in a hero field.                                                                                                                                                          |
| `seed`    | 7          | The same seed draws the same field on every load.                                                                                                                                                     |
| `avoid`   | none       | Bands of the width kept clear, as fractions: the composer's column, for example.                                                                                                                      |
| `jellies` | none       | Where the first jellies of a hero field start, by hand, in place of the seeded ones: Home's approved picture.                                                                                         |
| `palette` | the theme  | Forces `dark` or `light`. By default it follows `.dark` on `<html>`.                                                                                                                                  |
| `still`   | false      | Holds one still frame, as reduced motion does.                                                                                                                                                        |
| `box`     | the canvas | The field's own size, for a canvas inside something scaled (a frame on the board).                                                                                                                    |
| `scale`   | 1          | With `box`, how many screen pixels one of its pixels takes, so the glyphs stay sharp at every zoom.                                                                                                   |

The component owns its canvas:

- It fits the canvas to its box and to the device pixel ratio, capped at 2.
- It draws on one shared clock, at 30 fps at most.
- It pauses while the tab is hidden or the canvas is off screen, and resumes without a jump.
- Under reduced motion it draws a single still frame.
- The canvas is transparent, so the page's own `--ground` or `--paper` shows through.
- It is hidden from assistive tech.
- `data-jelly-state` reads `running`, `paused` or `still`, for tests and debugging.

`<JellyGlyph />` is the agent's working indicator: a mini jelly in a small tile with a faint life ring. In a run card, where the card already says who works, the tile is a plain `bg-fill`.

```tsx
<JellyGlyph size={32} label="Diazo is working" />
```

Sizes are 18 or 24 in a row or chip, 20 on the agent's cursor and in the folded line of the cards, 28 beside the agent's name in Ask, 32 in a run card or beside a title and 44 alone, as in Home's composer. In the presence pill the agent's face is the same jelly, filling a dark disc (`--life-deep`, in both themes) while it works. Give it a `label` when nothing beside it says the agent is working.

The maths is in `jellyField.ts`, which has no DOM: the glyph ramp, the palettes, the field and the clock. `tests/jellyField.test.ts` covers it, and `tests/jellyfishBrowser.test.ts` checks the real canvas in Chromium.

## Do and don't

| Do                                                                                  | Don't                                                       |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `bg-action text-on-action` for the one action on a screen.                          | `bg-signal text-white`: it fails contrast in dark.          |
| `text-life` and a `JellyGlyph` for the agent at work.                               | Cyan for a person, a link, a success or decoration.         |
| A plain heading: `<h1 className="text-display font-medium">Three-step signup</h1>`. | A pill above the heading, or a coloured word inside it.     |
| A button that says what it does: "Send", "Create", "Invite".                        | A button with an arrow icon ("Send →", ↗).                  |
| `bg-fill-2` on a button, `bg-fill-3` on what is on.                                 | An opaque grey, or `bg-ink` for an active state.            |
| `glass` on the bar, `glass-strong` on menus over the canvas.                        | A bordered, opaque panel docked to the side of the canvas.  |
| Meta in `text-meta text-ink-2 tabular-nums` on glass: `step 3 of 5 · 0:42`.         | Mono for sentences, or a tagline in a mono pill.            |
| `press` on buttons, `ease-abyss` on what moves.                                     | Bouncy springs on chrome, or motion on zoom, pan or typing. |
| A hero jellyfish on Sign in and Home, at most one field per screen.                 | A jellyfish as filler in cards, menus or empty states.      |
