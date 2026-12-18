# Booking Confirmation Delivery

Modular TypeScript/Fastify monolith implementing durable booking persistence, out-of-band asynchronous confirmation delivery with correlated acknowledgements, bounded-backoff retries, idempotent guest-inbox deduplication, structured observability, Prometheus metrics, and a reproducible automated demonstration.

## HOW TO RUN

### Prerequisites

- **Node.js 22+** (CI verified on Node.js `22.x`; locally verified on Node.js `v24.13.1` / `v24.24.0` with `@types/node` pinned to `^22`)
- **pnpm 10+** (`packageManager` pinned to `pnpm@10.34.9` with committed `pnpm-lock.yaml`; use `pnpm` exclusively — do not generate `package-lock.json` or `yarn.lock`)

### Install, Verify, and Run

```bash
# Install exact locked dependencies
pnpm install --frozen-lockfile

# Run strict TypeScript typecheck, production build, and test suite
pnpm typecheck
pnpm build
pnpm test

# Run the self-contained reproducible demonstration (isolated temp DATA_DIR + ephemeral port)
pnpm demo

# Start the local server (defaults: HOST=127.0.0.1, PORT=3000, DATA_DIR=./data, LOG_LEVEL=info)
pnpm dev
# or run the compiled build:
pnpm start
```

### API Examples (against a local server on `http://127.0.0.1:3000`)

> **Local demonstration interface notice:** `POST /sim/guests/:guest/mode`, `GET /sim/guests/:guest/inbox`, `GET /bookings/:reservationId/delivery`, `GET /health`, and `GET /metrics` are local simulation, inspection, and diagnostic interfaces for single-machine demonstration and testing — they are **not** authenticated production APIs. Use synthetic guest identifiers only.

1. **Create a booking** (`202 Accepted` on creation, `200 OK` on idempotent repeat, `409 Conflict` if `reservationId` exists for a different guest; confirmation code is never exposed in `POST /bookings`):
   ```bash
   curl -i -X POST http://127.0.0.1:3000/bookings \
     -H 'content-type: application/json' \
     -d '{"reservationId":"R-1001","guest":"ana@example.test"}'
   ```

2. **Change simulated guest device mode** (`ONLINE` | `OFFLINE` | `DROP_NEXT_ACK`; URL-encode `:guest`):
   ```bash
   curl -s -X POST http://127.0.0.1:3000/sim/guests/ana%40example.test/mode \
     -H 'content-type: application/json' \
     -d '{"mode":"OFFLINE"}'
   ```

3. **Inspect outbox delivery status** (`status`, `attempts`, `lastError`, `nextAttemptAt`, `acknowledgedAt`; withholds `confirmationCode`):
   ```bash
   curl -s http://127.0.0.1:3000/bookings/R-1001/delivery
   ```

4. **Read the guest's persisted inbox and look up the booking by confirmation code** (`GET /:code` is case-insensitive over 5 ASCII alphanumeric characters):
   ```bash
   # Switch guest back ONLINE if previously set OFFLINE
   curl -s -X POST http://127.0.0.1:3000/sim/guests/ana%40example.test/mode \
     -H 'content-type: application/json' \
     -d '{"mode":"ONLINE"}'

   # Retrieve delivered confirmation message(s) from the guest simulator inbox
   curl -s http://127.0.0.1:3000/sim/guests/ana%40example.test/inbox

   # Look up booking details using the 5-character confirmationCode from the inbox
   curl -s http://127.0.0.1:3000/A1B2C
   ```

5. **Check verified health and Prometheus metrics**:
   ```bash
   curl -s http://127.0.0.1:3000/health
   curl -s http://127.0.0.1:3000/metrics
   ```

## ASSUMPTIONS

- **Single-instance, single-writer local persistence:** Bookings and outbox tasks persist together in `${DATA_DIR}/bookings.json`; the simulated guest consumer persists its inbox independently in `${DATA_DIR}/guest-inbox.json`. Each store serializes writes through its own in-process async mutation queue (`MutationQueue`) using same-directory temp files (`0600`) and `fs.rename`, publishing in-memory state only after rename succeeds. The server and guest consumer share no lock or transaction across delivery. This provides process-restart consistency on a local filesystem, not `fsync` power-loss durability or multi-process coordination.
- **Startup validation without silent reset:** Missing JSON files initialize cleanly in memory before first write, whereas malformed JSON, schema violations, bookings/outbox invariant mismatches, non-`ENOENT` read errors, or dangling symlinks fail startup explicitly without overwriting existing files.
- **Delivery semantics:** Confirmation delivery provides **at-least-once transport attempts** with **effectively-once user-visible inbox insertion** keyed by stable `messageId` (`messageId === confirmationCode`), assuming single-instance execution, recoverable local storage, and eventual guest reachability. No unconditional eventual delivery or exactly-once transport is claimed.
- **Identifier normalization and bounds:** `reservationId` (1–128 chars) and `guest` (1–254 chars) are trimmed before validation and treated as case-sensitive opaque strings (not restricted to email syntax). Extra JSON properties are rejected (`400`). `GET /:code` accepts exactly 5 ASCII alphanumeric characters and normalizes to lowercase. Fastify `routerOptions.maxParamLength` is set to `3072` so percent-encoded maximum-length guest and reservation identifiers work across simulation and inspection routes.
- **Simulator mode lifecycle:** Guest simulator fault modes (`OFFLINE`, `DROP_NEXT_ACK`) are in-memory test controls that default/reset to `ONLINE` on application restart; `guest-inbox.json` is durable across restarts.
- **Confidentiality in responses and logs:** `POST /bookings` and `GET /bookings/:reservationId/delivery` never expose `confirmationCode`. Fastify automatic URL request logging is disabled (`LogController({ disableRequestLogging: true })`) and structured Pino events (`booking_created`, `storage_error`, `delivery_attempt`, `delivery_retry_scheduled`, `confirmation_acknowledged`, `duplicate_suppressed`) omit guest contacts and confirmation codes.
- **Process-local metrics and restart behavior:** Cumulative Prometheus counters (`bookings_created_total`, `delivery_attempts_total`, `delivery_retries_total`, `confirmations_acknowledged_total`, `duplicate_confirmations_prevented_total`) and the `delivery_duration_seconds` histogram (elapsed seconds from booking creation to durable acknowledgement) are stored in an in-memory per-application `prom-client` registry with zero high-cardinality labels. Cumulative counters and histogram buckets reset to `0` on process restart. Duplicate transport deliveries increment `duplicate_confirmations_prevented_total` and never increment `confirmations_acknowledged_total`. By contrast, `pending_deliveries` is evaluated dynamically from committed outbox state (`status !== 'ACKNOWLEDGED'`) and immediately reflects persisted unacknowledged work after restart.

## NOT BUILT

- **External databases, message brokers, and real push/email/SMS providers:** Excluded by challenge constraints; implemented with local async JSON persistence and an in-process simulated transport.
- **Authentication, authorization, rate limiting, and TLS/deployment infrastructure:** Excluded for local challenge scope; simulation, inspection, health, and metrics routes are unauthenticated local demo/diagnostic endpoints bound to `127.0.0.1` by default.
- **Multi-instance horizontal scaling, distributed locks, and `fsync` power-loss durability:** Out of scope for single-process local file storage.
- **Frontend UI / external monitoring stack (Prometheus server / Grafana / Docker):** Intentionally omitted in favor of `pnpm demo`, `GET /health`, `GET /metrics`, and automated Vitest suites.

## AI LOG

- **ChatGPT (prior planning):** Requirement extraction from hiring brief/email, review of initial design proposal, and consolidation of `docs/SPEC.md` and starter instructions.
- **Gemini (prior planning):** Initial architectural proposal, stack selection, HTTP contracts, and acceptance test matrix.
- **Antigravity — Gemini Helium (High & Medium):** Enforced `pnpm`-only rules across starter docs and recorded confirmed pre-repo planning estimate.
- **Antigravity — Gemini Carbon (Medium):** Executed G0 scaffolding (`pnpm`, strict TypeScript, Fastify, Zod, Vitest, `tsx`), configured GitHub Actions Node.js 22 CI and PR merge gates, coordinated G1 independent read-only audit, and implemented G4 (`src/observability/metrics.ts`, `src/routes/simulation.ts`, `src/demo/run-demo.ts`, `tests/simulation.test.ts`, documentation updates, and independent G4 audit).
- **Codex — GPT-6 & Codex Auditor — GPT-6.1 Sol (Medium):** Implemented and audited G1 (booking management, cryptographic 5-char codes, atomic JSON outbox store), G2 (independent guest inbox, simulator modes, simulated transport, bounded-backoff worker), and G3 (dangling-link/corrupt-file startup hardening, crash/restart recovery T08–T09).

## TIME SPENT

Recorded in `docs/WORK_LOG.md` against the **240-minute** total challenge cap (window: Dec 18, 2026 13:03 to Dec 20, 2026 13:03 `America/El_Salvador`):

- **Prior planning & specification (reconstructed estimate):** ~20 min 00 sec
- **G0 — Project Foundation & pnpm standardization:** ~4 min 52 sec
- **G1 — Booking Management, repo sync, CI & PR #1 readiness/audit:** ~17 min 10 sec
- **G2 — Reliable Delivery, PR #2 CI & merge integration:** ~15 min 23 sec
- **G3 — Delivery Reliability, PR #3 CI & merge integration:** ~9 min 05 sec
- **G4 — Observability, Simulation API, Metrics, Health, Reproducible Demo & Audit:** ~15 min 39 sec (overlapping 3m 15s read-only subagent audit counted once)

Total elapsed through G4 local verification and audit: **~82 min 08 sec** out of **240 minutes** (**~157 min 52 sec** remaining, preserving the full **20-minute** G5 final release reserve). See `docs/WORK_LOG.md` for complete per-session timestamps and overlap accounting.
