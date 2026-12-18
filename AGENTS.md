# Agent instructions — Booking Confirmation Delivery

Read docs/SPEC.md before editing anything. It is the implementation source of truth; the hiring brief/email supersede it. Work in English. Do not publish without Emerson's final approval. No external messaging, database or real guest data.

## Work split and gates
- Emerson owns all technical decisions, code review, acceptance and submission.
- Antigravity coordinates, initializes the project, owns auxiliary routes, docs and demo. Reuse existing skills rather than creating a new platform.
- Codex owns code generation, storage, core routes, worker and guest simulator, with automated tests.
- QA checks the spec independently; review in a fresh read-only session, report severity/file/line/reproduction/fix. No overlapping edits. One owner per file; hand off cleanly via commits or explicit ownership.
- Start with minimal setup; implement P0 first following `docs/GOALS.md` (G0 → G5) and strict TDD (`RED → GREEN → REFACTOR → VERIFY → REVIEW`). Run tests after each phase. Never weaken tests to obtain green results. No invented status, test count, timestamp or duration. Report failures explicitly.
- Keep time/AI activity entries as work happens (docs/WORK_LOG.md). Include all prior planning and AI-assisted execution. Stop optional work before exhausting the budget; reserve delivery time. No autonomous overnight/background work outside the logged sessions.
- Use strict TypeScript; properties typed, errors handled, small readable modules. Avoid framework-heavy abstractions. All file I/O async. No shared lock during simulated network calls. Do not silently reset invalid persistence files.
- Preserve POST confidentiality of confirmation code, atomic uniqueness, inbox dedup, retry until ACK, and restart behavior. Implement the service and consumer as separately persisted logical components.
- Use pnpm exclusively as the package manager. Commit `pnpm-lock.yaml`; do not generate `package-lock.json` or `yarn.lock`.
- Quality evidence: actual commands for pnpm install --frozen-lockfile, pnpm run typecheck, pnpm run build, pnpm test, pnpm run demo (if implemented). No real data or credential, original PDF or hiring email in public repo.
- Pull Request & Merge Policy: integrate every completed goal (`G1`–`G5`) into `main` via a Pull Request from a branch originating from the latest integrated `main`. Never commit directly to `main`, never force-push or rewrite history, and never merge automatically. Merge using **Merge Commit** (`--merge`) only after: (1) acceptance criteria met, (2) GitHub Actions CI green, (3) local typecheck/build/tests green, (4) independent read-only review complete with zero unresolved Critical/High findings, (5) no merge conflicts, (6) docs/goal evidence & actual time/AI usage updated, and (7) explicit approval from Emerson.
- Final README MUST include exact headings HOW TO RUN, ASSUMPTIONS, NOT BUILT, AI LOG, TIME SPENT. Fill with observed facts. Submit public GitHub URL or ZIP only after human approval.
