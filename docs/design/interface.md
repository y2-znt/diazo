# Diazo's interface: the design rules

How every screen of Diazo looks and where each thing is, for people and agents who build its UI. Read it before you touch a screen, a token or a component.
Status: approved 2026-12-24, being built lot by lot ([DIA-83]). A screen that is not rebuilt yet still follows [abyss.md](abyss.md).

People do three things in Diazo: look at pages, change them by hand, and ask an agent to change them. Each of the three has its own place, and everything stays quiet around the design.

## The rules

These rules are Bryan's. They are not open to debate in a pull request; change them with him first.

1. **The design comes first.** Around it there is white, grey, black and thin lines. No glass, no blur, no gradient, no glow, no pile of cards.
2. **Colour means somebody.** Yellow is you, cyan is an agent, pink is another person. They are never decoration, and never the colour of a text.
3. **One place for each thing.** Ask, the layers and the assets are at the left. What you picked, and its settings, are at the right. The bar at the bottom holds the tools, and only the tools.
4. **Ask never covers the page.** It lives in the left column. The same field speaks to the Diazo Agent and to the agents connected from outside.
5. **What an agent draws stays.** Nobody has to keep it. A name says who changed what, and ⌘Z takes it back.
6. **One click less.** What people use every day is never behind "…".
7. **No arrows.** No button, link, glyph or sentence of the interface carries one. The glyphs that are allowed and banned are listed in [abyss.md, rule 4](abyss.md#the-rules); that list stays true.
8. **Light first, with a real dark theme.** Text holds 4.5:1 in both.
9. **Calm motion.** The curves and the durations of [abyss.md, Motion](abyss.md#motion) stay. Nothing moves by itself in the editor except a mark that says an agent is at work.

## The approved screens

They are in Diazo, on the canvas "Diazo · Refonte frontend", pages "Nouvelle DA · 00" to "Nouvelle DA · 08". Each screen has a number, written like 028 here and in the issues. Page 00 says, function by function, which screen shows it. The product and the people drawn on them are invented.

- **This document wins** on a colour, a size or a rule. **The screen wins** on what is there and in which order. **An issue wins** on what is built now and what waits.
- **A function nobody drew is not a function to remove.** Keep it, put it where its neighbours are, and say so in the pull request.
- The canvas is on the team's own instance. From outside the team, ask for a picture in the issue or in the pull request.

## Three registers

| Register       | Where                                                                             | How it speaks                                                                                                             |
| -------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| The front door | Sign-in, the header of Home, Community, the hand-offs of the desktop app, errors. | The brand at full: a red gradient, big capitals, one word on yellow, centred, slowly animated. It comes with its own lot. |
| The house      | Settings, libraries, automations, workspaces, administration.                     | White, a 232px list at the left, one page title in capitals, thin lines. No box inside a box.                             |
| The editor     | A canvas and everything that opens over it.                                       | Calm. 13px text, white, greys, black. The brand's red never comes in.                                                     |

## Colour

Colours are role tokens in [`src/styles.css`](../../src/styles.css). Write the Tailwind class of a role, never a hex value.

| Role            | Token                               | Light                           | Dark      | Use                                                                                                                       |
| --------------- | ----------------------------------- | ------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------- |
| Ground          | `--ground`                          | `#F5F5F5`                       | `#111113` | The canvas around the frames. A block of code.                                                                            |
| Paper           | `--paper`, `--surface`              | `#FFFFFF`                       | `#1A1A1C` | A page, a column, the bar, a menu, a dialog.                                                                              |
| Fill            | `--fill`                            | `#0B0B0C` 4%                    | black 35% | At rest: a compact field, a key cap. A layer or a page of the canvas under the pointer.                                   |
| Fill 2          | `--fill-2`                          | `#0B0B0C` 8%                    | white 7%  | The tool or the tab that is on, a chosen row, a button that is off. A line of a menu or a plain button under the pointer. |
| Fill 3          | `--fill-3`                          | `#0B0B0C` 12%                   | white 12% | Under the pointer, on something that already has fill 2.                                                                  |
| Line            | `--line`, `--line-soft`             | `#E2E2E4`                       | `#2C2C30` | A 1px rule, the edge of a column, a menu or the bar.                                                                      |
| Edge            | `--edge` (new)                      | `#C9C9CF`                       | `#4A4A51` | The 1px ring of a field and of an outlined button.                                                                        |
| Ink             | `--ink`                             | `#0B0B0C`                       | `#F4F4F5` | Text, glyphs, the one black button of a view, focus.                                                                      |
| Soft ink        | `--ink-2`, `--ink-3`, `--ink-ghost` | `#66666B`                       | `#A4A4AB` | A second line, a label, a placeholder.                                                                                    |
| On ink          | `--on-ink`                          | `#FFFFFF`                       | `#0B0B0C` | Words and marks on ink and on danger.                                                                                     |
| You             | `--you` (new)                       | `#FFFF2D`                       | the same  | Your marks: the squares round what you picked, your initials, what waits for you.                                         |
| Agent           | `--life`, `--agent`                 | `#10CBFF`                       | the same  | Any agent: its square, its cursor, its name tag, what it is drawing.                                                      |
| Others          | `--others` (new)                    | `#F3C4D4`                       | the same  | Another person: cursor, name tag, initials, what they picked.                                                             |
| On a mark       | `--on-mark` (new)                   | `#0B0B0C`                       | the same  | Words and thin edges on yellow, cyan and pink, in both themes.                                                            |
| Fix, keep, idea | `--fix`, `--keep`, `--idea`         | `#E0084C`, `#00854A`, `#2B5BFF` | the same  | The three marks of a review, with white figures. Never the colour of a text.                                              |
| Danger          | `--danger`                          | `#B4232C`                       | `#FF8A8F` | A failure, or a button that deletes. Always with words.                                                                   |
| Scrim           | `--scrim`                           | `#0B0B0C` 28%                   | black 55% | Behind a dialog. No blur.                                                                                                 |

What is black in both themes, like a tip, a notice or a tag under the pointer, is `#0B0B0C` with white words, and `#A4A4AB` for a key.

A light wash behind a line (the lines of a diff, a field that failed) is 10% of danger, fix, keep or idea.

Some roles lose their own colour. Their names stay until [DIA-18] cleans them up:

- `--action`, `--signal`, `--brand` and `--ok` become ink. A link inside a sentence is ink, underlined.
- `--life-ink`, `--agent-ink` and `--caution-ink` become ink: a colour never carries the words.
- `--warn` becomes the yellow of what waits for you: a fill with black words on it, never a text. A warning that waits for no answer is ink, with its glyph.

### Contrast

A test reads the values and fails when one of these pairs goes under 4.5:1.

| Words     | On                                 | Light            | Dark       |
| --------- | ---------------------------------- | ---------------- | ---------- |
| Ink       | paper, ground, each fill           | 13.9 or more     | 11 or more |
| Soft ink  | paper                              | 5.7              | 7.0        |
| Soft ink  | ground                             | 5.2              | 7.6        |
| Soft ink  | fill over paper, fill 2 over paper | 5.2, 4.8         | 7.6, 5.8   |
| Danger    | paper, ground                      | 6.5, 6.0         | 7.7, 8.3   |
| Danger    | its own wash over paper            | 5.5              | 6.5        |
| On ink    | ink                                | 19.7             | 17.9       |
| On ink    | danger                             | 6.5              | 8.7        |
| On a mark | you, agent, others                 | 18.4, 10.3, 12.8 | the same   |
| White     | fix, keep, idea                    | 4.9, 4.7, 5.2    | the same   |

- Soft ink goes under 4.5:1 on fill 3, and on fill 2 over the ground: words there are ink.
- White on yellow is 1.1:1, on pink 1.5:1, on cyan 1.9:1: never. These three colours cannot be seen on white by themselves either, so a mark in one of them has a 1px black edge.
- A state is never told by colour alone. A shape, a name or a word says it too.

## Type

| Face                              | Token          | Use                                                                                                                                    |
| --------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Geist 400, 500                    | `--font-ui`    | Everything one reads or clicks: also the name of a frame, a size, a time, an ID, a commit, the key of a command in a menu.             |
| Share Tech Mono 400               | `--font-label` | Two things. A tag: a name, a few words or a distance, on yellow, cyan, pink or black, with square corners. And code, with secret keys. |
| Chivo Mono 500, capitals, -0.03em | `--font-title` | The title of a page of the house, and the front door.                                                                                  |

`Doop Keys` draws ⌘, ⌥ and ⇧ after each face. Geist Mono stays for the jellyfish alone, and leaves with it.

| Size    | Classes                                   | Use                                              |
| ------- | ----------------------------------------- | ------------------------------------------------ |
| 13 / 18 | `text-body`, `text-label`, `text-copy`    | Everything, unless a line below says otherwise.  |
| 12 / 17 | `text-meta`, `text-caption`, `text-micro` | A second line, a time, a count, a group heading. |
| 16 / 24 | `text-heading`, `text-lead`               | The title of a dialog.                           |
| 32 / 36 | `text-title`, `text-display`              | The title of a page.                             |

500 is for a button, a tab, a name and a title. 400 is for the rest. There is no 600. Figures have one width where they line up or change in place. The letters of a face, the big words of the front door and a field on a phone (16px, or iOS zooms the page) have their own sizes.

## Shape, space and depth

- **Two heights** for buttons and fields: 28px with corners of 6 in the editor and in a row, 36px with corners of 8 on a page and in a dialog. On a phone and at the front door, 44px with corners of 10, when their lots come.
- **One black button per view**, plus the one that sends the field beside it. The others are outlined or plain. A button that deletes has its words in danger, and says what goes.
- **Corners**: 4 for a tick, 6 for a row, 8 for a tool or a notice, 10 for a menu, 12 for the bar, 16 for a dialog. A tag has none. Nothing has round ends except a person's face, a comment's pin, a radio and a dot.
- **A frame** on the canvas has square corners, a 1px line and no shadow. The canvas has no dots.
- **Space** follows 4, 8, 12, 16, 24 and 32.
- **Depth**: a column, a card and a row have a line and no shadow. What floats has the line and one soft shadow, in black: `0 4px 14px` at 6% for the bar, `0 12px 32px` at 12% for a menu, `0 24px 64px` at 18% for a dialog.

## The shared pieces

They are in `src/components/ui`. When there are two numbers, the second is for a page or a dialog.

| Piece                              | At rest                                                                                                                                                        | Its states                                                                                                                                                                                                                         |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Button                             | 28px, 11px of air, corners of 6, or 36px, 14px, corners of 8. Main: ink with on-ink words. Outlined: paper, 1px of edge. Plain: nothing behind it, 8px of air. | Outlined: its edge becomes ink under the pointer. Plain: fill 2 under the pointer. Focus: 2px of ink, 2px away. Off: fill 2 with soft ink. Deletes: outlined or plain, words in danger; its edge becomes danger under the pointer. |
| Field, select                      | 28px, 8px of air, corners of 6, or 36px, 10px, corners of 8. Paper, 1px of edge. Its label above in 500, 6px away.                                             | Select: ink edge under the pointer. While one types: 2px of ink. Wrong: 2px of danger, and the reason in danger 6px under it.                                                                                                      |
| Compact field, in the right column | 28px, corners of 6, fill, no edge. Its label in soft ink at the left, its value at the right.                                                                  | While one types: 1px of ink.                                                                                                                                                                                                       |
| Switch                             | 36 by 22px, corners of 6, with a 16px thumb whose corners are 3, 3px inside. Off: paper, 1px of soft ink, a thumb in soft ink.                                 | On: ink, with an on-ink thumb at the right.                                                                                                                                                                                        |
| Tick, radio                        | 18px, 1px of soft ink. The tick has corners of 4, the radio is round.                                                                                          | On: the tick is ink with an on-ink tick. The radio has a 5px ring of ink.                                                                                                                                                          |
| Segments                           | Fill 2, 2px inside, corners of 8. Each choice is 24px or 32px tall, in soft ink.                                                                               | Chosen: paper, a 1px line, ink, corners of 6.                                                                                                                                                                                      |
| Tab                                | 28px, corners of 6, in soft ink.                                                                                                                               | Open: fill 2, ink.                                                                                                                                                                                                                 |
| Menu                               | Paper, 4px inside, corners of 10. A line is 28px tall or more with corners of 6, its key at the right in 12px soft ink, in Geist.                              | Under the pointer: fill 2. Not possible: soft ink, and it says why. Deletes: words in danger.                                                                                                                                      |
| Dialog                             | 400, 520, 720 or 980px wide, corners of 16, 20px inside. A 16px title, a cross at the right, its buttons at the bottom right, the main one last.               |                                                                                                                                                                                                                                    |
| Tip                                | 24px tall, 8px of air, corners of 6, 12px white words on black. A name, and its key in grey.                                                                   |                                                                                                                                                                                                                                    |
| Notice                             | 36px tall, 14px of air, corners of 8, white words on black. One sentence, and at most one word to click, underlined, in 500.                                   |                                                                                                                                                                                                                                    |
| Tag                                | 18px tall, 5px of air, no corners. A name or a few words in Share Tech Mono, on yellow, cyan, pink or black.                                                   |                                                                                                                                                                                                                                    |
| Mark in a row                      | An 8px square with a 1px black edge, in yellow, cyan or pink.                                                                                                  |                                                                                                                                                                                                                                    |
| Face                               | 24px, or 20, 36 and 56. A person is round, with one or two black letters or a photo. An agent is a square with corners of 4 and one letter.                    |                                                                                                                                                                                                                                    |
| Pin                                | A comment: 24px, round except its bottom left corner (3px), a 1px black edge, one letter. A mark of a review: 20px, corners of 4, a white figure.              |                                                                                                                                                                                                                                    |
| Row                                | A layer, a page: 28px tall, 14px more for each level.                                                                                                          | Under the pointer: fill. Chosen: fill 2. Hidden: soft ink.                                                                                                                                                                         |

## The editor

Measures at 1440 by 900. On a phone (900px and under) the screens are 166 to 174 and 350 to 370.

| Part           | Measure                                                                                                                                                                    | What it holds                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Left column    | 292px wide, the full height of the window. Its edge can be dragged, from 264 to 480px.                                                                                     | A 48px head: the Diazo mark (the main menu), the name of the canvas, the page and its menu, the button that closes the column. Then the tabs Ask, Layers, Assets, and "…": Memory, Usage, everything that happened, Connect an agent, the linked folder, the link and the ID of the canvas. The field of Ask stays at the foot, whatever the tab. L closes the column; its head stays (047, 055, 059). |
| Right column   | 268px wide, the full height of the window.                                                                                                                                 | A 48px head that never moves: who is here (up to four faces, then a number that opens the list), the zoom, the comments and their count, Play, Share. Under it, one thing at a time: the settings of what is picked, those of the page, or Comments, Memory, Usage. With nothing to show the column closes; its head stays (028, 060 to 062, 065, 076).                                                |
| Bar            | 44px tall, 16px from the bottom. Tools of 36px, glyphs of 18px. Its middle is the middle of the room there is when both columns are open, so it stays put when one closes. | Select, Hand, Mark, then Frame, Rectangle, Circle, Vector path, Text, then Comment, Prototype mode. A person who can only comment has Select, Hand, Mark and Comment. A person who can only look has Select and Hand (027, 041, 042).                                                                                                                                                                  |
| Tool line      | 32px tall, 12px above the bar.                                                                                                                                             | White on black, while a drawing tool is on: its name, its key on yellow, one sentence that says how it works (080 to 084, 087).                                                                                                                                                                                                                                                                        |
| Agents at work | One line of 44px per agent, up to 420px wide, 16px from the left column and from the bottom. Where they would touch the bar, they sit above it.                            | Two at most, only while Ask is not in view: who, what, how long, and one button. The one that waits for you has a 1.5px black ring and its question on yellow (055, 273, 285).                                                                                                                                                                                                                         |

- **Above the bar**, from the bar up: the tool line, the chip of a review, the agents at work, the notices. All centred like the bar, 12px apart, except the agents when there is room at the left.
- **A head with no column under it** has no background. Each thing in it keeps the colour of the ground behind it, so that it reads over any page, and the empty part lets the pointer through.
- **What is picked is in the field of Ask**, with a cross that lets it go. Esc pressed in the field only gives the keyboard back to the canvas; pressed on the canvas, it lets go of what is picked.
- **The canvas never jumps.** What is on the page stays at its place on the screen when a column opens, closes or is dragged. The canvas keeps at least 320px between the columns.
- **Two layouts**, in Settings, Appearance (148). Docked, flush with the window, is the default. Floating gives the same columns 12px of air and corners of 12.

## What is picked

- One line of 1px just outside its edge, and a 7px square on each corner, its own 1px edge included. They are the same size at every zoom (028).
- The line and the edges of the squares are black on a light background and white on a dark one (046). For a frame the background is the page's colour; for an element, the first opaque background behind it, from its parent up; black when it cannot be known. A white line leaves 1px of the background between the thing and itself.
- The squares are yellow when you picked it, cyan when an agent draws it, pink when another person picked it (043, 273). When several hold it, the squares are the agent's, then yours, then the other person's.
- Your squares are what you pull. They show with Select, for somebody who can edit, on a thing that is not locked and whose text is not being edited. Everywhere else the line is alone (229). The squares of a frame that somebody else holds only say who: everybody sees them, and nobody pulls them.
- Several things picked: each has its line. The box around them all, with its four squares, comes when it can resize the group (029).
- Under the pointer: the line alone. An element also has a black tag with its name in Layers (078).
- The size is written under it, white on black, 12px.
- What shows while one moves, measures or draws is black or white by the same rule: this page wins over 085 and 086, which draw the magnets in red. On the rulers, the stretch of what is picked is yellow (034).

## Who is here

- Yellow is you, in every tab where you are signed in. Cyan is any agent. Pink is any other person. A name beside the mark, or under the pointer, says which one.
- A cursor is a 24px arrow with a thin black edge, and a tag with the name at its lower right (043). An agent's stands beside the frame it draws (273).
- In a list, the mark of who is there is at the end of the row (047).
- While you follow somebody, the canvas has a 4px border in their colour with a thin black line inside, and a tab of the same colour that hangs from the middle of the top: their name, and Stop (044, 225).
- What waits for you is black words on yellow. Where only a mark fits, it is the yellow square.

## Statuses

A status is a 12px shape first. Its name is always one hover away (068, 230).

| Status            | Category   | Shape                            |
| ----------------- | ---------- | -------------------------------- |
| Draft             | `draft`    | An empty ring, in soft ink.      |
| Changes requested | `draft`    | A full disc, in fix.             |
| Ready for review  | `review`   | A half disc, in ink.             |
| Approved          | `approved` | A full disc with a tick, in ink. |
| Implemented       | `done`     | A full square, in ink.           |

- These five keep their shape when a workspace renames or recolours them. A status that a workspace made has the shape of its category, in the colour the workspace gave it: the ring for `draft`, the half disc, the disc with a tick, the square.
- The shape is at the right end of the frame's title line, at the end of its row in Layers, and before its name in the settings.
- On a page with its own colour, the title line and the shapes are black when it is light, white when it is dark.
- A frame changed after its approval shows a clock and "Look again".
- While an agent draws a frame, a cyan tag replaces the shape on the canvas: "Diazo, 3 of 5".

## Words

- Short and plain: Save, Send, Stop, Undo, Try again.
- An error says what happened, what is safe, and what to do next.
- The vocabulary is in [GLOSSARY.md](../GLOSSARY.md).

## From Abyss to here

| Abyss                                                  | Now                                                             | Issue                        |
| ------------------------------------------------------ | --------------------------------------------------------------- | ---------------------------- |
| Glass, blur, a glow round the agent                    | Paper, a line, a soft shadow                                    | [DIA-85]                     |
| Dark by default, and blue for the action               | Light by default, and ink for the action                        | [DIA-86]                     |
| Five sizes of text, a mono face for every figure       | Two sizes for almost everything, a mono face for tags and code  | [DIA-87]                     |
| Pills                                                  | Two heights, corners of 6 and 8                                 | [DIA-88]                     |
| A blue ring and eight grips                            | A thin line and four yellow squares                             | [DIA-89]                     |
| Eight colours for people                               | Yellow for you, cyan for an agent, pink for the others          | [DIA-90]                     |
| A status is a coloured dot                             | A status is a shape                                             | [DIA-91]                     |
| Islands over the page, Layers summoned                 | One column at the left, with the name of the canvas at its head | [DIA-92], [DIA-93]           |
| Ask is a sheet over the canvas                         | Ask is a tab of the left column                                 | [DIA-94], [DIA-95], [DIA-96] |
| An inspector that comes and goes, the zoom in a corner | One column at the right, under a head that never moves          | [DIA-97], [DIA-98], [DIA-99] |
| Talk, Ask and "…" in the bar                           | Tools alone in the bar, and one line that says how a tool works | [DIA-100], [DIA-101]         |
| Keep or revert what an agent drew                      | It stays, and ⌘Z takes it back                                  | [DIA-83], lot 2              |
| The jellyfish                                          | It leaves with the last Abyss screen                            | [DIA-83], lots 2 and 5       |

## Do and don't

| Do                                                                   | Don't                                                      |
| -------------------------------------------------------------------- | ---------------------------------------------------------- |
| `bg-ink text-on-ink` for the one main button of a view.              | A second black button beside it.                           |
| A cyan square, then the agent's name in ink.                         | The agent's name written in cyan.                          |
| Black words on yellow for what waits for the person.                 | Yellow or pink to make a page livelier.                    |
| A line between two parts of a column.                                | A card inside a card.                                      |
| A button that says what it does: "Send", "Save the film".            | A button with an arrow, or a glyph alone without its name. |
| A function kept where people look for it, named in the pull request. | A function that disappears because no screen shows it.     |

[DIA-18]: https://linear.app/bryann2k/issue/DIA-18
[DIA-83]: https://linear.app/bryann2k/issue/DIA-83
[DIA-85]: https://linear.app/bryann2k/issue/DIA-85
[DIA-86]: https://linear.app/bryann2k/issue/DIA-86
[DIA-87]: https://linear.app/bryann2k/issue/DIA-87
[DIA-88]: https://linear.app/bryann2k/issue/DIA-88
[DIA-89]: https://linear.app/bryann2k/issue/DIA-89
[DIA-90]: https://linear.app/bryann2k/issue/DIA-90
[DIA-91]: https://linear.app/bryann2k/issue/DIA-91
[DIA-92]: https://linear.app/bryann2k/issue/DIA-92
[DIA-93]: https://linear.app/bryann2k/issue/DIA-93
[DIA-94]: https://linear.app/bryann2k/issue/DIA-94
[DIA-95]: https://linear.app/bryann2k/issue/DIA-95
[DIA-96]: https://linear.app/bryann2k/issue/DIA-96
[DIA-97]: https://linear.app/bryann2k/issue/DIA-97
[DIA-98]: https://linear.app/bryann2k/issue/DIA-98
[DIA-99]: https://linear.app/bryann2k/issue/DIA-99
[DIA-100]: https://linear.app/bryann2k/issue/DIA-100
[DIA-101]: https://linear.app/bryann2k/issue/DIA-101
