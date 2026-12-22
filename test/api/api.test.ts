import { readFile } from "node:fs/promises";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { ids, seed } from "../../src/db/seed.js";
import { buildApp } from "../../src/http/app.js";
import { openapiYaml } from "../../src/http/openapi.js";

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:16-alpine").start();
  await migrate(container.getConnectionUri());
  await seed(container.getConnectionUri());
  pool = new pg.Pool({ connectionString: container.getConnectionUri() });
  app = await buildApp({ pool, now: () => new Date("2027-01-04T00:00:00Z") });
});

afterAll(async () => {
  await app?.close();
  await pool?.end();
  await container?.stop();
});

beforeEach(async () => {
  await pool.query("DELETE FROM appointment");
});

const body = {
  dealershipId: ids.dealership,
  customerId: ids.customer,
  vehicleId: ids.vehicle,
  serviceTypeId: ids.oilChange,
  startTime: "2027-01-11T09:00:00+01:00",
};

const book = (payload: object = body, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url: "/appointments", payload, headers });

describe("POST /appointments", () => {
  it("returns 201 with the appointment and its location", async () => {
    const response = await book();
    expect(response.statusCode).toBe(201);
    const appointment = response.json();
    expect(appointment).toMatchObject({
      status: "CONFIRMED",
      startTime: "2027-01-11T08:00:00.000Z",
      endTime: "2027-01-11T09:00:00.000Z",
    });
    expect(response.headers.location).toBe(`/appointments/${appointment.id}`);
  });

  it("returns 200 and the same appointment when replayed", async () => {
    const first = await book(body, { "idempotency-key": "k1" });
    const again = await book(body, { "idempotency-key": "k1" });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
  });

  it("returns a problem document that names the missing resource", async () => {
    await book({ ...body, serviceTypeId: ids.batteryCheck });
    const response = await book(
      { ...body, serviceTypeId: ids.batteryCheck, vehicleId: ids.vehicle2 },
      { "x-request-id": "trace-me" },
    );
    expect(response.statusCode).toBe(409);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(response.headers["x-request-id"]).toBe("trace-me");
    expect(response.json()).toMatchObject({
      status: 409,
      code: "NO_CAPACITY",
      requestId: "trace-me",
      bayAvailable: true,
      technicianAvailable: false,
    });
  });

  it.each([
    ["a malformed id", { ...body, vehicleId: "42" }, 400],
    ["a missing field", { ...body, startTime: undefined }, 400],
    ["an unknown field", { ...body, technicianId: ids.techSam }, 400],
    ["a wrong type", { ...body, startTime: 9 }, 400],
    ["a time without offset", { ...body, startTime: "2027-01-11T09:00:00" }, 400],
    ["a time outside opening hours", { ...body, startTime: "2027-01-11T23:00:00+01:00" }, 422],
  ])("refuses %s", async (_name, payload, status) => {
    const response = await book(payload);
    expect(response.statusCode).toBe(status);
    expect(response.json().requestId).toBeTruthy();
  });

  it("refuses malformed JSON with a problem document", async () => {
    const response = await app.inject({
      method: "POST", url: "/appointments", payload: "{", headers: { "content-type": "application/json" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("INVALID_REQUEST");
  });
});

describe("GET and DELETE /appointments/:id", () => {
  it("reads, cancels, then refuses a second cancel", async () => {
    const url = (await book()).headers.location as string;
    expect((await app.inject({ url })).json().status).toBe("CONFIRMED");
    expect((await app.inject({ method: "DELETE", url })).statusCode).toBe(204);
    expect((await app.inject({ url })).json().status).toBe("CANCELLED");
    expect((await app.inject({ method: "DELETE", url })).statusCode).toBe(409);
  });

  it.each([
    ["/appointments/00000000-0000-4000-8000-0000000000ff", 404],
    ["/appointments/not-a-uuid", 400],
    ["/nope", 404],
  ])("answers %s with %i", async (url, status) => {
    expect((await app.inject({ url })).statusCode).toBe(status);
  });
});

describe("GET /availability", () => {
  const query = `dealershipId=${ids.dealership}&serviceTypeId=${ids.oilChange}`;

  it("lists open slots", async () => {
    const response = await app.inject({ url: `/availability?${query}&date=2027-01-11` });
    expect(response.statusCode).toBe(200);
    expect(response.json().slots[0]).toEqual({
      startTime: "2027-01-11T07:00:00.000Z",
      endTime: "2027-01-11T08:00:00.000Z",
    });
  });

  it("flags the times that clash with the given vehicle's own bookings", async () => {
    await book(); // 09:00-10:00 local
    const url = `/availability?${query}&date=2027-01-11`;
    const busy = async (vehicleId: string) =>
      (await app.inject({ url: `${url}&vehicleId=${vehicleId}` })).json().slots
        .filter((s: { vehicleBusy: boolean }) => s.vehicleBusy)
        .map((s: { startTime: string }) => s.startTime.slice(11, 16));
    expect(await busy(ids.vehicle)).toEqual(["07:30", "08:00", "08:30"]); // UTC: any overlap counts
    expect(await busy(ids.vehicle2)).toEqual([]);
    expect((await app.inject({ url })).json().slots[0]).not.toHaveProperty("vehicleBusy");
  });

  it.each(["date=2027-02-30", "date=tomorrow", ""])("refuses '%s'", async (date) => {
    expect((await app.inject({ url: `/availability?${query}&${date}` })).statusCode).toBe(400);
  });
});

describe("GET /schedule", () => {
  const url = (date: string) => `/schedule?dealershipId=${ids.dealership}&date=${date}`;

  it("shows the day's occupancy without customer or vehicle data", async () => {
    await book();
    const response = await app.inject({ url: url("2027-01-11") });
    expect(response.statusCode).toBe(200);
    const day = response.json();
    expect(day.bays).toHaveLength(2);
    expect(day.technicians.map((t: { name: string }) => t.name)).toEqual(["Alex", "Sam"]);
    expect(day.appointments).toEqual([expect.objectContaining({ bayId: ids.bay1, serviceName: "Oil change" })]);
    expect(response.body).not.toMatch(/customerId|vehicleId|TESTV1N/);
  });

  it("leaves out other days and cancelled appointments", async () => {
    const location = (await book()).headers.location as string;
    expect((await app.inject({ url: url("2027-01-12") })).json().appointments).toEqual([]);
    await app.inject({ method: "DELETE", url: location });
    expect((await app.inject({ url: url("2027-01-11") })).json().appointments).toEqual([]);
  });
});

describe("demo page", () => {
  it.each([
    ["/", "text/html"],
    ["/app.js", "text/javascript"],
    ["/styles.css", "text/css"],
  ])("serves %s", async (url, type) => {
    const response = await app.inject({ url });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain(type);
  });
});

describe("operations", () => {
  it("reports health and readiness", async () => {
    expect((await app.inject({ url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/ready" })).statusCode).toBe(200);
  });

  it("is not ready when the database is unreachable, and hides internal errors", async () => {
    const deadPool = new pg.Pool({ connectionString: "postgres://x:x@127.0.0.1:1/x" });
    const broken = await buildApp({ pool: deadPool });
    expect((await broken.inject({ url: "/ready" })).statusCode).toBe(503);
    const response = await broken.inject({ url: "/appointments/00000000-0000-4000-8000-0000000000ff" });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("127.0.0.1");
    await broken.close();
    await deadPool.end();
  });

  it("keeps openapi.yaml in step with the routes", async () => {
    const committed = await readFile(new URL("../../openapi.yaml", import.meta.url), "utf8");
    expect(committed, "run `npm run openapi`").toBe(await openapiYaml());
  });
});
