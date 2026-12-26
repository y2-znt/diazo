# Contributing to Diazo

How to work on Diazo: where changes are planned, how to propose one, how a branch reaches `main`, and what a pull request needs. Read by contributors and agents.
Status: current, updated 2026-12-25

Diazo is an independent fork of doop, licensed AGPL-3.0. It keeps doop's code and credits its authors ([NOTICE](NOTICE)). It is not affiliated with doop and does not send pull requests to it.

## No contributor licence agreement

doop asks its contributors to sign a CLA. Diazo does not. A contribution to Diazo is licensed AGPL-3.0, like the rest of the code, and you keep its copyright ([ADR 0003](docs/adr/0003-keep-agpl-and-stay-non-commercial.md)).

## Run it

```sh
bun install
bun run dev                    # http://localhost:4300, with a database built in and no .env
npx tsx scripts/seed-demo.ts   # http://localhost:4310, a demo with sample canvases and no API key
```

The demo's login is at the top of `scripts/seed-demo.ts`. Before you change code, read [AGENTS.md](AGENTS.md) (the map of the repository and its rules) and [docs/GLOSSARY.md](docs/GLOSSARY.md) (the words we use).

## Where work is planned

- The team plans in Linear (team `DIA`, project `diazo/dev`). One issue is one outcome, with a "Done when" list that anyone can check.
- [docs/ROADMAP.md](docs/ROADMAP.md) is the public summary: what is going on, what comes next, what is not decided.
- GitHub issues are off.
- Decisions that last are in [docs/adr/](docs/adr/README.md). Do not contradict one without a new ADR.

## Propose a change from outside the team

1. Look at the [roadmap](docs/ROADMAP.md). The change may be planned already, or wait for a decision.
2. Fork the repository, branch from `dev` (see [Branches](#branches) for the name), and open a **draft pull request** into `dev` before you write much code. A small first commit is enough.
3. In its description, state the problem (who meets it, and when) under `## Why`, the outcome you want (what will be different) under `## What changes`, and how to check it under `## Try it`.
4. Wait for an answer there before you build the rest. If the change fits, the maintainer opens the issue in Linear and gives you its number.

A typo or a small, clear bug fix does not need the draft step.

Never describe a security problem in a pull request. See [Security](#security).

## Issue or spec

**An issue is enough for most work**: a bug fix, a test, a refactor, a document, a screen that follows the design rules, or one step of a plan that is already written down. The Abyss design (from #58 on) and the agent runs (from #72 on) were built without a spec. When the work changes how something behaves for good, the same pull request updates the document that describes it, such as [docs/runs.md](docs/runs.md) or [docs/design/interface.md](docs/design/interface.md).

**Write a spec first**, in `.workflow/changes/<id>/`, in one of these cases:

- The feature is new, and no issue or document says how it must behave. Review Ink (#45) and the review loop (#50) had one.
- It brings in a language, a service or a dependency that the project will rely on.
- The issue asks for one.

A spec is one folder: `proposal.md`, `spec.md` with numbered acceptance criteria (`AC-n`), `tasks.md`, `evidence.md` and `state.json`. The maintainer approves the spec before the code is written. Once the change is merged and its criteria are checked, the folder moves to `.workflow/archive/` with an `archive-note.md` that names the pull requests.

## Branches

- Branch from `dev`.
- Name the branch `type/dia-N-short-topic`, or `type/short-topic` when there is no issue. Examples: `feat/dia-90-agent-colours`, `docs/paper-reading`.
  - `type` is one of `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `ci`, `chore`.
  - The topic is two to five words, in lowercase English, joined by hyphens. Digits are fine.
  - No name of a person, an agent or a tool. No script checks this one.
- A pre-push hook refuses a new branch with a wrong name and gives the command that renames it. A branch that is already on the remote keeps its name: GitHub can close a pull request when its branch is renamed.
- To undo a merged pull request, revert it on a branch named `fix/…`. The branch that GitHub's Revert button makes, `revert-…`, breaks the rule.
- Open the pull request into `dev`. `dev` is merged into `staging`, which runs on a private test instance; `staging` is merged into `main`, which is what the installers and the `:main` image ship ([ADR 0006](docs/adr/0006-merge-through-dev-staging-and-main.md)).
- Nobody pushes to `dev`, `staging` or `main` directly.
- Do not move or rename source files while long branches are open on them.

## Commits

Commits and pull request titles follow [Conventional Commits](https://www.conventionalcommits.org/), with a lowercase subject. Commitlint checks each commit in a git hook, and CI checks the pull request title. A pull request into `dev` is merged as one commit that takes its title.

```
feat(canvas): add frame snap guides
fix(server): close stale websocket rooms
docs(adr): record the font decision
```

Common types: `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `ci`, `chore`. One idea per commit. No commit, pull request or document names an AI tool or model as an author.

## Checks

Run these before you ask for review:

```sh
bun run typecheck                      # tsgo, exits 0
bun run lint                           # oxlint then ESLint; a warning fails like an error
bun run format:check                   # Prettier
bun run doc-lint                       # docs layout and relative links
bunx vitest run tests/<file>.test.ts   # the tests you touched
```

CI runs the same checks, a build and the whole test suite in four shards, on every pull request and on `dev`, `staging` and `main`. It takes about five minutes. `bun run test` runs the whole suite on your machine; it is slow there.

A pre-commit hook (husky and lint-staged) runs oxlint, ESLint and Prettier on staged files. A pre-push hook reads the names of new [branches](#branches). The hooks install with `bun install`. Code style details: [docs/CODESTYLE.md](docs/CODESTYLE.md). UI rules: [docs/DESIGN.md](docs/DESIGN.md).

## Pull requests

- **One pull request per issue.** Check that the issue shows the pull request. Name several issues only when they cannot ship apart: `Fixes DIA-4, DIA-5, DIA-6`.
- From outside the team, leave the number out until the maintainer gives you one.
- Keep it a **draft** until the checks are green, the pictures are there and, for a change built by our agents, the independent check has passed. Then mark it ready. The maintainer reads it and merges it.
- Keep to the issue. Every changed file should be explained by it.
- A user-visible change adds a line to `[Unreleased]` in [CHANGELOG.md](CHANGELOG.md); a new feature also goes in [docs/FEATURES.md](docs/FEATURES.md).
- Never commit a secret, a `.env` file or a key. Never rename an internal `doop` identifier (see [AGENTS.md](AGENTS.md)).

Write the description yourself, in plain words. [The template](.github/pull_request_template.md) has its parts, in this order:

1. `## Why`: the problem, in two sentences.
2. `## What changes`: five points at most.
3. `## Pictures`: before and after, light and dark. When no screen changes, one line that starts with `None:` and says why.
4. `## Try it`: three steps at most, and what one should see.
5. `## Risk`: what can break, and how to go back.
6. A folded `<details>` block for the criteria, the checker's verdict and the test runs. When the change has a spec, say which acceptance criteria the pull request covers and link the evidence.
7. `Fixes DIA-n`, with the number of the issue, when there is one.

A GitHub check, `rules`, reads the name of the branch on every pull request after #132. When the pull request goes into `dev` and is not a draft, it also reads the description: it is red when one of the five `##` parts is missing, empty or out of order, or when `Pictures` has neither an image nor a `None:` line that says why. It reads the page that your Markdown makes, so an image counts when the page shows it: leave a blank line before and after a heading, an HTML tag or a `---`. It runs again when you edit the description. The hook and the check share one script, `scripts/pull-request-rules.mjs`; the hook runs it on Node, the check on Bun. A release pull request, or one from `dev` to `staging` or from `staging` to `main`, needs neither.

## Security

Report vulnerabilities privately. See [SECURITY.md](SECURITY.md).

## Conduct

Be kind and direct. See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
