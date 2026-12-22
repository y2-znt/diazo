# Manual archive: install-cross-platform

Archived on 2026-12-22. The change was built and merged, but never closed: its `state.json` still says `applied`, with no approval recorded apart from the merge.

- Spec: [spec.md](spec.md). Plan: [tasks.md](tasks.md). The last box, the checks, is empty, but `evidence.md` records them as passed.
- Built on `feat/install-cross-platform`, merged into `dev` on 2026-11-17 by #34 (`e40f015a`).
- Real runs on Linux and Windows, missing from `evidence.md`, came with #38 (`9743b35c`): `.github/workflows/install-smoke.yml` runs the installers on GitHub's machines. It last passed on `staging` on 2026-12-20.
- Never run for real: the `.rpm` install and a Fedora machine with SELinux enforcing. Only unit tests cover them, as the workflow file says.
- Evidence at the time: [evidence.md](evidence.md). It was not re-run for this archive.
