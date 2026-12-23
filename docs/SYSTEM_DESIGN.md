# System Design: Unified Service Scheduler

Scenario A (Domain: Ownership). Backend implementation, REST API, PostgreSQL.

## 1. Goals and non-goals

**Goals**
- Let a customer request a service appointment for a vehicle, a service type, a dealership and a desired time.
- Before confirming, check that a **ServiceBay** and a **qualified Technician** are both free for the **entire** service duration.
- On success, persist an **Appointment** linking customer, vehicle, technician and bay.
- Never double-book a bay or a technician, even under concurrent requests.

**Non-goals (stated so scope is honest)**
- No production UI. The backend is the implemented layer; a small demo page, a cURL script and an OpenAPI spec act as the client.
- No authentication or authorization service (assumed to sit in an API gateway; see section 9).
- No notifications, payments or DMS integration (shown as future extensions only).

## 2. Architecture diagram

```mermaid
flowchart LR
    Client["Client (web, mobile, test harness)"] -->|HTTP| API1["Scheduler API (stateless)"]
    Client -.->|"HTTPS (future)"| GW["API gateway / load balancer (future)"]
    GW -.-> API1
    GW -.-> API2["More API instances (future)"]
    API1 --> DB[("PostgreSQL primary")]
    API2 -.-> DB
    API1 -.->|"availability reads (future)"| RR[("Read replica")]
    API1 -.->|"short-TTL cache (future)"| Cache[("Redis")]
    DB -.->|"replication (future)"| RR
    API1 -->|"OTLP traces"| Jaeger["Jaeger (or any OTLP collector)"]
    API2 -.-> Jaeger
    Prom["Prometheus (future)"] -.->|"scrape /metrics"| API1
    Prom -.-> API2
    API1 -->|"stdout JSON logs"| Logs["Container log output"]
    API1 -.->|"outbox events (future)"| Q["Queue (notifications, DMS sync)"]
```

Solid lines are built in the implementation. Dashed lines are designed for, documented, and not built.

## 3. Components and their roles

| Component | Role |
|---|---|
| **API layer (HTTP)** | Validates input against schemas, maps domain errors to HTTP status codes, attaches a request ID, reads the `Idempotency-Key` header. Contains no business rules. |
| **BookingService** | Orchestrates one booking: resolves the service type, computes the time window, then under the dealership lock picks resources and inserts. |
| **AvailabilityService** | Pure query logic: given dealership, service type and time window, returns free bays and qualified technicians. Also powers `GET /availability`. |
| **Domain module** | Pure functions with no I/O: date parsing, opening-hours check, start times. This is the most heavily unit-tested part. |
| **Repository layer** | All SQL lives here. Keeps the domain testable and lets the DB be swapped in tests. |
| **PostgreSQL** | System of record. Exclusion constraints are the last line of defence against double-booking. |
| **Observability stack** | Structured logs, RED metrics, distributed traces (section 8). |

## 4. Data model

```mermaid
erDiagram
    DEALERSHIP ||--o{ SERVICE_BAY : has
    DEALERSHIP ||--o{ TECHNICIAN : employs
    DEALERSHIP ||--o{ APPOINTMENT : hosts
    CUSTOMER ||--o{ VEHICLE : owns
    CUSTOMER ||--o{ APPOINTMENT : books
    VEHICLE ||--o{ APPOINTMENT : "serviced in"
    SERVICE_TYPE ||--o{ APPOINTMENT : "of type"
    SERVICE_TYPE }o--|| SKILL : requires
    TECHNICIAN }o--o{ SKILL : "technician_skill"
    TECHNICIAN ||--o{ APPOINTMENT : performs
    SERVICE_BAY ||--o{ APPOINTMENT : "occupied by"
```

Key columns and rules:
- `service_type(id, name, duration_minutes, required_skill_id)`. Duration is owned by the service type, never sent by the client.
- `appointment(id, dealership_id, customer_id, vehicle_id, service_type_id, technician_id, bay_id, slot tstzrange, status, idempotency_key, request_hash, created_at)`.
- `slot` is a half-open range `[start, end)`. Back-to-back appointments are therefore legal, and partial overlaps are not.
- All timestamps are stored as UTC `timestamptz`. Each dealership has an IANA timezone used only to evaluate opening hours.
- Constraints on active appointments (`status = 'CONFIRMED'`):
  - `EXCLUDE USING gist (bay_id WITH =, slot WITH &&)`
  - `EXCLUDE USING gist (technician_id WITH =, slot WITH &&)`
  - `EXCLUDE USING gist (vehicle_id WITH =, slot WITH &&)`
  - `UNIQUE (idempotency_key)`
- Mixing `=` on ids with `&&` on ranges in one GiST index needs the `btree_gist` extension (`CREATE EXTENSION btree_gist`). The migration enables it. The `WHERE status = 'CONFIRMED'` predicate makes each constraint partial.
- Composite foreign keys ensure the bay and the technician belong to the appointment's dealership. A check constraint allows only finite, non-empty, half-open slots.
- **Not enforced by the database:** that the technician has the required skill, and that the vehicle belongs to the customer. `BookingService` checks both. A composite key on vehicle ownership would block selling a vehicle that has appointment history.
- `request_hash` detects an `Idempotency-Key` reused with a different request body.
- Cancelling sets `status = 'CANCELLED'`, which removes the row from the exclusion constraints and frees the resources.

## 5. Data flow: booking an appointment

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant B as BookingService
    participant D as PostgreSQL
    C->>A: POST /appointments (Idempotency-Key)
    A->>A: validate body, assign requestId
    A->>B: book(request)
    B->>D: load service_type, dealership hours
    B->>B: compute slot, check opening hours
    B->>D: BEGIN, take the dealership's advisory lock
    B->>D: first free bay and qualified technician in slot
    alt candidates found
        B->>D: INSERT appointment
        B->>D: COMMIT (releases the lock)
        B-->>A: appointment
        A-->>C: 201 Created
    else no candidates
        B->>D: ROLLBACK
        A-->>C: 409 with reason (no bay, no technician, or vehicle busy)
    end
```

Why this shape:
1. A transaction-scoped advisory lock queues bookings **per dealership**, so two requests never pick the same free resource. The transaction is two short statements.
2. The database constraints are what **guarantee** correctness, even for writers that skip the lock.
3. If such a writer wins (`23P01`, `40P01` or `23505`), the attempt is retried with fresh candidates, at most 10 times. A lock wait over 5 s gives up with a retryable error.
4. A repeated `Idempotency-Key` returns the original appointment with `200`, so client retries are safe.

**Rejected: constraints only, with optimistic retry.** It was the first design. Under 10 concurrent requests, inserts waited on each other's exclusion constraints in a cycle. Postgres broke each cycle with a deadlock error, and the immediate retry rebuilt it: 99 deadlocks, about 97 seconds, and only one of the two possible bookings made. The trade-off of the lock is that one dealership's bookings are serial. That should be well above real booking volume, but throughput has not been measured.

## 6. REST API (summary)

| Method and path | Purpose | Success | Notable errors |
|---|---|---|---|
| `POST /appointments` | Book | `201` (`200` on idempotent replay) | `400` validation, `404` unknown reference, `409` no capacity or vehicle busy, `422` outside opening hours, past start or reused key, `503` contention |
| `GET /appointments/{id}` | Read one | `200` | `404` |
| `DELETE /appointments/{id}` | Cancel | `204` | `404`, `409` already cancelled |
| `GET /availability` | Free start times for dealership, service type and date | `200` | `400`, `404` |
| `GET /schedule` | Bay and technician occupancy for one day, without customer or vehicle data | `200` | `400`, `404` |
| `GET /health`, `GET /ready` | Liveness and readiness (DB reachable) | `200` | `503` |

The full contract is in `openapi.yaml`, generated from the route schemas and checked by a test. Errors use RFC 9457 problem details.

## 7. Technology choices

| Choice | Why | Alternative considered |
|---|---|---|
| **TypeScript on Node.js** | One typed language, strong ecosystem for schemas and OpenAPI generation. | Python and FastAPI: equally valid. TypeScript was picked for typed request schemas. |
| **Fastify** | Fast, schema-first validation, built-in structured logging (pino), small surface. | NestJS: more structure but more ceremony for a project this size. |
| **PostgreSQL 16** | Range types and exclusion constraints give database-enforced no-overlap rules, which is the core correctness need. | MySQL lacks range exclusion constraints. A NoSQL store would push the overlap logic into the app and make it racy. |
| **SQL migrations plus a thin query layer** | Exclusion constraints are Postgres-specific DDL and are clearer in plain SQL than hidden behind an ORM. | Full ORM: faster to start, hides the part that matters most. |
| **Vitest and Testcontainers** | Integration tests run against a real Postgres, so constraint behaviour is actually tested. | In-memory fake DB: would not exercise exclusion constraints. |
| **Docker Compose** | One command to run the API and the database. | Manual local install. |
| **OpenAPI 3.1** | Machine-readable contract serves as the mocked client layer. | None needed. |
| **OpenTelemetry** | Vendor-neutral traces and metrics. | Vendor SDKs: lock-in. |

## 8. Observability strategy

**Logging.** JSON to stdout (pino). Every line carries `requestId`, booking lines carry `outcome`, and successful ones also carry `dealershipId` and `serviceTypeId`. No personal data in logs: customer details are referenced by ID only.

**Metrics (RED plus domain).** Served in Prometheus format on a separate port (9464), so they are not exposed with the API.
- Rate and errors: `http_requests_total{method,route,status}`. `route` is the template, never the raw URL.
- Duration: `http_request_duration_seconds{method,route,status}` histogram.
- Domain: `booking_attempts_total{result}` (`confirmed`, `replayed`, or the error code such as `no_capacity`), `booking_conflicts_total{code}` and `availability_query_duration_seconds`.
- Requests rejected by schema validation count in `http_requests_total` but not in `booking_attempts_total`.
- Alert ideas: rising `no_capacity` share (demand exceeds capacity), any sustained `booking_conflicts_total` (something is writing outside the lock), p95 booking latency.

**Tracing.** OpenTelemetry, one trace per request. Child spans for `booking.transaction`, `availability.query` and every query (`db.<purpose>`); `db.dealership_lock` shows time spent queueing. The caller's W3C `traceparent` is continued, the trace ID is returned as `x-trace-id` and written on the request's log lines. Spans carry no SQL parameters or customer data. Export is OTLP, enabled by `OTEL_EXPORTER_OTLP_ENDPOINT`.

Instrumentation is written by hand rather than auto-instrumented: with ES modules, auto-instrumentation needs a loader hook, and hand-written spans are named after business steps.

**Health.** `/health` for liveness, `/ready` checks the DB connection.

## 9. Scalability, reliability and maintainability

**Scalability**
- The API is stateless, so it scales horizontally behind a load balancer.
- Contention is naturally partitioned by dealership. At larger scale, shard or partition `appointment` by `dealership_id`, so a hot dealership cannot affect others.
- Availability reads are the hot path. Route them to read replicas and optionally cache for a few seconds. A stale read is harmless because the write path always re-validates through the constraints.
- Indexes: GiST on `(bay_id, slot)` and `(technician_id, slot)` (created by the exclusion constraints), plus `(dealership_id, slot)` for availability queries.

**Reliability**
- Correctness does not depend on the app: constraints hold even with bugs or multiple instances.
- Idempotency keys make client retries safe.
- Booking runs in one short transaction under a per-dealership lock, with a lock timeout and a bounded retry count.
- Future: transactional outbox for notifications, so an appointment is never confirmed without its event being published.

**Maintainability**
- Business rules sit in a pure domain module with no I/O.
- Layers: HTTP, service, repository, so each can be replaced or tested alone.
- Migrations are versioned SQL. The OpenAPI spec is the contract, and a test (run in CI) fails if it drifts from the routes.

**Security (out of scope, noted)**
Auth would be handled at the gateway (JWT with dealership-scoped claims) and enforced in handlers. Input is schema-validated and queries are parameterized.

## 10. Testing strategy

| Level | What it proves |
|---|---|
| Unit (domain) | Date parsing, opening-hours boundaries, DST, start-time generation. Overlap and skill matching are SQL, so integration tests cover them. |
| Integration (real Postgres) | Full booking flow, constraint behaviour, cancellation frees resources, idempotent replay. |
| Concurrency | 20 parallel requests for the last free slot: exactly 1 succeeds, 19 are refused. Repeated races stay fast and fill all capacity. |
| API contract | `openapi.yaml` matches the route schemas; status codes and error documents are asserted. |
| End to end (Playwright) | Two browser users booking at the same moment, lost replies, stale lists and double-clicks. |

## 11. Risks and open questions

- **Bay and technician choice policy.** "First free" is simple but can fragment capacity. A better-fit policy (for example least-loaded technician) is a documented future change behind one function.
- **Technician working hours and breaks** are not modelled in v1. The data model leaves room for a `technician_shift` table.
- **Timezones and DST.** Opening hours are evaluated in the dealership timezone, and a test covers a DST boundary.
- **Multi-day services** are out of scope for v1.

## 12. How GenAI was used in the design phase

- **Choosing the problem:** the AI compared the four scenarios against the brief. I picked Scenario A and a backend.
- **First design:** the AI drafted the architecture, data model, booking flow, technology table and diagrams.
- **Testing the design against reality:** the draft relied on constraints plus optimistic retry for concurrency. It read well and was wrong under load: stress testing showed repeated deadlocks. The design now queues bookings per dealership with an advisory lock and keeps the constraints as the guarantee (section 5).
- **Keeping the document honest:** unbuilt components are drawn dashed, and claims that were not measured are labelled as such.
- **What I take from it:** a design that reads well and passes its tests once is not yet proven. Concurrency claims need to be run under load before they are written down as facts.

Details of each correction are in [AI_LOG.md](AI_LOG.md).
