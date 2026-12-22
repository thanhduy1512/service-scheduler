# AI collaboration log

One entry for each AI mistake or non-obvious verification. This log feeds the README narrative and the video. Checks listed here were run by the AI assistant unless an entry says otherwise.

| Date | Phase | Prompt or task | AI output | What I checked | Result and correction |
|---|---|---|---|---|---|
| 2026-12-21 | Design | Pick a scenario | Recommended Scenario A, backend | Compared against the brief's evaluation criteria | Accepted. Reason: richest business logic to test. |
| 2026-12-21 | Design | Draft system design | Full design doc with diagrams | Verified in Phase 2 on Postgres 16 | Syntax and `23P01` confirmed. |
| 2026-12-22 | Schema | Migrations and constraint tests | Schema, runner, seed, 12 integration tests | Ran on real Postgres via Testcontainers and Compose; 20-way concurrency test run repeatedly | 1 winner each time, losers got `23P01`. |
| 2026-12-22 | Schema | Review design claims | Design retried only `23P01` | Concurrent exclusion checks can deadlock (`40P01`); not reproduced here | Design now retries both codes. |
| 2026-12-22 | Schema | What the DB cannot guarantee | Design implied the DB protects correctness in general | Reviewed the constraints one by one | Technician skill and vehicle ownership are app-level checks; documented. |
| 2026-12-22 | Booking | Design and build the booking flow | Optimistic "insert, catch conflict, retry"; 45 tests passed first time | Ran the suite repeatedly (1 in 15 runs hung), then stressed the race and watched `pg_stat_activity` | **Real bug:** deadlock storm, 99 x `40P01`, ~97 s, capacity left unused. Fixed with a per-dealership advisory lock; added a regression test that fails without it. |
| 2026-12-22 | Booking | Check the tests have teeth | Green tests | Removed retry, idempotent replay and the lock one at a time | A test failed each time. |
| 2026-12-22 | API | REST layer, OpenAPI, Docker | Fastify API, 21 API tests | Ran tests, built the image, ran the cURL demo twice against the containers | Worked. AI used a deprecated Fastify option (`requestIdLogLabel`); replaced with `logController` after reading the library source. |
| 2026-12-22 | Observability | Add OpenTelemetry metrics and traces | Code for the previous SDK generation (`sdk-trace-node`, positional processor arguments) | npm refused the install; read the new package's type declarations; typecheck | Moved to `@opentelemetry/sdk-trace`. The typecheck caught a processor signature that would have broken span export at runtime. |
| 2026-12-22 | Observability | Verify telemetry is real | 5 in-memory tests passed | Ran the containers with Jaeger, scraped `/metrics`, read a booking trace back from Jaeger | Confirmed. Design diagram showed unbuilt parts as built; corrected. |
| 2026-12-22 | Demo page | Browser tests with two simultaneous users (requested by me) | Demo page sent a new `Idempotency-Key` on every click | A test that lets the server book but drops the reply | **Real bug:** the retry was refused and the booking was invisible to the user. The page now reuses the key and retries; two tests cover it. |
| 2026-12-22 | Demo page | Redesign with a workshop board | New layout; tests passed | Checked on a phone-sized screen | Page scrolled sideways (618 px on a 375 px screen). Fixed. `up --build` had also left the old container running; recreating it was needed. |
| 2026-12-22 | Demo page | Error messages (I reported them as unfriendly) | Raw error code and full request ID shown to the user | Browser check and tests | Plain-language messages with a short reference. |
| 2026-12-22 | Demo page | Busy-car times (I chose to grey them out) | Times offered although the chosen car was booked | API, browser and end-to-end tests | `/availability` takes an optional `vehicleId`; busy times are disabled. |

## Things to look for in later phases
- Check-then-insert race instead of a DB constraint.
- Timezone and DST mistakes.
- Back-to-back appointments wrongly treated as overlapping.
