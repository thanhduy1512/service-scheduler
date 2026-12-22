import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { ids, seed } from "../../src/db/seed.js";

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:16-alpine").start();
  await migrate(container.getConnectionUri());
  await seed(container.getConnectionUri());
  pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 20 });
});

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

beforeEach(async () => {
  await pool.query("DELETE FROM appointment");
});

interface Booking {
  bay?: string;
  technician?: string;
  vehicle?: string;
  slot?: string;
  status?: string;
  key?: string | null;
}

function insert(b: Booking = {}) {
  return pool.query(
    `INSERT INTO appointment (dealership_id, customer_id, vehicle_id, service_type_id,
       technician_id, bay_id, slot, status, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      ids.dealership,
      ids.customer,
      b.vehicle ?? ids.vehicle,
      ids.oilChange,
      b.technician ?? ids.techAlex,
      b.bay ?? ids.bay1,
      b.slot ?? "[2027-01-11 09:00Z,2027-01-11 10:00Z)",
      b.status ?? "CONFIRMED",
      b.key ?? null,
    ],
  );
}

/** Differs from the default booking in every resource, so only the field under test collides. */
const other = { bay: ids.bay2, technician: ids.techSam, vehicle: ids.vehicle2 };

describe("migrations", () => {
  it("are a no-op when run again", async () => {
    expect(await migrate(container.getConnectionUri())).toEqual([]);
  });
});

describe("no double booking", () => {
  const overlapping = "[2027-01-11 09:30Z,2027-01-11 10:30Z)";

  it.each([
    ["bay", { bay: ids.bay1 }, "appointment_no_bay_overlap"],
    ["technician", { technician: ids.techAlex }, "appointment_no_technician_overlap"],
    ["vehicle", { vehicle: ids.vehicle }, "appointment_no_vehicle_overlap"],
  ])("rejects an overlapping %s", async (_name, shared, constraint) => {
    await insert();
    await expect(insert({ ...other, ...shared, slot: overlapping })).rejects.toMatchObject({
      code: "23P01",
      constraint,
    });
  });

  it("allows back-to-back slots", async () => {
    await insert();
    await expect(insert({ slot: "[2027-01-11 10:00Z,2027-01-11 11:00Z)" })).resolves.toBeDefined();
  });

  it("frees the resources when an appointment is cancelled", async () => {
    await insert();
    await pool.query("UPDATE appointment SET status = 'CANCELLED'");
    await expect(insert()).resolves.toBeDefined();
  });

  it("lets exactly one of 20 concurrent inserts win the same slot", async () => {
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => insert()));
    const losers = results.filter((r) => r.status === "rejected");
    expect(losers).toHaveLength(19);
    // Concurrent exclusion checks can deadlock, so a loser may see 40P01 instead of 23P01.
    for (const loser of losers) expect(["23P01", "40P01"]).toContain(loser.reason.code);
    console.log("loser error codes:", tally(losers.map((l) => l.reason.code)));
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM appointment");
    expect(rows[0].n).toBe(1);
  });
});

describe("integrity", () => {
  it("rejects a bay from another dealership", async () => {
    await expect(insert({ bay: ids.otherBay })).rejects.toMatchObject({ code: "23503" });
  });

  it.each([
    ["closed upper bound", "[2027-01-11 09:00Z,2027-01-11 10:00Z]"],
    ["unbounded end", "[2027-01-11 09:00Z,)"],
    ["empty", "empty"],
  ])("rejects a slot with %s", async (_name, slot) => {
    await expect(insert({ slot })).rejects.toMatchObject({
      code: "23514",
      constraint: "appointment_slot_half_open",
    });
  });

  it("rejects a reused idempotency key", async () => {
    await insert({ key: "abc" });
    await expect(
      insert({ ...other, slot: "[2027-01-12 09:00Z,2027-01-12 10:00Z)", key: "abc" }),
    ).rejects.toMatchObject({ code: "23505" });
  });
});

function tally(codes: string[]): Record<string, number> {
  return codes.reduce<Record<string, number>>((acc, c) => ({ ...acc, [c]: (acc[c] ?? 0) + 1 }), {});
}
