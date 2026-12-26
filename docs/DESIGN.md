# DESIGN - Diazo

Design tokens live in `src/styles.css` as CSS custom properties, mapped into Tailwind 4 via
`@theme`. shadcn is configured with style `radix-nova`, base color `neutral`, CSS variables on,
icon library `lucide` (`components.json`). Generate new shadcn components with the shadcn CLI
rather than hand-rolling primitives; it writes into `src/components/ui` per the aliases below.

## Source of truth

**The interface is being rebuilt.** The new one was approved on 2026-12-24. Its rules, colours and
measures are in [docs/design/interface.md](design/interface.md), and the lots are in
[ROADMAP.md](ROADMAP.md#the-new-interface). This page describes the app as it is today. Each issue of
a lot updates here the part it changes.

Until a screen is rebuilt, it follows **Abyss** (December 2026): the rules, tokens, glass recipe, motion and the jellyfish
are in [docs/design/abyss.md](design/abyss.md), the validated mockups in the Abyss canvas page
"Refonte". The direction: the canvas is deep water, the chrome thin glass that appears when needed,
one blue action colour, cyan life for the agent only, dark first with a real light theme. Abyss
replaced the "Cyanotype bench" of November 2026; the role names below stayed, their values changed.

## Palette

Role tokens in `src/styles.css`, light then dark (`.dark`); Tailwind classes `bg-<role>`,
`text-<role>`. Full table and rules: [abyss.md, Colour](design/abyss.md#colour).

- `--ground` `#edf0f3` / `#07090e` - the canvas and the app backdrop (`bg-ground`; `--canvas` is
  its alias).
- `--paper` `#f6f8fa` / `#0c1017` - a page. `--surface` `#ffffff` / `#11151d` - islands, cards,
  menus.
- `--fill`, `--fill-2`, `--fill-3` (ink 4.5 / 7.5 / 11%, white 5 / 9 / 14% in dark) - the three
  see-through fills: a field, track or key cap at rest; a button, a chip, a row under the pointer;
  what is on. They lift by the same step on a page, on glass and in a dialog.
- `--line` (12% in both themes) - the 1px ring; `--line-soft` the quieter divider.
- `--ink` `#0c1420` / `#edf1f7`, `--ink-2` `#465264` / `#a8b2c1`, `--ink-3` `#5a6576` / `#8a95a8` -
  text in descending emphasis, each at 4.5:1 or more; `--on-ink` is text on an ink fill.
  `--ink-ghost` - placeholders, unit letters.
- `--action` `#1f5af0` / `#2e64f5` (+ `--action-ink`, `--on-action`) - **the one action colour**:
  Talk, Invite, Send review. White text goes on `--action`, never on `--signal`.
- `--signal` `#2563eb` / `#4c82ff` (+ `--signal-wash`) - **people and selection**: selection, focus,
  a person's presence, a checked menu row, an on chip.
- `--life` `#087268` / `#5ee6d6` (+ `--life-ink` for text, `--life-wash`) - **the agent, and only the agent**:
  presence, cursor, the beam round a frame being written, thinking and streaming, a card at work, the
  jellyfish. `--agent`, `--agent-ink` and `--agent-wash` resolve to it. Never shown by colour alone
  (mark + beam pattern).
- `--fix`, `--keep`, `--idea` (+ washes) - the Review Ink marks. `--warn` - pending or risky, a
  hovered frame (`--caution` resolves to it).
- `--danger` (+ wash) - failure only, always icon + text. Delete is ink + confirm, not red.
  `--ok` (+ wash) - connected, passed, done.
- `--code` / `--code-ink` - the dark code well of `CodeBlock` and the HTML editors, both themes.
- `--glass`, `--glass-panel`, `--glass-strong` and their solid fallbacks - the chrome's material; use
  the `glass`, `glass-panel` and `glass-strong` utilities, not the raw values.
- Aliases kept for older screens, all resolving to the roles: `--well` and `--paper-deep` → fill-2,
  `--sub` → fill, `--ink-soft` → ink-2, `--ink-faint` → ink-3, `--brand` → signal, `--accent-ink` → danger,
  `--success*` → ok, `--warning*` → caution, `--glaze-ring` → agent. New code uses the role names.
- The primary button is ink with `--on-ink` text (the inverse button), one per screen.

## Typography

- **Geist** (400 / 500 / 600) for the chrome and its headings (`--font-ui`, `--font-display`,
  `--font-hero`), **Geist Mono** (400 / 500) for ids, sizes, key caps, code and the jellyfish's
  ASCII (`--font-mono`); also the 11px meta written on the canvas (the zoom, a size, a count, a run card's meta line). Self-hosted variable woff2 (latin + latin-ext) in
  `src/assets/fonts` with their OFL licences; no Google Fonts request for the UI's own faces. Every
  stack lists `'Doop Keys'` after its face: a 5 KB cut of Inter carrying only the key symbols
  (⌘ ⌥ ⇧ ⌃ ⌫ ↩ ⇥ ⎋, arrows), inlined in `src/styles.css`. A new symbol in a hint goes into its
  `unicode-range` and the subset (rebuild steps in `src/styles.css`).
- Rows and menu items stay 30px, chips 26px, and labels never wrap (`whitespace-nowrap` +
  `truncate`). Numbers are `tabular-nums` everywhere (set on `body`).
- **The scale** has five sizes, 11 / 12 / 13 / 15 / 36. The `--text-*` role tokens resolve onto them
  (each carries its line height and tracking, so one class sets all three). `text-[Npx]` is for a
  one-off the scale cannot name.

  | class          | size | used for                                                    |
  | -------------- | ---- | ----------------------------------------------------------- |
  | `text-micro`   | 11px | key caps, mono meta                                         |
  | `text-caption` | 11px | timestamps, counts, hints, badges, the line under a row     |
  | `text-meta`    | 12px | the editor chrome's meta: frame names, a folded line        |
  | `text-label`   | 13px | chrome labels, field labels, small buttons                  |
  | `text-body`    | 13px | the chrome's voice: rail rows, buttons, chips, menus, lists |
  | `text-copy`    | 13px | prose inside cards and dialogs (looser leading)             |
  | `text-lead`    | 15px | a dialog's lede, the composer's placeholder                 |
  | `text-heading` | 15px | card, panel and dialog titles                               |
  | `text-title`   | 36px | page titles (`DashTitle`)                                   |
  | `text-display` | 36px | the display line, the home greeting                         |

- **Weights**: 400 for text, field labels and a panel's section headings, 500 for buttons, titles and
  the display line, 600 for badges.
- Icons: `src/components/ui/icons.tsx` and nowhere else, stroke 1.6 (`ICON_STROKE`), 14 / 16 / 20px
  (18px on the editor bar's tools). The glyphs the Abyss mockups draw have their own paths there
  (`drawn`), the others come from Lucide (`icon`). No arrows in the UI (abyss.md, rule 4): no arrow icon in a button or link, no
  arrow character (`→`, `↗`, `->`…) in JSX or a catalogue string; chevrons for dropdowns, trees and
  previous / next only. ESLint holds all of `src` to it (`no-restricted-imports` on every lucide
  glyph with an arrowhead or an arrow stroke, download, upload, share, reply and sync included,
  `no-restricted-syntax` on the characters), with
  no exemption list; key symbols (`⌘ ⇧ ↵ ↑ ↓`) are not arrows. Tabs are icon + label; when a strip runs out of room (`useFitLevel`), the tabs not
  in view fold to their icon first (`PanelIconTab compact`), then the open one, each keeping its
  label as the accessible name and in a `Tooltip`. One glyph per destination: Community is `WebIcon`,
  Automations `WorkflowIcon`, Integrations `BlocksIcon`.

## Shape and depth

- Named corners, one per kind of thing: `rounded-pill` (fully round: every button, the bar, the
  islands, chips), `rounded-tag` (6px, badges, checkbox squares, key caps), `rounded-row` (8px,
  list, menu and rail rows), `rounded-control` (10px, compact fields, a button of several lines),
  `rounded-field` (12px, a 40px field and the wide button that goes with it, the rail's tiles),
  `rounded-menu` (14px, menus, popovers, notes), `rounded-cover` (14px, a canvas's or a library's
  picture), `rounded-card` (16px, cards), `rounded-panel` (18px, the editor's side panels),
  `rounded-sheet` (22px, dialogs), `rounded-hero` (26px, Home's composer),
  `rounded-frame` (3 screen pixels, a frame on the canvas). Use these, never a `rounded-[Npx]`; `cn()` knows them all, so a later one wins.
- Elevation, no borders on controls: 1 a fill and no ring (`shadow-ring`, a 1px ring, is for a
  picture or a preview that needs an edge; a field has `shadow-field`, a thin inner line), 2
  `shadow-panel` (islands over the stage, the glass shadow; `shadow-float` is its alias), 3
  `shadow-pop` (menus, toasts), 4 `shadow-modal` (dialogs, the strong glass shadow, over `--scrim`).
  Focus is a 2px signal outline offset 2px, or for a field a signal ring plus a 3px signal wash.
- Glass: the `glass` utility (blur 24, saturate 165%) for the bar, the islands and run cards,
  `glass-panel` (denser) for the side panels, `glass-strong` (blur 30) for menus, tooltips and
  dialogs. Each dims what is behind it, so a white frame leaves no stain, and falls back to a solid fill without `backdrop-filter` or
  under `prefers-reduced-transparency`.
- The editor is a **floating shell** by default: islands on elevation 2, a 12px gutter.
  Docked is an option (Settings → Appearance).

## Motion

Tokens in `src/styles.css` and mirrored for script in `src/lib/motion.ts` (`DURATION`, `EASE`,
`SPRING`, `staggerDelay`, `useReducedMotion`, `animate`); `tests/motion.test.ts` keeps the two in
step.

- Durations: `--dur-instant` 80ms (hover in), `--dur-fast` 140ms (hover out), `--dur-press` 160ms
  (press), `--dur-base` 200ms (enters, tab glide), `--dur-slow` 280ms (panels, shared expand),
  `--dur-slower` 420ms (number roll). Tailwind: `duration-instant|fast|normal|slow|slower`.
- Curves: `ease-abyss` (`cubic-bezier(.23,1,.32,1)`, every chrome move; `ease-out`, the enter
  curve, is the same), `ease-in-out` (between two states), `ease-exit` (leave), and three
  springs as CSS `linear()`: `ease-spring-soft` (400ms: dialogs, toasts, shared expand),
  `ease-spring-snap` (320ms: segmented pill, chips), `ease-spring-pop` (450ms: something landing).
- Enter: opacity 0→1, 6px up, .98→1 (`animate-enter`). Exit at 70% of the time on `ease-exit`, 4px
  down, no overshoot (`animate-exit`). Stagger 30ms over the first eight items
  (`stagger-children`). Hover is colour only, 80ms in / 140ms out. Press scales to .97 over 160ms
  (`press`).
- AI states are agent cyan (life): the status label rolls through steps under a 2s shimmer
  (`shimmer-text`) and folds to "Thought for 12s"; streamed words fade in from a 4px blur
  (`word-in`); a 1px conic beam travels round a frame being written (`agent-beam`).
- Never animate zoom, pan, arrow nudges, undo/redo, typing or Tab selection.
- Reduced motion: transforms become 120ms opacity fades; the shimmer, beam and glaze hold still. A
  global rule in `src/styles.css` enforces it; script animation goes through `animate()`.

## Theme

- **Dark is the default** (Abyss is dark first): a browser with no stored preference starts in dark,
  and only "system" follows the OS. `.dark` on `<html>` switches every token above. The shadcn semantic set
  resolves through `--paper` / `--ink`, so `.dark` redefines only the primitives and shadows.
- The preference (`light` / `dark` / `system`) lives in `localStorage` under `doop-theme`, per
  browser. `index.html` paints it before the bundle loads; `src/lib/theme.ts` owns it after that
  (`initTheme()` in `main.tsx`, `useTheme()` in components). Controls: Settings -> Appearance and
  the account menu.
- `--ok`, `--caution`, `--danger` and their washes are the status colours; use them (`bg-ok-wash`,
  `text-ok`) rather than literal greens. Text on an ink fill is `text-on-ink`, never `text-white`,
  so it flips with the theme. Text on the blue action fill is `text-on-action`; white text on a
  `--signal` fill fails contrast in dark, so blue fills with text use `bg-action`. `text-white` is
  for dark overlays, which stay dark in both themes.

## Marks (Diazo)

The product is **Diazo** (a non-commercial fork of doop; doop's name and Disc-D logo are its
owner's trademarks and are not used). The brand sheet is the canvas page "00 Brand — Diazo"; the
source SVGs are in `.github/assets/diazo/`. Everything is drawn inline from
`src/components/Logo.tsx`, never from an image.

- **The mark ("02 Contact")**: an ink-outline D, the original, and offset bottom-right of it a
  solid signal-blue D, the print, which knocks a gap out of the outline where they overlap. One
  48-unit box. `Logo` is the colour mark (outline in the text colour, print in `--diazo-signal`,
  `#3d74ff` in both themes); `DiazoMark` is the inline glyph, one colour by default (`tone="color"`
  for the blue print, `color` for a pill). No tile, no container: the mark sits on the surface.
- **The wordmark**: "diazo", lowercase, Familjen Grotesk outlined into paths (no font loads), the
  i's dot a small blue print D. `DiazoWordmark` alone, `Wordmark` the mark + word lockup (headers,
  the auth card). It reads as "Diazo" to assistive tech; prose writes "Diazo" capitalised.
- **The reveal** (`DiazoMark animated`, the home greeting): the original draws its outline, then the
  print lands on it from the top left. Once, never looped; a plain fade under reduced motion.
- **The Diazo Agent** (the built-in agent; mention `@diazo`, `@doop` still routes): its own face,
  `DiazoAgentMark`, the two Ds smaller in the agent's life cyan (`--diazo-agent`: `#087268`,
  `#5ee6d6` in dark) on a ringed surface disc. `working` animates it (an arc chases the ring, the original is
  redrawn, the print pulses); at rest under reduced motion.
  In the presence pill the working agent is its jellyfish instead (`Avatar`).
  `solid` is white Ds on a filled disc: `RoleMark` uses it in each role's crew colour. An outside
  agent never wears it: a known brand gets its `BrandMark`, an unknown MCP client the mono mark.
- **Colours**: the print is `--diazo-signal` (the signal blue), the agent `--diazo-agent` (life).
- **The jellyfish** (`src/components/abyss/`): `AsciiJellyfish` is the agent's living signature, an
  ASCII field for the Sign in and Home heroes (`variant="hero"`) or one pulsing jelly of dots
  (`variant="mini"`); `JellyGlyph` is the agent's working indicator (18 / 20 / 24 / 28 / 32 / 44px).
  Usage and rules: [abyss.md, The jellyfish](design/abyss.md#the-jellyfish). The app icon (`desktop/app-icon.png`, from `app-icon-1024.svg`) is the colour mark on a
  pale gridded tile; favicons are `public/favicon.svg` (follows the OS theme) plus PNG/ICO
  fallbacks in the light colours.

## Component catalogue (Storybook)

- `bun run storybook` serves the catalogue on :6006; `bun run build-storybook` writes
  `storybook-static/`. Config in `.storybook/`, stories in `src/stories/` (CSF3, `*.stories.tsx`).
  It rides on the app's own `vite.config.ts`, so Tailwind, the `@` alias and the fonts need no second
  setup, and the toolbar's theme switch flips `.dark` the way `src/lib/theme.ts` does.
- Foundations (colours, the type scale, radii, shadows, every icon) render from the live tokens;
  Primitives cover `src/components/ui`; Marks is the one page every logo and avatar comes from
  (Diazo, its reveal, the Diazo Agent at rest and at work, the brands);
  Shell shows the rail and the search palette with sample data; Agent shows a run, in Ask (the seven
  states, the steps, the words, the chips) and step by step in the tasks view. A new primitive is not done until it
  has a story, and a new screen starts from this catalogue rather than from a blank file.

## Component index (`src/components/ui`)

Screens compose these; they do not draw their own buttons, fields, sizes, weights or colours (an
ESLint `no-restricted-syntax` rule in `eslint.config.js` holds `src/pages/**`, `src/components/**`
and `src/integrations/**` to it, banning raw elements and `role="button"` divs, arbitrary and
stock Tailwind type sizes and radii, `leading-[…]` / `tracking-[…]`, weights past `font-semibold`
and hex colours; only the not-yet-migrated editor chrome, listed in `LEGACY_CHROME`, is exempt).
Each has a story.

- `Button` - a pill with a fill and no edge (`bg-fill-2`): `sm` 28px, `md` 32px, `lg` 36px for a
  page's header, `bar` 32px in a toolbar; `size="inline"` is a boxless text action at the caption
  step (`bare` in a selection bar, `link` in a card or callout) and `size="auto"` grows with its
  lines, on `rounded-control`. One ink `primary` per screen; `variant="action"` is the blue fill
  with `--on-action` text, the one action of a screen such as Sign in or Connect; `clear` the quiet
  button beside a hero or a page title (Import, a second action), its fill on a blur; `glass` the
  real glass, for a button over a picture, a frame or running text;
  `IconButton` - a glyph on a disc (sm 24px / md 30px / lg 32px, `shape="square"` in a field or a
  tiled row, `on` keeps the fill of an open panel's toggle, `aria-label` required;
  `variant="primary"` is the ink send button, `frosted` the chip over a preview image, `danger` a
  row's remove ✕, and `frostedSurface` is that chip's surface for static marks beside it, which
  bring their own corner); `Pressable` - the
  chrome-less button a card tile, list row or inline text action is made of (focus ring only);
  `MenuButton` - a dropdown trigger with a trailing chevron (`ring` in a header, `quiet` inside a
  composer); `Chip` - the 32px suggestion pill with an 18px icon tile
  (`ChipIcon`), faded until hovered, focused or `on`; `ToggleChip` - the chosen-one-of-many pills
  (`ToggleChipItem size="sm"` for the compact shelf filters).
- `Input` / `Textarea` / `Field` / `Checkbox` / `Segmented` - form controls (a field is
  `bg-fill` with a thin inner line, blue once focused;
  `Textarea variant="code"` is the dark HTML editor, `hero` the borderless 22 / 36px composer
  line of Home, whose type `heroTextClass` repeats for the ghost suggestion over it); `Switch` - an on/off that applies at once
  (brand track, `size` sm 26x16 / md 34x20); `Select` - one value from a short list
  (`SelectTrigger` `size` sm 32px / md 36px / auto, `variant` ring, a ring control like `Input`, or
  quiet, the bare ink-2 label and chevron of a row's detail line, as Share sets its link access;
  `value=""` shows the
  placeholder and no `SelectItem` may use the empty string, so a real "none" needs a sentinel);
  `SearchField` - the leading-glyph search
  (`ring` 30px pill, `bar` the palette's 48px top line; `size="header"` puts the ring on its own
  40px row on a phone and caps it at 320px from md) wrapping a bare Input, with a `trailing` slot
  for a `Kbd`; `Kbd` - a 16px key cap, 10px mono on a quiet fill, no edge.
  `StepSlider` - one pick from a short ordered scale (reasoning effort): the level named above a
  pill track filled to a round thumb, a dot per step, a native range input underneath.
  `variant="rail"` is a section of a menu: the label and the level on one line, a 4px rail, a word
  at each end (`ends`), a line on what the level changes (`hint`) or why there is none (`note`), as
  tall at every level, and ↑ ↓ left to the menu.
- `Card` (`tone` default/flat/raised/dashed, `shape` hero for the 18px empty-state corner),
  `SettingsCard` - one section of a settings pane (Settings, Workspace, Admin): no box, a 15px
  title and a line of description, its rows on hairlines, separated from the next section by
  space (`tone` is accepted and ignored); `CardRow` - its labelled row, which leaves no gap on a
  phone when it holds only an action, and whose
  `control` slot holds the field at one width (`controlWidth` md 280px, lg 420px) so a card's
  fields line up, full width on phones; `EmptyState` (`card` hero on a list page, `dashed` with an `illustration` row on a table page:
  title, description, one `action`), `Tile` (the cover-and-meta grid tile on Home, Community and
  Admin: `tone` frosted/solid, `TileCover aspect="5/3|16/10|4/3"` the well with Home's card shadow, `TileBody`,
  and `MetaLine`, which joins its parts with the quiet `·` and takes a separator-free `trailing`
  badge), `Callout`, `Note`, `Badge` (`tone` default/accent/outline/
  admin/banned, `brand` for the one highlighted option, `success` for a confirmed state; `shape`
  `pill` is the truncating source tag in a review header), `Dot`, `StatusLabel` (a `Dot` plus
  caption, `tone` done/muted: the "connected / not connected" line), `Progress`, `Skeleton` (`shape="tile"` takes the
  Tile's `aspect` and matches its footprint, `row` a 56px list row, `card` a 150px card),
  `CodeBlock`, `List` (`PersonRow` is one person on a line: `avatar`, `name`, `detail`,
  `trailing`), `ChoiceList` / `ChoiceRow` (a ringed panel of rows to go to, as Settings → Doop Agent lists its connections: `icon` an `AppIcon`, `title`, `description`, a chevron unless `trailing`; the import picker's sources, a frame's export formats), `SelectionBar` (`count`, `total`, `actions` of `SelectionBarAction`s: the "N of M
  selected · Clear" line over a checklist), `Steps` / `Step` (a numbered how-to, numbered by a CSS
  counter), `Tabs` (`TabsList variant="card"` is the phone's full-width pane
  switcher), `Dash*` (the dashboard frame; on a phone `DashHeader` draws the
  brand row itself, a rail toggle plus wordmark, whenever an `AppRail` is mounted, and the rail
  opens as a left drawer that closes on any pick) - surfaces and content. `AppRail` is a slim
  icon column, `DashSidebar variant="slim"` (64px, transparent): the mark, then Home, Search,
  Shared with me, Libraries, Automations and Community as 40px `IconButton`s with a `Tooltip`,
  Settings and the account face at the foot; the account menu carries Integrations and the
  agents. On a phone it opens as the labelled drawer. `WorkspaceSwitcher` is the quiet label and
  chevron over Home that picks All canvases or a workspace and opens its panes. Settings and
  Admin draw the wide rail from the same parts: `DashSidebar variant="rail"` (borderless, `bg-sub`, 236px), `DashSidebarBrand`
  (the Diazo mark as the home button, with the rail's own controls as children), `DashSectionLabel
density="rail"` (the group caption with its chevron) and `DashNavItem density="rail"` (the 31px
  row; `as="div"` for a static row such as an agent, `count` for a mono number, `trailing` for
  anything else). `DashHeader variant="bare"` drops the fill and the rule on the rail pages.
  Home, Libraries, Automations, Integrations, Community and Workspace mount `AppRail`, passing
  their own group of glyphs as children.
  `src/components/FramePreview.tsx` is the one frame-image-with-fallbacks (empty / failed, failure
  keyed per frame id) every thumbnail, card cover and gallery figure renders through. Its
  `src/components/library/ItemThumb.tsx` is a library item's image (its own thumbnail, else the
  frame preview cropped to the item's box, else `FramePreview`), and `LibraryTile.tsx` a library on
  the Libraries page (four item thumbnails as the `TileCover`, families · variants · role).
  `FrameThumb` is the boxed well a row or menu item leads with (`rounded-row`, `shadow-ring`,
  paper-deep fill): `size` xs 34x22 (table rows, menu items), sm 64x40 (list rows, the search
  palette, the export checklist), md 96px tall at its column's width (frame strips).
- What went wrong, went well or is worth knowing: `Callout` (a wash of its role, no border, the glyph
  on its first line; `action` is the one button that answers it, at its end or under it),
  `Note tone="error|success"` (a line under a field) and `FailureLine` (a list that did not load, a
  change that was not saved, with `onRetry`). All three lead with the same glyph, `AlertIcon` for a
  failure, and a failure is announced. A list that did not load never reads as an empty one, and a
  refused value says what is expected.
- `List` rows (`ListRow`, `ListItem`, `ListTitle`, `ListSummary`, `ListMeta`) carry the side panels'
  look themselves: no rule between them, a fill under the pointer, one line each. `CodeBlock` brings
  its own dark tokens, edge and Copy button; `Checkbox` takes a click on its square with or without a
  label. Add none of these from outside.
- `Modal`, `Sheet`, `AlertDialog`, `DropdownMenu`, `ContextMenu`, `Tooltip`, `Toast` - overlays.
  Every dialog speaks one language (abyss.md, Dialogs; Share is the reference, mockup 09):
  `glass-strong` over the blurred `--scrim`, `rounded-sheet` (22px), 22 / 24px padding, a 15px
  `ModalTitle` (its `context` prop sets the quiet ink-3 words after it: the canvas name, a repo, a
  price, never an eyebrow pill), 13px `ModalLede` and body in ink-2, the round × in the corner after
  the content in focus order, and `ModalActions` right-aligned with at most one blue
  `variant="action"` button; Cancel and Close stay ghost or ring. It enters 6px up from .98 over
  280ms on the Abyss curve and leaves in 200ms. `ConfirmDialog` confirms with the blue action, or
  ink for a destructive one (Delete is ink + confirm, not red). `Sheet` is the same glass on its
  side's two corners; a plain width or height from its caller wins over its own. On a phone the
  actions share the foot, but one placed before a `ModalSpacer` keeps its size at the left. A
  `Toast` shows over an open sheet or dialog, and pressing it does not close them. What a phone's
  sheet opens with a field in it unfolds inside the sheet (`PagesFoot`, `CodeLinkSection`): a
  `Popover` would sit outside it, and could not be typed in. The command palette is a `Modal` around
  `Command`: a 56px search line at 15px, ink-3 group captions, 32px rows and each chord as a `Kbd`
  (`CommandShortcut`).
  A dropdown is one menu everywhere: `DropdownMenuContent width="sm|md|lg"` (160 / 220 / 260px;
  unset is the 340px reading width) instead of a `w-[…]` or a re-skin, `DropdownMenuCaption` over a
  group, `DropdownMenuRadioGroup` / `DropdownMenuRadioItem` for pick-one rows (the check is drawn
  for you), and `description` on an item or radio item for the caption sub-line under its label.
  The model menu (`ModelMenu.tsx`, `ModelRows.tsx`) is the one menu that picks a model: a `Popover` of
  the same 30px rows, each a star then a name, with a second panel beside it for a connection's
  models, a sheet on a phone. A connection goes by its own name with its logo before it, in the
  column of the stars (`ProviderMark`; a server for an endpoint the person added). Where it runs is
  said in Settings, never in brackets after the name. Its lists hold still while a search runs, and
  fade where they go on (`MenuScroll`). A popover that must not cover its own field takes a
  `PopoverAnchor` over that field.
  A right-click menu is 220px wide, or up to 280px for a label its chord leaves no room for (off a
  Mac, ⌘ is written Ctrl+). `ContextMenuContent` sets that. Its rows are `ContextMenuRow`s: the glyph,
  the label, the chord, and `blocked`, the reason a command cannot run, told in a tooltip.
  `Disclosure` (`collapsible.tsx`) - the fold-away aside in place of a `<details>`: a label with a
  turning chevron, the body kept mounted while folded.
- `RunRow`, `RunDetail`, `RunStateMark` (`src/components/runs/`) - an agent's work, told one way
  everywhere. A run in a list is a 48px row on two lines: the agent on a 28px tile, the title over
  who asked and where, then the state over the time. The state is a mark and its word, never a mark
  alone: cyan only while an agent works, amber only for a run that waits for an answer, red for a
  failure. A run opens in the list's place, not in a dialog over it, and its commands stay at the
  foot. A long list uses pages and `content-visibility`, not a virtual list. Above the bar a run is
  a `RunCardView` (`src/components/editor/RunCardStack.tsx`): one line of title, one of mono meta, one
  action. Its time runs while an agent works, and any other age is told to the minute.
- `PageHeader`, `PageBody`, `PageTabs` / `PageTab`, `PageSectionHeading`, `PageState`,
  `PageStateScreen`, `StillJelly` (`page.tsx`) - the secondary pages' language on the slim rail
  (Settings, Workspace, Libraries, Automations, Integrations, Community, Admin): a quiet 15px title
  with the page's actions at the right edge (one `action` button at most), quiet text tabs for
  panes (the lit one on `bg-fill-3`, brought into view when the row is wider than a phone), and one calm full-page state for not found, no access and
  nothing yet: a still jellyfish, a 15px title, one sentence, one action (`PageStateScreen` adds
  the wordmark when there is no rail, as for a canvas).
- `AuthScreen` + `AuthCard` (`screen.tsx`) - every signed-out screen (sign-in, OAuth consent, the
  desktop hand-offs): the wordmark and a `DashTitle` on one card, with
  `AuthCardText` for its prose and `align="center"` for a centred card. `InstallBlock` - an agent's
  one-click install in Connect AI (Codex, Claude Desktop, Cursor): `action`, a `status` line, an
  `error`, and the `manual` steps in a `Disclosure`.
- `Avatar` - the one presence face: a disc on a 2px surface collar, any px `size` (24 in the
  presence pill, 18 on a canvas card, 28-32 in menus and rows); a person is dark initials on a
  pastel of their colour, the same in both themes, an agent its brand mark on the surface (the
  built-in Diazo Agent: its own ringed face filling the disc), `glaze` for an agent at work (the
  Diazo Agent shows its jellyfish instead), `stacked`
  to overlap, `children` replaces the initials. `PresenceFace` in `PeerAvatars.tsx` is the same
  component under the canvas chrome's name. `AvatarStack` (the first `max` people plus a "+N"
  disc), `tone="ink"` (the account's own face: initials on an ink disc, no collar), `initials()`
  (the one first-and-last-letter rule), `BrandMark` - every third-party logo (`<BrandMark brand="figma" size={16} />`; figma, github,
  canva, photoshop, meta, claude, openai, cursor, gemini, google, apple, microsoft, slack, linear, openrouter,
  deepseek, kimi, opencode);
  `AppIcon` is a model provider, import source or export format as doop.design's "Works with" row draws it:
  the brand tile (23% corners, inset edge and soft drop) with its glyph at 56% (`claude`, `claude-code`, `openai`,
  `gemini`, `openrouter`, `opencode`, `deepseek`, `kimi`, `seedream`, `codex`, `cursor`, `mcp`, `headless`, `github`, `figma`, `photoshop`, `canva`, `website`, `live-app`, `pdf`, `png`, `svg`,
  `jpg`), 32px in a list row and 40px beside a modal title,
  `Wordmark`, `Logo` / `DiazoMark` / `DiazoWordmark` / `DiazoAgentMark` (`src/components/Logo.tsx`,
  rules under Marks below), `icons.tsx` - identity. Feature tiles (`FigmaTile`, `MetaTile`, the
  integrations' `Tile`s, `AgentIcon`, `ProviderMark`) compose a `BrandMark`; nothing else inlines a logo path.
- Editor chrome (`PropertyField`, `Toolbar`, `Panel`, `Menu`) - the canvas page's own set, still on
  exact pixel sizes until its pass. `Panel` has three surfaces: `floating` (a `glass-strong`
  island over the board), `docked` (a flush column with a hairline on its canvas side, the Appearance setting's
  docked layout) and `inline` (filling a phone sheet, whose glass and corners show through).
- Sizing a primitive: a named step (`text-body`) where the box height is fixed or a `leading-*` sits
  beside it; a step with a leading modifier (`text-body/4`) where the box came from padding plus the
  browser's default leading, so putting it on the scale did not grow it.

## Aliases (`components.json`)

- `@/components` -> `src/components`, `@/components/ui` -> `src/components/ui`,
  `@/lib` -> `src/lib`, `@/hooks` -> `src/hooks`, `@/lib/utils` -> `src/lib/utils`.

## Breakpoints

- `--breakpoint-xs`: `30rem`, `--breakpoint-md`: `56.25rem` - custom additions on top of
  Tailwind's defaults.
