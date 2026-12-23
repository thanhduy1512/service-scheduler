# Unified Service Scheduler

Backend for booking vehicle service appointments. A booking is confirmed only when a **service bay** and a **qualified technician** are both free for the whole service duration.

Status: **Phase 5 done (metrics and tracing).** See [docs/SYSTEM_DESIGN.md](docs/SYSTEM_DESIGN.md).

## Run

Everything in Docker (migrates and seeds demo data on start):

```bash
docker compose up -d --build --wait   # booking page and API on http://localhost:3100
./examples/demo.sh                    # book, replay, conflict, read, cancel
docker compose down                   # add -v to delete the data
```

For development, with Node 22+ and Docker:

```bash
npm install
npm run db:up      # Postgres 16 on localhost:5440
npm run migrate
npm run seed       # demo dealership, bays, technicians, service types
npm run dev        # API on http://localhost:3100, reloads on change
```

Settings: `DATABASE_URL`, `PORT` (3100), `HOST` (127.0.0.1), `LOG_LEVEL`, `DB_POOL_SIZE` (10).

## Demo page

Open http://localhost:3100 to pick a vehicle, service and day, book a start time, and cancel it. A **workshop board** shows every bay and technician on a timeline and updates itself, and **Race both cars** sends two bookings at once to show what the server allows. It is a small test client in plain HTML and JavaScript ([public/](public/)), served by the API, with the seed ids built in. The backend is the implemented layer; this page only exercises it.

Times when the chosen car already has an appointment are crossed out. The server still checks on booking.

## Test

```bash
npm test           # unit, database and API tests; needs Docker (Testcontainers)
npm run test:e2e   # browser tests: two users at once; needs Google Chrome and Docker
npm run typecheck
npm run openapi    # regenerate openapi.yaml after changing a route (a test checks this)
```

## API

Contract: [openapi.yaml](openapi.yaml), generated from the route schemas. Examples: [examples/demo.sh](examples/demo.sh).

| Method and path | Purpose |
|---|---|
| `POST /appointments` | Book. Send `Idempotency-Key` to make retries safe |
| `GET /appointments/{id}` | Read |
| `DELETE /appointments/{id}` | Cancel |
| `GET /availability?dealershipId&serviceTypeId&date` | Bookable start times |
| `GET /schedule?dealershipId&date` | One day's bay and technician occupancy (no customer data) |
| `GET /health`, `GET /ready` | Liveness, readiness |

Errors are [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem documents with a stable `code` and the `requestId`.

**Not included:** authentication. Anyone who can reach the API can book, read and cancel, so it binds to localhost by default.

## Observability

- **Logs:** JSON on stdout, each request line carries `requestId` and `traceId`.
- **Metrics:** http://localhost:9464/metrics (Prometheus format).
- **Traces:** start with the Jaeger profile, then open http://localhost:16686 and pick `service-scheduler`.

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318 docker compose --profile observability up -d --build --wait
./examples/demo.sh
docker compose --profile observability down
```

Extra settings: `METRICS_PORT` (9464), `METRICS_HOST` (127.0.0.1), `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`.

## AI Collaboration Narrative

I built this with Claude Code. The full record, including what went wrong, is in [docs/AI_LOG.md](docs/AI_LOG.md).

### How I guided the AI

- I gave it the brief, had it compare the four scenarios, and chose Scenario A with a backend.
- I had it plan the work in phases (design, schema, booking logic, API, observability) and started each phase myself once the previous one had reported back.
- Each phase had to end with runnable evidence and a plain statement of what was not done or not verified.
- After the backend, I asked for more: a demo page to exercise it, browser tests with two people booking at the same moment, and a better-looking UI.
- I reviewed the page as a user. I rejected an error message that showed a raw code and request ID, and chose to grey out times when the chosen car is already booked.
- One decision of mine: the page originally offered times when the chosen car was already booked and refused them on click. I chose to cross those times out instead, while the server keeps checking every booking. A user should not be offered something that will be refused.

### How the output was checked and refined

The AI ran these checks and reported the results:

- Tests run against a real Postgres, not a fake, so the constraints are actually exercised.
- Tests were broken on purpose (retry, idempotent replay and the booking lock removed one at a time) to confirm that each one fails.
- The suite was run repeatedly, and the booking race was stress-tested.
- The API, metrics and traces were checked on the running containers.

What I checked myself: I used the booking page by hand, which is how I found the unfriendly error message, opened the metrics endpoint, and ran the browser tests in a visible browser to watch the two-user scenarios.

### What went wrong and was fixed

- **Deadlock storm (the important one).** The first design inserted, caught conflicts and retried. All 45 tests passed. Repeat runs then hung, and a stress test showed 99 deadlocks, about 97 seconds, and only one of two possible bookings made. A per-dealership advisory lock fixed it, with a regression test that fails without the lock.
- **Outdated library APIs.** It used a deprecated Fastify option and the previous generation of the OpenTelemetry trace SDK. A warning, a failed install and the type checker exposed them.
- **A booking the user could not see.** The demo page sent a new `Idempotency-Key` on every click. When a browser test dropped the server's reply, the retry was refused and the appointment was invisible to the user. The page now reuses the key and retries.
- **Unfriendly errors.** The page showed error codes and full request IDs. They are now plain sentences with a short reference.
- **A diagram that overstated the work.** The design showed unbuilt components as built. It was corrected.

### Quality and ownership

79 unit, database and API tests cover the booking rules, the concurrency behaviour and the telemetry, and 13 browser tests cover the demo page, including two people booking at once. GitHub Actions runs both suites ([ci.yml](.github/workflows/ci.yml)). Known limits: no authentication, no technician shifts or closed days, one dealership's bookings run one at a time, and throughput has not been measured.

The point I would defend: the database constraints are what make double booking impossible, and the per-dealership lock is what keeps concurrent bookings from deadlocking. Next I would add authentication and technician shifts, and load-test a busy dealership.
