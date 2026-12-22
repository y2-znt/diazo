# 0016. Plan work in Linear, and write a spec only when one is needed

One architecture decision for Diazo. Read by anyone, human or agent, about to start a change or to change how work is planned.

## Status

Accepted, 2026-12-22. Replaces the process part of [ADR 0013](0013-plan-work-with-stip.md).

## Context

ADR 0013 asks for a Stip change, with a spec, an approval and evidence, for every change. The project no longer works that way:

- The last three pull requests merged into `dev` with a new change folder are #45, #50 and #52, on 2026-12-20. None from #58 to #91 has one, although several are large and five add a migration.
- What the new design and the agent runs must do was written in documents that stay: `docs/design/abyss.md` and `docs/runs.md`.
- Of the 18 folders in `.workflow/changes/`, nine were finished and nobody had closed them.

The work is now listed in Linear, and more than one person takes part. GitHub issues are off. A newcomer needs one rule that matches what they see.

## Decision

- Work is planned in Linear (team `DIA`, project `diazo/dev`). The state of an issue lives there. `docs/ROADMAP.md` is the public summary.
- One issue is one outcome and one pull request, whose description says `Fixes DIA-n`.
- An issue is enough for a fix, a test, a refactor, a document, a screen that follows the design rules, or one step of a plan already written down. The same pull request updates the document that describes the behaviour it changes.
- A spec in `.workflow/changes/<id>/` comes first in three cases: the feature is new and nothing says how it must behave; it brings in a language, a service or a dependency the project will rely on; or the issue asks for one.
- A change with a spec keeps the folder, the Stip steps and the archive of ADR 0013. Accepted behaviour stays in `.workflow/specs/`.
- Someone outside the team proposes a change with a draft pull request that states the problem and the outcome.

## Alternatives rejected

- Keep a spec for every change. Rejected: the project stopped doing it, and a rule that nobody follows misleads a newcomer.
- Issues only, with no specs. Rejected: some work needs an agreed contract before the code. DIA-13 has 30 criteria and a quality gate, and DIA-27 and DIA-28 bring in a language.
- GitHub issues. Rejected: the issues are already in Linear, and a second list would have to be kept in step by hand.

## Consequences

- Good: a small change starts from an issue, with no folder to open and close.
- Good: `.workflow/changes/` holds only the work that needs a contract.
- Bad: Linear is not public. Someone outside sees only the roadmap, which is kept in step by hand.
- Bad: without a spec there is no numbered evidence. The pull request and its CI run are the record.
- Bad: "nothing says how it must behave" is a judgement. When in doubt, the maintainer decides in the issue or the draft pull request.
- Once this is accepted, ADR 0013 is marked "Superseded by 0016", in its status line and in the index.

## Links

[ADR 0013](0013-plan-work-with-stip.md), [ADR 0006](0006-merge-through-dev-staging-and-main.md), [CONTRIBUTING.md](../../CONTRIBUTING.md), [ROADMAP.md](../ROADMAP.md).
