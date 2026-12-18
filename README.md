# Booking Confirmation Delivery

The API saves a booking and a delivery task together, then returns without exposing the confirmation code. A worker retries delivery until the simulated guest acknowledges it. If an acknowledgement (ACK) is lost, the guest sees just one inbox entry.

## HOW TO RUN

Use Node.js 22 (CI) or 24.24.0 (local G5 verification) and pnpm 10.34.9. Run these commands from the repository root.

```bash
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run build
pnpm test
pnpm run demo
```

The demo starts its own loopback server on an ephemeral port, uses a temporary data directory and cleans up afterward. It checks normal delivery, offline recovery, a lost ACK and observability. Each delivery includes a lookup using the code from the guest inbox.

### Try the API

Run `pnpm start` after building, or `pnpm dev` for watch mode. Run one server at a time. Defaults are `HOST=127.0.0.1`, `PORT=3000`, `DATA_DIR=./data` and `LOG_LEVEL=info`. Use synthetic data only. Anyone who can reach this demo can inspect bookings and inboxes.

In a second terminal, set the guest offline **before** creating a fresh booking. Use a new reservation ID if you repeat the example. A repeat with the same guest returns 200 and leaves the existing delivery intact. A different guest for that ID returns 409.

```bash
base=http://127.0.0.1:3000
guest="$base/sim/guests/ana%40example.test"
curl -sS "$guest/mode" -H 'content-type: application/json' -d '{"mode":"OFFLINE"}'
curl -i "$base/bookings" -H 'content-type: application/json' \
  -d '{"reservationId":"R-1001","guest":"ana@example.test"}'
curl -sS "$base/bookings/R-1001/delivery"
```

Expect 202 on creation. Repeat the delivery check until you see `lastError` set to `offline`. Reconnect, then repeat the check until `status` is `ACKNOWLEDGED`.

```bash
curl -sS "$guest/mode" -H 'content-type: application/json' -d '{"mode":"ONLINE"}'
curl -sS "$base/bookings/R-1001/delivery"
```

Read the inbox and use the code for this reservation. Lookup accepts either case and returns 400 for a malformed code or 404 for an unknown five-character code.

```bash
curl -sS "$guest/inbox"
# Paste the confirmationCode for R-1001 when prompted.
printf 'Confirmation code: '
read -r code
curl -sS "$base/$code"
curl -sS "$base/health"
curl -sS "$base/metrics"
```

## ASSUMPTIONS

- **Single-instance, single-writer local persistence:** Bookings and outbox tasks persist together in `${DATA_DIR}/bookings.json`; the simulated guest consumer persists its inbox independently in `${DATA_DIR}/guest-inbox.json`. Each store serializes writes through its own in-process async mutation queue (`MutationQueue`) using same-directory temp files (`0600`) and `fs.rename`, publishing in-memory state only after rename succeeds. The server and guest consumer share no lock or transaction across delivery. This provides process-restart consistency on a local filesystem, not `fsync` power-loss durability or multi-process coordination.
- **Startup validation without silent reset:** Missing JSON files initialize cleanly in memory before first write, whereas malformed JSON, schema violations, bookings/outbox invariant mismatches, non-`ENOENT` read errors, or dangling symlinks fail startup explicitly without overwriting existing files.
- **Delivery semantics:** Confirmation delivery provides **at-least-once transport attempts** with **effectively-once user-visible inbox insertion** keyed by stable `messageId` (`messageId === confirmationCode`), assuming single-instance execution, recoverable local storage, and eventual guest reachability. No unconditional eventual delivery or exactly-once transport is claimed.
- **Identifier normalization and bounds:** `reservationId` (1–128 chars) and `guest` (1–254 chars) are trimmed before validation and treated as case-sensitive opaque strings (not restricted to email syntax). Extra JSON properties are rejected (`400`). `GET /:code` accepts exactly 5 ASCII alphanumeric characters and normalizes to lowercase. Fastify `routerOptions.maxParamLength` is set to `3072` so percent-encoded maximum-length guest and reservation identifiers work across simulation and inspection routes.
- Each attempt has a one-second timeout. Retries use exponential backoff with jitter and a five-second delay cap. There is no attempt limit. Restart reclaims interrupted work.
- **Simulator mode lifecycle:** Guest simulator fault modes (`OFFLINE`, `DROP_NEXT_ACK`) are in-memory test controls that default/reset to `ONLINE` on application restart; `guest-inbox.json` is durable across restarts.
- **Confidentiality in responses and logs:** `POST /bookings` and `GET /bookings/:reservationId/delivery` never expose `confirmationCode`. Fastify automatic URL request logging is disabled (`LogController({ disableRequestLogging: true })`) and structured Pino events (`booking_created`, `storage_error`, `delivery_attempt`, `delivery_retry_scheduled`, `confirmation_acknowledged`, `duplicate_suppressed`) omit guest contacts and confirmation codes.
- **Process-local metrics and restart behavior:** Cumulative Prometheus counters (`bookings_created_total`, `delivery_attempts_total`, `delivery_retries_total`, `confirmations_acknowledged_total`, `duplicate_confirmations_prevented_total`) and the `delivery_duration_seconds` histogram (seconds from booking creation to receipt of the matching ACK, recorded after the outcome commits) are stored in an in-memory per-application `prom-client` registry with zero high-cardinality labels. Cumulative counters and histogram buckets reset to `0` on process restart. A suppressed duplicate increments `duplicate_confirmations_prevented_total`. Its ACK can still complete the original task and count once toward `confirmations_acknowledged_total`. By contrast, `pending_deliveries` is evaluated dynamically from committed outbox state (`status !== 'ACKNOWLEDGED'`) and immediately reflects persisted unacknowledged work after restart.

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
- **Codex (GPT-6) and independent Codex auditor (GPT-6.1 Sol)** handled G5 clean verification, documentation review and time reconciliation.

## TIME SPENT

The [work log](docs/WORK_LOG.md) counts overlapping reviews once. Figures include reconstructed estimates.

| Activity | Time (min:sec) |
|---|---:|
| Planning and specification | 20:00 |
| G0 and pnpm setup | 4:52 |
| G1 through PR readiness | 17:10 |
| G2 including PR and integration | 15:23 |
| G3 including PR and integration | 9:05 |
| G4 implementation and audit | 15:39 |
| G4 owner review and integration | 3:49 |
| Unallocated difference from the owner's G4 estimate | 0:49 |
| G5 local validation, documentation and review | 3:23 |

The itemized G4 checkpoint was **~85m 58s**. Budgeting includes the unallocated difference for a conservative **~86m 47s** entering G5, out of 240 minutes.

At 17:44:27 on Dec 18, G5 local validation and review added **3m 23s**. Estimated cumulative work is **~90m 10s**, leaving **~149m 50s** of the 240-minute budget. Subsequent PR and submission work is excluded.
