# Diazo roadmap

What is being built, what comes after, and what is not decided. Read by anyone who wants to follow the project or help.
Status: current, updated 2026-12-24

The team plans its work in Linear (team `DIA`, project `diazo/dev`). **The state of an issue lives there.** This page is the short version: if the two disagree, Linear is right. The issue links open for team members only. To propose something from outside, read [CONTRIBUTING.md](../CONTRIBUTING.md).

The states: **now**, someone is on it; **next**, it comes after that; **later**, we want it but it is not started; **done**, it is merged into `dev`.

## The new interface

Every screen of Diazo is rebuilt, lot by lot ([DIA-83]). In the editor, Ask, the layers and the assets stand at the left, the settings and the comments at the right, and the bar holds only the tools. The rules, the colours and the measures are in [design/interface.md](design/interface.md).

| Issue     | Outcome                                                             | State |
| --------- | ------------------------------------------------------------------- | ----- |
| [DIA-84]  | The rules of the new interface are in the repository.               | now   |
| [DIA-85]  | No glass, no blur, no glow: opaque paper, a line, a soft shadow.    | next  |
| [DIA-86]  | The app has its new colours, light first.                           | next  |
| [DIA-87]  | Two new faces, and four sizes of text.                              | next  |
| [DIA-88]  | Buttons, fields, menus and dialogs have their new shapes.           | next  |
| [DIA-89]  | What is picked has a thin line and four squares.                    | next  |
| [DIA-90]  | You are yellow, an agent is cyan, another person is pink.           | next  |
| [DIA-91]  | A frame's status is a shape, not a colour to learn.                 | next  |
| [DIA-92]  | The name of the canvas and its layers share one column at the left. | next  |
| [DIA-93]  | The pages and the layers are in one tab, the assets in another.     | next  |
| [DIA-94]  | Ask is in that column and never covers the canvas.                  | next  |
| [DIA-95]  | The field of Ask stands under every tab of that column.             | next  |
| [DIA-96]  | Everything in Ask fits its narrow column.                           | next  |
| [DIA-97]  | Who is here, the zoom, the comments, Play and Share never move.     | next  |
| [DIA-98]  | The settings are in one column at the right.                        | next  |
| [DIA-99]  | The comments, Memory and Usage open in the right column.            | next  |
| [DIA-100] | The bar at the bottom holds the tools and nothing else.             | next  |
| [DIA-101] | A line above the bar says how a tool works.                         | next  |

The first eight are the look, the others the shell of the editor. Each half is tried on `staging` before the next one starts.

The lots after this one: Ask, the settings of what is picked, reviews and comments, sign-in and Home, the settings and the libraries, windows and menus, prototype and film, the phone, then from an approved frame to a pull request.

## Ask v2

One place to ask an agent for work, follow it and review it ([DIA-2]). A run is one piece of agent work, from the request to the result.

| Issue    | Outcome                                                                                                | State |
| -------- | ------------------------------------------------------------------------------------------------------ | ----- |
| [DIA-3]  | A clear change asked in the chat is drawn at once, then you keep it or revert it.                      | done  |
| [DIA-4]  | One menu picks the model and its effort.                                                               | done  |
| [DIA-5]  | Runs, a view of Ask, lists the work of every agent and opens each run.                                 | done  |
| [DIA-6]  | Cards above the bar show the two runs that matter most.                                                | done  |
| [DIA-9]  | The name of a frame says what the agent is doing with it.                                              | done  |
| [DIA-11] | The agent runs outside the web server, so a restart no longer cuts its work.                           | done  |
| [DIA-30] | The test instance runs the agent beside the web server.                                                | done  |
| [DIA-23] | The mockups of the other Ask screens are settled: the runs, their detail, the cards.                   | now   |
| [DIA-7]  | One field replaces the two agent fields and carries what is selected.                                  | done  |
| [DIA-8]  | You follow, answer and review a run in its thread.                                                     | done  |
| [DIA-10] | We know how often each model picks the right answer to an ask: words, a drawing, a plan or a question. | later |
| [DIA-12] | An outside agent can ask the person a question.                                                        | later |
| [DIA-13] | A canvas job takes far fewer model turns, with a render at least as good.                              | later |
| [DIA-14] | Runs are the only record of agent work.                                                                | later |

## The new design

Every screen follows the same rules, in dark and in light ([DIA-15]). The design is called Abyss and its rules are in [design/abyss.md](design/abyss.md). The new interface above replaces it, one lot at a time. Home, sign-in, the editor, Ask, the dialogs and the secondary pages are done.

| Issue    | Outcome                                                          | State |
| -------- | ---------------------------------------------------------------- | ----- |
| [DIA-25] | The app looks like its mockups: fills, icons, glass.             | done  |
| [DIA-29] | Review notes sit beside the frame and no longer hide the design. | done  |
| [DIA-31] | The Inspector and the Layers panel follow their mockup.          | done  |
| [DIA-16] | The last panels are checked against the design rules.            | done  |
| [DIA-32] | The shared pieces and the last dialogs follow the design.        | done  |
| [DIA-33] | Review marks show in review mode only.                           | done  |
| [DIA-17] | The README shows what Diazo looks like.                          | next  |
| [DIA-34] | The small gaps left after the redesign are fixed.                | next  |
| [DIA-18] | Each colour role has one name in the code.                       | later |

## The release

`main` is what people install. [DIA-19] brings Ask v2 and the new design to it, with the server, the installers and the desktop app together. It comes next, once the maintainer has used both on the test instance and says go.

## Other work

| Issue    | Outcome                                                                     | State |
| -------- | --------------------------------------------------------------------------- | ----- |
| [DIA-21] | The local database is protected while in use, and a backup can be restored. | next  |
| [DIA-22] | A test fails because the code is wrong, not because the machine is busy.    | next  |
| [DIA-24] | An agent can check motion effects before it saves them.                     | later |

New to the team? Start with [DIA-1], then take an issue that has no assignee.

## Not decided

- **Rust.** Writing the web server in Rust is a brainstorm ([DIA-26], [DIA-27], [DIA-28]). The current server is measured first, and a first Rust crate may join the repository to try it. No decision is taken yet. Until then, server-side changes are paused: DIA-10, DIA-12, DIA-13 and DIA-14 wait.
- **Motion Studio and Orca.** Part of both is merged. What is left is described in the proposals ([Motion Studio](../.workflow/changes/motion-studio/proposal.md), [Orca](../.workflow/changes/orca-integration/proposal.md)), and the last lots of the new interface take it up.
- **What came with doop.** The iOS app stays: it shows the web pages and adds the lock screen. Nobody has decided what happens to the browser and editor plugins, and the Team plan ([PRD](PRD.md), Q1 and Q2). Leave them alone for now.

## Not doing

- A public address for the owner's instance ([ADR 0004](adr/0004-expose-the-instance-over-tailscale-only.md)).
- Running the HyperFrames code inside Motion Studio ([ADR 0010](adr/0010-adopt-the-hyperframes-contract-with-a-waapi-runtime.md)).
- Merging doop's pull request #299, a second component system ([upstream resync](runbooks/upstream-resync.md)).

[DIA-1]: https://linear.app/bryann2k/issue/DIA-1
[DIA-2]: https://linear.app/bryann2k/issue/DIA-2
[DIA-3]: https://linear.app/bryann2k/issue/DIA-3
[DIA-4]: https://linear.app/bryann2k/issue/DIA-4
[DIA-5]: https://linear.app/bryann2k/issue/DIA-5
[DIA-6]: https://linear.app/bryann2k/issue/DIA-6
[DIA-7]: https://linear.app/bryann2k/issue/DIA-7
[DIA-8]: https://linear.app/bryann2k/issue/DIA-8
[DIA-9]: https://linear.app/bryann2k/issue/DIA-9
[DIA-10]: https://linear.app/bryann2k/issue/DIA-10
[DIA-11]: https://linear.app/bryann2k/issue/DIA-11
[DIA-12]: https://linear.app/bryann2k/issue/DIA-12
[DIA-13]: https://linear.app/bryann2k/issue/DIA-13
[DIA-14]: https://linear.app/bryann2k/issue/DIA-14
[DIA-15]: https://linear.app/bryann2k/issue/DIA-15
[DIA-16]: https://linear.app/bryann2k/issue/DIA-16
[DIA-17]: https://linear.app/bryann2k/issue/DIA-17
[DIA-18]: https://linear.app/bryann2k/issue/DIA-18
[DIA-19]: https://linear.app/bryann2k/issue/DIA-19
[DIA-21]: https://linear.app/bryann2k/issue/DIA-21
[DIA-22]: https://linear.app/bryann2k/issue/DIA-22
[DIA-23]: https://linear.app/bryann2k/issue/DIA-23
[DIA-24]: https://linear.app/bryann2k/issue/DIA-24
[DIA-25]: https://linear.app/bryann2k/issue/DIA-25
[DIA-26]: https://linear.app/bryann2k/issue/DIA-26
[DIA-27]: https://linear.app/bryann2k/issue/DIA-27
[DIA-28]: https://linear.app/bryann2k/issue/DIA-28
[DIA-29]: https://linear.app/bryann2k/issue/DIA-29
[DIA-30]: https://linear.app/bryann2k/issue/DIA-30
[DIA-31]: https://linear.app/bryann2k/issue/DIA-31
[DIA-32]: https://linear.app/bryann2k/issue/DIA-32
[DIA-33]: https://linear.app/bryann2k/issue/DIA-33
[DIA-34]: https://linear.app/bryann2k/issue/DIA-34
[DIA-83]: https://linear.app/bryann2k/issue/DIA-83
[DIA-84]: https://linear.app/bryann2k/issue/DIA-84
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
