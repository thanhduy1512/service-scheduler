import { Writable } from "node:stream";
import { metrics } from "@opentelemetry/api";
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { ids, seed } from "../../src/db/seed.js";
import { buildApp } from "../../src/http/app.js";
import { registerTracing } from "../../src/observability/telemetry.js";

const spans = new InMemorySpanExporter();
const exportedMetrics = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter: exportedMetrics, exportIntervalMillis: 3_600_000 });
const logs: Record<string, unknown>[] = [];

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  registerTracing({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] });
  metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
  container = await new PostgreSqlContainer("postgres:16-alpine").start();
  await migrate(container.getConnectionUri());
  await seed(container.getConnectionUri());
  pool = new pg.Pool({ connectionString: container.getConnectionUri() });
  const stream = new Writable({
    write(chunk, _encoding, done) {
      logs.push(JSON.parse(chunk.toString()));
      done();
    },
  });
  app = await buildApp({ pool, now: () => new Date("2027-01-04T00:00:00Z"), logger: { level: "info", stream } });
});

afterAll(async () => {
  await app?.close();
  await pool?.end();
  await container?.stop();
});

beforeEach(async () => {
  await pool.query("DELETE FROM appointment");
  spans.reset();
  logs.length = 0;
});

const book = (headers: Record<string, string> = {}) =>
  app.inject({
    method: "POST",
    url: "/appointments",
    headers,
    payload: {
      dealershipId: ids.dealership,
      customerId: ids.customer,
      vehicleId: ids.vehicle,
      serviceTypeId: ids.oilChange,
      startTime: "2027-01-11T09:00:00+01:00",
    },
  });

async function points(name: string) {
  await reader.forceFlush();
  const scope = exportedMetrics.getMetrics().at(-1)!.scopeMetrics[0]!;
  return scope.metrics.find((m) => m.descriptor.name === name)!.dataPoints;
}

describe("tracing", () => {
  it("puts the whole booking in one trace, down to the database calls", async () => {
    const response = await book();
    const finished = spans.getFinishedSpans();
    const server = finished.find((s) => s.name === "POST /appointments")!;
    expect(response.headers["x-trace-id"]).toBe(server.spanContext().traceId);
    expect(new Set(finished.map((s) => s.spanContext().traceId)).size).toBe(1);

    const transaction = finished.find((s) => s.name === "booking.transaction")!;
    expect(transaction.parentSpanContext?.spanId).toBe(server.spanContext().spanId);
    for (const name of ["db.dealership_lock", "db.free_resources", "db.insert_appointment"]) {
      const span = finished.find((s) => s.name === name)!;
      expect(span.parentSpanContext?.spanId, name).toBe(transaction.spanContext().spanId);
    }
    expect(logs.find((l) => l.msg === "appointment booked")?.traceId).toBe(server.spanContext().traceId);
  });

  it("continues a caller's trace", async () => {
    const traceId = "0af7651916cd43dd8448eb211c80319c";
    const response = await book({ traceparent: `00-${traceId}-b7ad6b7169203331-01` });
    expect(response.headers["x-trace-id"]).toBe(traceId);
  });

  it("records no customer data and skips health probes", async () => {
    await book();
    await app.inject({ url: "/health" });
    const recorded = JSON.stringify(spans.getFinishedSpans().map((s) => [s.name, s.attributes, s.status]));
    expect(recorded).not.toMatch(/TESTV1N|example\.test|Demo Customer|\/health/);
  });
});

describe("metrics", () => {
  it("counts bookings by result and requests by route template", async () => {
    const url = (await book()).headers.location as string;
    await book(); // same vehicle, same time
    await app.inject({ url });

    const results = (await points("booking_attempts_total")).map((p) => p.attributes.result);
    expect(results).toEqual(expect.arrayContaining(["confirmed", "vehicle_already_booked"]));
    const routes = (await points("http_requests_total")).map((p) => p.attributes.route);
    expect(routes).toContain("/appointments/:id");
    expect(routes).not.toContain(url);
  });

  it("measures latency in seconds", async () => {
    await book();
    const point = (await points("http_request_duration_seconds"))[0]!;
    const value = point.value as { buckets: { boundaries: number[] }; max?: number };
    expect(value.buckets.boundaries.at(-1)).toBe(10);
    expect(value.max).toBeLessThan(10);
  });
});
