# Booking Confirmation Delivery

G0 (Project Foundation) completed; core booking and delivery business logic (G1–G4) pending. Replace remaining placeholders with verified facts during G5 before submission.

## HOW TO RUN

Baseline: Node.js 22+ (verified locally on Node.js `v24.13.1` with `@types/node` pinned to `^22`) and `pnpm` (`pnpm@10.34.9`, committed `pnpm-lock.yaml`; do not generate `package-lock.json` or `yarn.lock`).

Configured scripts (verified at G0 foundation level):
- `pnpm install --frozen-lockfile`
- `pnpm dev`
- `pnpm build`
- `pnpm start`
- `pnpm typecheck`
- `pnpm test`
- `pnpm test:watch`

Booking creation, delivery simulation, lookup examples, and `pnpm run demo` will be documented once G1–G4 are implemented and verified.

## ASSUMPTIONS

Target architecture per `docs/SPEC.md` (to be verified against G1–G3 implementation): single server process, single writer per JSON file, independently persisted guest inbox, synthetic asynchronous delivery transport, stable message identity, at-least-once attempts with idempotent consumer deduplication, eventual reachability, and available local storage. No exactly-once transport claim.

## NOT BUILT

Currently built: G0 foundation only (Fastify + Pino bootstrap, Zod env configuration, strict TypeScript build, and Vitest smoke test).
Not yet built: booking endpoints (`POST /bookings`, `GET /:code`), confirmation code generator, async file repositories, outbox delivery worker, guest simulator, simulation endpoints, and demo script.
Deliberate exclusions per spec: database, real messaging services, multi-instance operation, authentication, external monitoring stack, and power-loss durability guarantees.

## AI LOG

- ChatGPT (prior planning): requirement extraction, design review, and specification consolidation.
- Gemini (prior planning): initial technical proposal.
- Antigravity — Gemini Helium (High): updated documentation and agent rules to use `pnpm` exclusively.
- Antigravity — Gemini Carbon (Medium): executed G0 Project Foundation (Git init on `chore/g0-project-foundation`, `pnpm` + strict TypeScript scaffolding, `docs/GOALS.md`, and TDD foundation smoke test; caught and fixed `.npmrc` `package-lock=false` preventing `pnpm-lock.yaml` emission).
- Codex: not yet used in repository (scheduled for G1–G3).

## TIME SPENT

Total through Repository Synchronization (G0 + G1): **~35 min 54 sec** (~20 min reconstructed pre-repo estimate for requirement analysis, architecture selection, Gemini proposal review, technical specification, and AI-assisted development strategy, plus ~15 min 54 sec observed in-repo execution across Antigravity and Codex sessions on 2026-12-18). Maximum challenge budget: 240 minutes total (**~204 min 06 sec** remaining, with 20 min reserved for G5). See `docs/WORK_LOG.md` for details.
