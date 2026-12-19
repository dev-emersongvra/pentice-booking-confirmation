# Project Goals & Execution Roadmap

Source of truth: [docs/SPEC.md](./SPEC.md) and [AGENTS.md](../AGENTS.md).
Total challenge budget: **240 minutes** (including prior analysis/planning; **20 minutes** reserved for G5 release readiness).

## Development Methodology & TDD Workflow

All engineering work follows **Goal-Driven Development**, **Spec-Driven Development (SDD)**, **Test-Driven Development (TDD)**, **Independent Code Review**, and **Evidence-Based Quality Gates**:

```text
RED → GREEN → REFACTOR → VERIFY → REVIEW
```

1. **RED**: Write deterministic failing acceptance/unit test(s) encoding a concrete spec invariant before production logic. Run `pnpm test` and observe the expected failure.
2. **GREEN**: Write the smallest strict-TypeScript implementation satisfying the test without breaking existing behavior.
3. **REFACTOR**: Simplify structure, types, and error handling while keeping tests green and preserving module boundaries.
4. **VERIFY**: Execute `pnpm typecheck`, `pnpm build`, and `pnpm test` (via `$quality-gate`). Never claim completion without actual command output and exit code `0`.
5. **REVIEW**: Perform an independent read-only audit (`$code-auditor` / QA session) against `docs/SPEC.md` checking concurrency, persistence failures, lock discipline, and confidentiality invariants.

## Pull Request & Merge Policy

Every completed goal (`G1`–`G5`) must be integrated into `main` via a Pull Request:
- **Branching**: Originate every new goal branch from the latest integrated `main`. Never commit directly to `main`, force-push, or rewrite history.
- **9 Merge Quality Gates**: (1) All goal acceptance criteria satisfied, (2) GitHub Actions CI green (`.github/workflows/ci.yml` on Node.js 22 + `pnpm`), (3) local `pnpm typecheck`, `pnpm build`, and `pnpm test` green, (4) independent read-only review completed, (5) zero unresolved `CRITICAL` or `HIGH` findings, (6) zero merge conflicts, (7) docs & goal completion evidence updated, (8) actual execution time & AI usage recorded in `docs/WORK_LOG.md`, and (9) **explicit merge approval from Emerson**.
- **Merge Strategy**: Merge Commit (`gh pr merge --merge`) only after owner approval, preserving full commit history, followed by local `main` synchronization before starting the next goal.

## File Ownership Boundaries

One writer per file per goal phase to eliminate merge conflicts and overlapping edits:

| Path / Module | G0 (Foundation) | G1–G3 (Core & Reliability) | G4–G5 (Demo & Release) |
|---|---|---|---|
| `package.json`, `pnpm-lock.yaml`, `tsconfig*.json`, `vitest.config.ts` | Antigravity | Frozen (escalate if change required) | Antigravity (add `demo` script in G4) |
| `src/config.ts`, `src/index.ts` | Antigravity | Codex (wire worker lifecycle if needed) | Read-only verification |
| `src/app.ts` | Antigravity (minimal factory) | Codex (wire core repositories, routes, worker) | Antigravity (register simulation routes) |
| `src/domain/**`, `src/storage/**`, `src/services/**`, `src/worker/**`, `src/simulator/**`, `src/routes/bookings.ts` | Not created | Codex (exclusive owner) | Read-only (fixes by Codex if QA flags) |
| `src/routes/simulation.ts`, `src/demo/**` | Not created | Not created | Antigravity (exclusive owner) |
| `tests/foundation.smoke.test.ts` | Antigravity | Read-only regression guard | Read-only regression guard |
| `tests/bookings*.test.ts`, `tests/delivery*.test.ts`, `tests/reliability*.test.ts` | Not created | Codex (exclusive owner) | Read-only verification |
| `tests/simulation*.test.ts` | Not created | Not created | Antigravity (exclusive owner) |
| `docs/GOALS.md`, `docs/WORK_LOG.md`, `README.md` | Antigravity | Append factual session/evidence updates | Antigravity + Emerson final sign-off |

---

## G0 — Project Foundation

- **Objective**: Verify local toolchain, initialize Git on a dedicated chore branch (`chore/g0-project-foundation`), scaffold Node.js 22 + TypeScript strict + Fastify (Pino) + Zod + Vitest + tsx using `pnpm` exclusively, document G0–G5 goals and TDD workflow, execute a minimal RED → GREEN smoke test, and record actual time/AI usage.
- **Priority**: P0 (Target ≤ 10 min)
- **Dependencies**: Starter specification kit (`AGENTS.md`, `docs/SPEC.md`, `docs/EXECUTION_PLAN.md`, `docs/WORK_LOG.md`, `README.md`).
- **Acceptance criteria**:
  - Git initialized with clean branch workflow (no direct commits to `main`) and `.gitignore` excluding runtime `data/`, temp files, `dist/`, and `node_modules/`.
  - `package.json` pins `"packageManager"` to `pnpm`, configures `dev`, `start`, `build`, `typecheck`, `test`, `test:watch`, and uses only the approved stack.
  - `pnpm-lock.yaml` generated; no `package-lock.json` or `yarn.lock` exists.
  - Strict TypeScript configuration (`strict: true`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`).
  - Minimal foundation runtime (`src/config.ts`, `src/app.ts`, `src/index.ts`) contains zero booking or delivery business logic and passes `tests/foundation.smoke.test.ts` via TDD.
  - All docs consistently specify `pnpm`, and `docs/WORK_LOG.md` records actual timestamps and AI model usage.
- **Responsible agent**: Antigravity (Lead Engineering Orchestrator)
- **Quality gates**:
  - `pnpm install --frozen-lockfile` exits `0`
  - `pnpm typecheck` exits `0`
  - `pnpm build` exits `0`
  - `pnpm test` exits `0`
  - `git status` confirms `pnpm-lock.yaml` present and zero `package-lock.json` / `yarn.lock`
- **Status**: COMPLETED (verified below)
- **Completion evidence**:
  - RED phase executed on `tests/foundation.smoke.test.ts` prior to `src/` implementation (failed with missing `../src/app.js` module, exit code `1`).
  - GREEN + VERIFY executed: `pnpm install --frozen-lockfile` (exit `0`), `pnpm typecheck` (exit `0`), `pnpm build` (exit `0`), `pnpm test` (1 test file, 2 tests passed, exit `0`).
  - Actual timestamps and AI activity logged in [docs/WORK_LOG.md](./WORK_LOG.md).

---

## G1 — Booking Management

- **Objective**: Implement cryptographic 5-character confirmation code generation, asynchronous single-writer atomic file storage for bookings + transactional outbox (`bookings.json`), `POST /bookings` (without exposing `confirmationCode`), idempotency/conflict semantics by `reservationId`, and case-insensitive `GET /:code`.
- **Priority**: P0
- **Dependencies**: G0 completed.
- **Acceptance criteria**:
  - `crypto.randomInt` generates 5-character lowercase alphanumeric (`a-z`, `0-9`) codes with injectable generator and bounded collision retry policy (e.g., 100 attempts; clean error on exhaustion, never infinite loop or overwrite).
  - Collision check, duplicate `reservationId` lookup, booking write, and `PENDING` outbox insertion execute atomically inside one serialized async mutation using same-directory temp file + `fs.rename`, publishing in-memory snapshot only after commit succeeds.
  - `POST /bookings` validates bounded non-empty inputs (400 on bad input), returns `202 Accepted` (`reservationId`, `deliveryStatus`, `createdAt`) after durable commit without awaiting delivery, and **never** includes `confirmationCode` in response body, headers, or error payloads.
  - Same normalized `reservationId` + `guest` returns `200` with existing public status without creating duplicate booking/outbox; same `reservationId` with different `guest` returns `409 Conflict`; storage failure returns sanitized `500`/`503`.
  - `GET /:code` normalizes 5-char ASCII alphanumeric code to lowercase (`400` if malformed, `404` if unknown, `200` with booking details including `confirmationCode` and current delivery status).
  - Covers the booking API portion of Spec §6 **T01**, plus **T02**, **T03**, and booking-store **T09**. The API reads the code from the persisted booking in tests. Retrieval using the code delivered through the guest inbox is covered in G2.
- **Responsible agent**: Codex (`$sdd-implementer`)
- **G1 contract choices**: Trim both input strings before validation and comparison. Reservation IDs are case-sensitive and limited to 128 characters. Guest identifiers are opaque, case-sensitive strings limited to 254 characters. Reject extra fields. Lookup accepts exactly five ASCII letters or digits and normalizes to lowercase.
- **Quality gates**:
  - TDD cycle (`RED → GREEN → REFACTOR → VERIFY`) evidenced for T01–T03
  - `pnpm typecheck` exits `0`
  - `pnpm build` exits `0`
  - `pnpm test` exits `0` using isolated temporary `DATA_DIR` per test
- **Status**: COMPLETED — PR [#1](https://github.com/dev-emersongvra/pentice-booking-confirmation/pull/1) integrated at `0448fd1`. Git trees matched the reviewed head `a6a2fbb` after the squash merge.
- **Completion evidence**:
  - RED recorded 13 expected G1 failures on the G0 implementation. After implementation and refactoring, VERIFY passed the frozen install, typecheck, build, and diff check. `pnpm test` passed all 15 tests (13 G1 and 2 G0).
  - The compiled entry point passed a local HTTP smoke check using a separate temporary `DATA_DIR`.
  - Established `main` at G0 baseline `b69a9e4`, opened PR [#1](https://github.com/dev-emersongvra/pentice-booking-confirmation/pull/1) (`feat/g1-booking-management` → `main`), and verified GitHub Actions CI (`Typecheck, Build & Test (Node 22 + pnpm)`) `SUCCESS` on Ubuntu + Node.js 22.
  - Independent read-only audits passed with **0 Critical / 0 High / 0 Medium** findings (both Codex auditor GPT-6.1 Sol and fresh Antigravity read-only `Independent G1 Code Auditor` session; 3 non-blocking `LOW` cross-phase notes recorded for G2–G4: `maxParamLength: 1024`, Spec §7 Pino event names in Codex-owned routes, and non-`ENOENT` startup read test). See [docs/WORK_LOG.md](./WORK_LOG.md).

---

## G2 — Reliable Delivery

- **Objective**: Implement the independently persisted guest inbox repository (`guest-inbox.json`), guest device simulator (`ONLINE`, `OFFLINE`, `DROP_NEXT_ACK`), asynchronous simulated transport, and background delivery worker with correlated ACKs, non-blocking transport execution, bounded exponential backoff retries until ACK, and non-starvation timeouts.
- **Priority**: P0
- **Dependencies**: G1 completed.
- **Acceptance criteria**:
  - `guest-inbox.json` persists independently from `bookings.json` with its own async serial mutation queue; server and consumer never share a lock or transaction across delivery.
  - Guest simulator modes: `ONLINE` persists message once by stable `messageId` then returns correlated ACK; `OFFLINE` fails without persisting; `DROP_NEXT_ACK` commits message once, drops one ACK, resets mode to `ONLINE`, and ACKs subsequent retry without duplicate user-visible inbox entry.
  - Worker claims due `PENDING` outbox entries (`IN_FLIGHT`, increments attempts durably), executes transport **outside** the repository lock, validates ACK correlation against `messageId`, and marks `ACKNOWLEDGED` only after valid ACK.
  - Transient errors/timeouts reschedule `PENDING` indefinitely with bounded backoff (e.g., 250 ms initial, 5 s max, injectable clock/timers); per-attempt timeout prevents an offline/slow guest from starving other due tasks, with safe late-completion handling and zero unhandled rejections.
  - Covers Spec §6 **T04, T05, T06, T07**.
- **Responsible agent**: Codex (`$sdd-implementer`)
- **Quality gates**:
  - Deterministic timer/clock tests passing for T04–T07 (no flaky real-wall-clock sleeps)
  - `pnpm typecheck`, `pnpm build`, and `pnpm test` exit `0`
- **Status**: COMPLETED — PR [#2](https://github.com/dev-emersongvra/pentice-booking-confirmation/pull/2) integrated at `fe05111` after Node.js 22 CI passed on the reviewed head `e2f6ac2`.
- **Completion evidence**:
  - T01 through the guest inbox and T04–T07 pass. Also verified capped backoff, failed inbox writes, failed ACK commits, deduplication under concurrent receives, late transport settlement, and shutdown with startup reclamation of an interrupted task.
  - Local frozen install, typecheck, build, 24 tests, diff check, and two compiled entry-point smoke checks passed. Independent review found zero Critical or High issues. Both low findings about lifecycle evidence were covered by a dedicated transport test and the occupied-port smoke check. See [docs/WORK_LOG.md](./WORK_LOG.md).

---

## G3 — Delivery Reliability

- **Objective**: Harden and prove crash/restart recovery, failed-write isolation, malformed-persistence startup protection, graceful shutdown, and pass an independent read-only spec audit.
- **Priority**: P0 / High-Value Reliability Gate
- **Dependencies**: G2 completed.
- **Acceptance criteria**:
  - Startup initializes missing JSON files cleanly, validates existing schemas via Zod, and fails explicitly on malformed/unreadable files without silently resetting or overwriting them.
  - On restart against existing `DATA_DIR`, persisted `IN_FLIGHT` tasks are reclaimed as `PENDING` and resumed, `ACKNOWLEDGED` tasks remain terminal, and messages already committed to `guest-inbox.json` before a pre-ACK crash receive ACK without duplicate inbox entries (**T08**).
  - Simulated filesystem write/rename failures do not publish phantom in-memory state and do not poison the async mutation queue for subsequent valid writes (**T09**).
  - Graceful shutdown stops accepting HTTP requests, halts new worker scheduling, settles/aborts in-flight attempts cleanly, and leaves interrupted deliveries recoverable.
  - Independent read-only review (`$code-auditor` / Prompt C in fresh context) finds zero unresolved `CRITICAL` or `HIGH` issues across all 6 audit vectors in `docs/EXECUTION_PLAN.md`.
- **Responsible agent**: Codex (implementation of T08–T09 & fixes) + Independent QA / Code Auditor (`$code-auditor`, read-only audit)
- **Quality gates**:
  - `pnpm typecheck`, `pnpm build`, and `pnpm test` (T01–T09) exit `0`
  - Written read-only audit report with file/line verification and `PASS` status
- **Status**: COMPLETED — PR [#3](https://github.com/dev-emersongvra/pentice-booking-confirmation/pull/3) integrated at `c34d21f` after Node.js 22 CI passed on `1bfcec0`.
- **Completion evidence**:
  - T08 verifies persisted retry deadlines, terminal acknowledgements, lost ACK before outcome persistence, and restart after an ACK write failure. Restarted consumers retain one guest-visible entry per message.
  - T09 and startup tests cover failed writes and queue recovery, corrupt state preservation, non-`ENOENT` read errors, and refusal of dangling persistence links. Frozen install, typecheck, build, 32 tests, and diff check passed.
  - Independent read-only review passed all six reliability vectors with zero findings. See [docs/WORK_LOG.md](./WORK_LOG.md).

---

## G4 — Observability and Demo

- **Objective**: Add P1 simulation/inspection HTTP endpoints, verify structured Pino logging without secret/code leaks, and deliver a deterministic `pnpm run demo` script exercising happy path, offline/reconnect, lost ACK/dedup, and `GET /:code` lookup via the guest inbox.
- **Priority**: P1 (execute only after G1–G3 core gates pass and budget permits)
- **Dependencies**: G3 completed; remaining budget verified (> 20 min release reserve).
- **Acceptance criteria**:
  - `POST /sim/guests/:guest/mode` (`ONLINE` | `OFFLINE` | `DROP_NEXT_ACK`), `GET /sim/guests/:guest/inbox`, and `GET /bookings/:reservationId/delivery` implemented and tested with URL-encoded guest identifiers.
  - Structured Pino events emitted (`booking_created`, `delivery_attempt`, `delivery_retry_scheduled`, `confirmation_acknowledged`, `duplicate_suppressed`, `storage_error`) without logging confirmation codes or guest contacts by default.
  - `pnpm run demo` executes real operations with bounded polling deadlines (no arbitrary sleeps), asserts happy path + offline recovery + `DROP_NEXT_ACK` dedup + `GET /:code` from inbox, prints factual output, and exits non-zero on failure.
  - Optional P2 (`/health`, `/metrics`, GitHub Actions CI) included **only** if comfortable budget remains above the 20-minute G5 reserve; otherwise explicitly listed under `NOT BUILT`.
- **Responsible agent**: Antigravity
- **Quality gates**:
  - `pnpm typecheck`, `pnpm build`, `pnpm test`, and `pnpm run demo` all exit `0`
- **Status**: COMPLETED — PR [#4](https://github.com/dev-emersongvra/pentice-booking-confirmation/pull/4) merged as `d69fb2f`. The tree matches `d20e93b`. Both [PR CI](https://github.com/dev-emersongvra/pentice-booking-confirmation/actions/runs/50411368764) and [post-merge CI](https://github.com/dev-emersongvra/pentice-booking-confirmation/actions/runs/50411875224) passed. The PR opened and CI completed within the reported 17:34:30–17:35:20 delivery window. [Time reconciliation](./WORK_LOG.md#reconciled-time) records the existing allowance.
- **Completion evidence**:
  - `RED` recorded 5 expected G4 failures in `tests/simulation.test.ts` while all 32 baseline tests remained green.
  - `GREEN` + `VERIFY`: implemented `POST /sim/guests/:guest/mode`, `GET /sim/guests/:guest/inbox`, `GET /bookings/:reservationId/delivery`, verified storage-checking `GET /health`, per-instance `prom-client` `GET /metrics` (7 low-cardinality metrics, no double-counted duplicate ACKs, documented restart semantics), Fastify `routerOptions.maxParamLength: 3072`, and `src/demo/run-demo.ts` (`pnpm demo`).
  - Verified all 6 structured Pino events (`booking_created`, `storage_error`, `delivery_attempt`, `delivery_retry_scheduled`, `confirmation_acknowledged`, `duplicate_suppressed`) with zero guest contact or confirmation code leaks.
  - `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm build`, `pnpm test` (38 passed across 4 files), `pnpm demo` (all 4 scenarios passed with temp `DATA_DIR` cleanup), and `git diff --check` all exited `0`.
  - Independent read-only G4 audit completed with **0 Critical / 0 High** findings; pre-PR `WORK_LOG.md` sync and disabled-worker `/health` test added and re-verified (`BookingRepository` wall-clock `createdAt` intentionally preserved per T08 ordering in `tests/delivery.test.ts:474`). See [docs/WORK_LOG.md](./WORK_LOG.md).

---

## G5 — Release Readiness

- **Objective**: Finalize honest documentation under the 5 required `README.md` headings, verify all commands from a clean state, audit tracked files for hygiene/confidentiality, reconcile `docs/WORK_LOG.md` within the 240-minute limit, and prepare final PR/handoff for Emerson's approval.
- **Priority**: P0 Release Gate (Minimum **20 minutes** reserved)
- **Dependencies**: G1–G3 mandatory (plus G4 if completed within budget).
- **Acceptance criteria**:
  - `README.md` contains exact headings `HOW TO RUN`, `ASSUMPTIONS`, `NOT BUILT`, `AI LOG`, `TIME SPENT` populated exclusively with verified commands, real trade-offs, honest exclusions, and actual recorded durations.
  - `docs/WORK_LOG.md` accounts for all prior planning and live sessions honestly within the 240-minute cap.
  - Clean run of `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm build`, `pnpm test` (and `pnpm run demo` if built) passes with recorded outputs.
  - `git status` and tracked file listing (`git ls-files`) confirm `pnpm-lock.yaml` is committed and zero `package-lock.json`, `yarn.lock`, runtime `data/*.json`, `.DS_Store`, credentials, real guest data, hiring PDF, or hiring email exist in the repo.
  - Repository remains unpublished until Emerson approves PR merge to `main` and final submission.
- **Responsible agent**: Antigravity + Emerson (final review, merge approval, and submission)
- **Quality gates**:
  - `$quality-gate` full table `PASS`
  - Tracked file hygiene check `PASS`
  - Human sign-off by Emerson
- **Status**: COMPLETED — Emerson merged [PR #5](https://github.com/dev-emersongvra/pentice-booking-confirmation/pull/5) at 17:50:44 on Dec 18, 2026 (America/El_Salvador). The verified main commit is `4620ae807b2c3e0c1b79121fd92a61d46cf031cd`. Final submission requires Emerson’s approval.
- **Completion evidence**
  - [PR CI](https://github.com/dev-emersongvra/pentice-booking-confirmation/actions/runs/50413062174) passed on `a2314b6`, and [main CI](https://github.com/dev-emersongvra/pentice-booking-confirmation/actions/runs/50413485645) passed on `4620ae8`. Both logged 38/38 passing tests and 4/4 passing demo scenarios on Node.js 22. The independent G5 documentation review passed with risks and reported zero findings.
  - Emerson personally confirmed that the frozen install, typecheck, build, 38 automated tests and four demo scenarios passed on the verified main commit.
  - The [README](../README.md) preserves the five required headings and shows how the API, worker, transport and guest inbox fit together. The [work log](./WORK_LOG.md) records tracked-file hygiene, the G5 delivery interval and the pending confirmation of additional active owner time.
