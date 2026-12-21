# Booking Confirmation Delivery — Technical Specification v2

Status: approved design candidate; implementation and verification pending.
This consolidated specification supersedes the prior Gemini proposal for implementation purposes. It adds corrections identified in the ChatGPT review. The hiring brief and follow-up email take precedence if anything conflicts.

## 1. Scope and constraints

- Maximum four hours of actual challenge work in a 48-hour window: Dec 18, 2026, 13:03 through Dec 20, 2026, 13:03 America/El_Salvador. Record prior analysis and planning, all AI use, implementation, review, and delivery work honestly. No resetting the clock.
- Submit by replying to the original email with a public GitHub URL or ZIP. README must contain the exact headings HOW TO RUN, ASSUMPTIONS, NOT BUILT, AI LOG, TIME SPENT. The next step, if successful, is an asynchronous technical defense, not a live walkthrough.
- No database, cloud infrastructure, or real messaging services. Synthetic guest data only. All persistence I/O is asynchronous.
- Core: POST /bookings, unique random five-character alphanumeric confirmation code, persisted booking, independent delivery, ACK, retry until ACK, no duplicate user-visible confirmation, GET /:code.
- Extras are strictly after the core passes. No claim that any component works until verified.

## 2. Final stack

Node.js 22 (chosen baseline, not a claim about latest releases), TypeScript strict, pnpm exclusively with committed pnpm-lock.yaml (do not generate package-lock.json or yarn.lock), Fastify, Zod or Fastify JSON Schema (choose one validation path; prefer Zod for domain/file schema and avoid redundant frameworks), native fs/promises and crypto, Vitest, tsx, Fastify's Pino logger. Use a small asynchronous serial queue for file mutations. Prefer built-in facilities rather than additional dependencies. Optional prom-client and GitHub Actions after release-critical work. No Redis, database, broker, external notification SDK, cloud deployment, UI, or Docker requirement.

## 3. Architecture

A modular monolith with a durable outbox and an asynchronous simulated transport. The guest simulator represents a separate logical consumer, with its own persisted inbox. No actual network connection or external service is necessary.

```mermaid
flowchart LR
  API[Fastify API] --> B[Booking Service]
  B --> R[Async Repository]
  R <--> S[(Bookings + Outbox)]
  W[Delivery Worker] <--> R
  W --> T[Async Simulated Transport]
  T --> G[Guest Device Simulator]
  G <--> I[(Guest Inbox)]
  G -->|ACK correlated to message| W
  A[Simulation API] --> G
```

### Source model (exact naming may be adapted consistently)
- Booking: reservationId, guest, confirmationCode, createdAt.
- Outbox: messageId (stable, equal to confirmationCode for this demo), reservationId, guest, confirmationCode, status (PENDING / IN_FLIGHT / ACKNOWLEDGED), attempts, nextAttemptAt, lastError (optional), acknowledgedAt (optional).
- Guest inbox: received messages keyed by stable messageId, each associated with guest and reservation. This is the user-visible delivery record; duplicate transport attempts must not insert another entry.
- Separate files under configurable DATA_DIR: bookings.json (booking and outbox together) and guest-inbox.json. Modes are simulator-only configuration and may reset to ONLINE after restart; inbox does not reset.

## 4. HTTP contracts

### POST /bookings
Request: {"reservationId":"R123","guest":"ana@example.com"} (synthetic). Validate nonempty, bounded strings; document contact format chosen. New booking: 202 Accepted with reservationId, deliveryStatus and createdAt; do NOT include confirmationCode in this response, headers, or errors. Return only after the booking/outbox commit succeeds; worker starts asynchronously, never await delivery in the request.

Idempotency by reservationId: same normalized booking data returns existing public status (200); same ID with different guest returns 409. Never create a second booking/outbox entry. Document string normalization; avoid treating arbitrary contact IDs as email unless validation explicitly requires email. Bad input: 400. Failed persistence: 500 or 503, with a sanitized error and no false success. Return a stable response schema.

### GET /:code
Case-insensitive lookup of exactly five ASCII alphanumeric characters, normalize to lowercase. 200 with booking details (including code and delivery status); 404 if unknown; malformed codes may be rejected with 400 (document). Synthetic local demo only; the code is not an authentication secret.

### Simulation endpoints (P1, once core passes)
- POST /sim/guests/:guest/mode body {"mode":"OFFLINE"}; ONLINE, OFFLINE, DROP_NEXT_ACK. Use URL encoding for guest identifiers.
- GET /sim/guests/:guest/inbox returns persisted user-visible messages for that guest.
- GET /bookings/:reservationId/delivery returns status, attempt count, last failure, nextAttemptAt and acknowledgement time; no need for unbounded attempt history.
- GET /health and GET /metrics optional (P2). Bind locally by default; no external services. These are test/demo interfaces, not production auth design.

## 5. Invariants and implementation

### Code generation
Use crypto.randomInt over lowercase a-z and 0-9. 36^5 = 60,466,176 combinations. The collision lookup, duplicate reservation lookup, booking insertion and outbox insertion all occur inside one serialized mutation. Use a bounded generation retry policy (e.g., 100 attempts) and fail cleanly if a free code cannot be found; never loop forever or overwrite/reuse an existing code. Inject the generator for tests forcing collision and exhaustion.

### File repositories
Single server process / single writer per file, using asynchronous filesystem operations. Each transaction receives a consistent snapshot, computes a new snapshot, writes a temp file in the same directory and atomically renames it over the target. Publish the in-memory state only after successful commit. Failed writes must not appear committed; queue must remain usable after failure; no in-place mutation of shared state. Read from consistent published snapshots through async methods. Startup may initialize missing files, but do not silently overwrite malformed or unreadable files. Validate persisted state or fail clearly. Ignore runtime data and temp files in Git. The server repo and consumer inbox repo must not share a transaction or lock across delivery; both persist independently.

This is process-restart recovery for a single instance on a local filesystem, not a guarantee of power-loss durability, multi-process safety, or protection against manual corruption. Do not claim fs.rename alone provides fsync-level durability.

### Delivery protocol
Message: {"messageId":"a2b34","confirmationCode":"a2b34","reservationId":"R123","guest":"ana@example.com"}.
The simulated transport returns an ACK correlated to messageId on acceptance, or an offline/failure/timeout outcome. Unknown/mismatched ACK does not complete delivery. A single stable ID is reused across all attempts.

Guest simulator:
- ONLINE: asynchronously commit message to inbox if absent, then return ACK.
- OFFLINE: fail without committing to inbox.
- DROP_NEXT_ACK: commit message once, intentionally drop only the next ACK, then return to ONLINE; later retry sends ACK without re-inserting. ACK cannot be sent before inbox persistence succeeds.
- Duplicates receive ACK without another user-visible insertion. Serialize consumer mutations to prevent concurrent duplicate writes. A crash after inbox commit but before ACK must remain safe on restart. The persisted inbox IS the user-visible delivery record, not a separate external side effect.

Worker:
- Claim due PENDING tasks (record attempt and state safely); execute transport outside repository lock. Process tasks serially initially, or use bounded concurrency only if justified; no overlapping scans or attempts for the same message.
- Persist ACKNOWLEDGED only after valid ACK; on transient failure schedule PENDING with a bounded backoff interval and optional jitter, retry indefinitely. Example: 250 ms initial, 5 s max for demo; configurable, with injectable clock/randomness or fake timers for deterministic tests. A max interval is NOT a max retry count.
- Do not let one offline guest starve other due tasks. Use bounded per-attempt wait / timeout and handle late completions safely. The transport must respect timeout or safely permit late completion with deduplication, and no unhandled promises.
- Keep nextAttemptAt and attempts durable. On restart, reclaim IN_FLIGHT tasks as pending; resume due work, leave ACKNOWLEDGED tasks unchanged. If final ACK status persistence fails, remain recoverable and retry safely, or stop with explicit fatal error if storage unavailable; never silently mark delivered.
- Stop accepting requests, stop scheduling new work and settle/abort in-flight work on graceful shutdown; ensure an interrupted delivery remains recoverable.
- Guarantee at-least-once attempts and effectively-once inbox processing under stated single-instance, recoverable-storage and eventual-reachability assumptions. Do not claim exactly-once transport or unconditional eventual delivery.

## 6. Acceptance tests (evidence, not illustrative logs)

Mandatory behavior gates:
- T01 POST + GET round trip through actual API/consumer flow, valid random five-character code; POST response never exposes it.
- T02 Duplicate reservation (same payload) reuses booking/outbox. Conflicting guest is rejected; invalid requests and unknown code handled.
- T03 Force generator collision and run concurrent POSTs (e.g., 50) with distinct reservationIds: no duplicate code, no lost booking/outbox, valid JSON. Force bounded-generation failure.
- T04 ONLINE results in one inbox insertion, valid ACK and terminal ACKNOWLEDGED; no further attempts after confirmed delivery.
- T05 OFFLINE attempts retry; unrelated ONLINE guest still delivered; switching ONLINE delivers the pending message.
- T06 DROP_NEXT_ACK: observe at least two attempts, one persisted inbox message, matching ACK and completed delivery.
- T07 ACK mismatch cannot complete delivery; timeout and failed attempt remain retryable.
- T08 If restart recovery is implemented, restart with same files after pending work and after inbox acceptance before ACK; worker resumes and inbox count stays one. Include persisted IN_FLIGHT recovery.
- T09 Failed write does not publish phantom state and does not poison mutation queue; no corruption on subsequent successful mutation.

P0 = original challenge behavior in T01–T07 including uniqueness/dedup. T08–T09 high-value reliability tests for the selected file design; prioritize them, but document any missing capability honestly. Tests use isolated temporary directories and deterministic timeouts/timers; no hard-coded success output. Run build, typecheck and tests; show actual command outputs/errors, not fabricated results.

## 7. Demo and observability

Prefer a TypeScript demo script (pnpm run demo), using real API/service operations and polling with bounded deadlines rather than arbitrary sleeps. Show happy path, offline/reconnect and lost ACK/dedup, then GET using code from the guest inbox. Assert each condition, exit nonzero on failure and print real results. If time permits, include restart/concurrency evidence; tests can demonstrate these too. Use Pino structured events: booking_created, delivery_attempt, delivery_retry_scheduled, confirmation_acknowledged, duplicate_suppressed, storage_error. Avoid logging contacts, codes or secrets by default (demo can show synthetic data explicitly). Optional metrics: counters for created/attempts/retries/ACKs/duplicates, gauge pending, delivery latency histogram. No production monitoring stack.

## 8. Deliberate exclusions

No database, external services, auth/authorization, production access controls, multi-instance scaling, real push/email, elaborate UI, production crash/power-loss durability, advanced queue infrastructure or video required. Update NOT BUILT to reflect what actually shipped or was omitted. A README with verified instructions, trade-offs, honest AI log/time and reproducible checks is higher priority than any optional extra.

## 9. Change 1 — Guest-wide simulated contacts

The existing `guest` field is an opaque, stable guest ID. One profile contact
per guest applies to future bookings and every confirmation without a durable
receipt. Existing `messageId` and reservation identity remain independent of
that contact. Bookings without a configured contact retain the legacy simulator
behavior.

`PUT /sim/guests/:guest/contact` accepts `channel` (`SMS` or `EMAIL`) and a
trimmed `address` (international phone number or email, respectively). Return
`204` after durable commit, `400` on invalid input and sanitized `503` on write
failure. Repeating the same contact leaves its revision intact.

Capture the guest contact revision before simulated transport latency. At first
acceptance, compare it with the current revision under the inbox mutation queue,
where contact updates also commit. A stale attempt creates no receipt and is
retried through the existing worker backoff. Keep accepted receipts immutable.
A matching persisted receipt takes precedence over revision checks and can
replay its ACK after a contact change or restart. A lost ACK is evidence of
uncertain acknowledgement, and a durable receipt is evidence of acceptance.
An already received message cannot be recalled. The simulator defines delivery
as the durable inbox insertion and records the accepted destination on that
receipt. SMS and email involve no external providers.
