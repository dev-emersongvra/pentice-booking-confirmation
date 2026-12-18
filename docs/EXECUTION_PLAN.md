# Execution plan — remaining time only

Deadline: Sunday Dec 20, 2026, 13:03 America/El_Salvador. Total permitted work: 240 minutes across the entire challenge, not per session/agent.

## Start now
1. Reconstruct actual earlier work time from your notes/conversation/agent work records; include reviewing PDF, planning with Gemini and ChatGPT, and this consolidation. Mark reconstructed estimates as estimates; do not treat the entire 48-hour window as working time.
2. Start the live timer and append a session to WORK_LOG.md. Let R = 240 minus actual work already consumed; reserve at least 20 minutes for final docs, clean verification and submission. If plans do not fit, drop P2 then P1 and retain the required features.
3. Unpack into a new local repo, open with Antigravity and initialize Git. Keep repo private/local until release review; no real guest data or original hiring materials.

Illustrative allocation of remaining 180 minutes (NOT an actual record; scale to R and prioritize P0):
| Phase | Minutes | Exit gate |
|---|---:|---|
| Scaffolding | 10 | package.json/pnpm-lock.yaml, typecheck, test command |
| Booking + persistence | 45 | POST/GET, unique codes, concurrency tests |
| Worker + simulator | 45 | offline/reconnect, lost ACK and dedup tests |
| QA + independent audit | 35 | passing core tests, highest risks fixed, recovery verified if built |
| Demo + docs + optional metrics | 25 | demo if time, actual README content/AI+time records |
| Release | 20 | clean run, inspect git tracked files, public link/ZIP, reply |

If less than 180 min remain, cut metrics, Swagger, Docker, GUI, CI, extra audit endpoints and any unnecessary abstraction; do not cut the 20 min release reserve. If time already exceeds or is near the cap, stop and be honest; do not hide work. Log concurrent agent runs distinctly (including wall-clock interval, tools and parallel activity); the brief does not specify aggregate machine effort accounting. For conservative accounting include active AI run elapsed time, avoid double-counting overlapping wall-clock periods and disclose parallelism/raw agent durations if available. Clarify with hiring team if uncertain.

## Prompt A — Antigravity, start here
Read AGENTS.md, docs/SPEC.md and this plan. Inspect the repo before editing. Confirm remaining logged budget with Emerson. Initialize Node.js 22 + strict TypeScript + Fastify + Zod (or agreed schema path) + Vitest + tsx with minimal structure, pnpm exclusively (package.json scripts dev/start/build/typecheck/test), and committed pnpm-lock.yaml (do not generate package-lock.json or yarn.lock). Define file ownership and contracts; do not build optional features. Report actual commands/results and create a handoff for Codex. Do not start a second overlapping implementation.

## Prompt B — Codex, core implementation
Read AGENTS.md and docs/SPEC.md, inspect current repo and scaffolding. Implement atomic async booking/outbox store, crypto code generation and POST/GET with required cases. Then implement guest inbox persisted independently, simulated transport and worker with correlated ACK, indefinite bounded-backoff retries, DROP_NEXT_ACK, nonblocking locks, and recovery. Write deterministic tests as you go. Run typecheck and tests and provide actual failures, limitations and changed files. Do not extend scope or edit docs/demo owned by Antigravity unless handed off. Stop before budget expires.

## Prompt C — independent QA / review
New context, read-only review against docs/SPEC.md; do not rely on previous claims. Run or inspect real tests where possible; look for (1) code collisions/duplicate reservation race, (2) failed-write phantom state and queue poisoning, (3) worker lock held over delivery, overlapping attempts or starvation, (4) lost ACK and restart dedup, (5) ACK correlation, timeout and safe shutdown, (6) POST code exposure. Provide prioritized findings with file/line, reproduction, and recommended fix; explicitly identify untested guarantees. Do not change acceptance criteria.

## Prompt D — Antigravity, release
After core gates pass, add simulation routes and TypeScript demo proving happy/offline/lost ACK and GET via inbox. If genuine time remains, add structured metrics or CI; skip other extras. Complete README's 5 exact headings with real run instructions, assumptions, exclusions, AI activity and actual durations; record limitations honestly. Run commands from clean checkout; review tracked files and send summary to Emerson. Do not publish or send email without approval.
