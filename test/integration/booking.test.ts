import { randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { ids, seed } from "../../src/db/seed.js";
import { Repository } from "../../src/repository.js";
import { AvailabilityService } from "../../src/services/availability.js";
import { BookingService, type BookingRequest } from "../../src/services/booking.js";

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let repo: Repository;
let conflicts: string[] = [];
let booking: BookingService;
let availability: AvailabilityService;

const now = () => new Date("2027-01-04T00:00:00Z");

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:16-alpine").start();
  await migrate(container.getConnectionUri());
  await seed(container.getConnectionUri());
  pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 20 });
  repo = new Repository(pool);
  booking = new BookingService(repo, { now, onConflict: (code) => conflicts.push(code) });
  availability = new AvailabilityService(repo, now);
});

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

beforeEach(async () => {
  await pool.query("DELETE FROM appointment");
  conflicts = [];
});

const request = (overrides: Partial<BookingRequest> = {}): BookingRequest => ({
  dealershipId: ids.dealership,
  customerId: ids.customer,
  vehicleId: ids.vehicle,
  serviceTypeId: ids.oilChange,
  startTime: "2027-01-11T09:00:00+01:00",
  ...overrides,
});

async function newVehicles(count: number): Promise<string[]> {
  return Promise.all(
    Array.from({ length: count }, async () => {
      const id = randomUUID();
      const vin = id.replaceAll("-", "").slice(0, 17).toUpperCase();
      await pool.query(
        "INSERT INTO vehicle (id, customer_id, vin, make, model) VALUES ($1,$2,$3,'Demo','Load')",
        [id, ids.customer, vin],
      );
      return id;
    }),
  );
}

const count = async () => (await pool.query("SELECT count(*)::int AS n FROM appointment")).rows[0].n;

describe("book", () => {
  it("confirms an appointment with a bay, a technician and the service duration", async () => {
    const { appointment, replayed } = await booking.book(request());
    expect(replayed).toBe(false);
    expect(appointment).toMatchObject({ status: "CONFIRMED", bayId: ids.bay1, technicianId: ids.techAlex });
    expect(appointment.endTime.toISOString()).toBe("2027-01-11T09:00:00.000Z");
    expect(await booking.get(appointment.id)).toEqual(appointment);
  });

  it("only assigns a technician who has the required skill", async () => {
    const { appointment } = await booking.book(request({ serviceTypeId: ids.batteryCheck }));
    expect(appointment.technicianId).toBe(ids.techSam);
  });

  it("says which resource is missing", async () => {
    await booking.book(request({ serviceTypeId: ids.batteryCheck }));
    await expect(
      booking.book(request({ serviceTypeId: ids.batteryCheck, vehicleId: ids.vehicle2 })),
    ).rejects.toMatchObject({ code: "NO_CAPACITY", details: { bayAvailable: true, technicianAvailable: false } });
  });

  it("rejects a vehicle that is already booked", async () => {
    await booking.book(request());
    await expect(booking.book(request())).rejects.toMatchObject({ code: "VEHICLE_ALREADY_BOOKED" });
  });

  it.each([
    ["an unknown dealership", { dealershipId: randomUUID() }, "NOT_FOUND"],
    ["an unknown service type", { serviceTypeId: randomUUID() }, "NOT_FOUND"],
    ["someone else's vehicle", { customerId: randomUUID() }, "NOT_FOUND"],
    ["a past start", { startTime: "2026-12-14T09:00:00+01:00" }, "START_IN_PAST"],
    ["a start outside opening hours", { startTime: "2027-01-11T17:30:00+01:00" }, "OUTSIDE_OPENING_HOURS"],
    ["a dealership with no technicians", { dealershipId: ids.otherDealership }, "NO_CAPACITY"],
  ])("rejects %s", async (_name, overrides, code) => {
    await expect(booking.book(request(overrides))).rejects.toMatchObject({ code });
    expect(await count()).toBe(0);
  });
});

describe("idempotency", () => {
  it("returns the first appointment when the same request is repeated", async () => {
    const first = await booking.book(request(), "key-1");
    const again = await booking.book(request({ startTime: "2027-01-11T08:00:00Z" }), "key-1");
    expect(again).toEqual({ appointment: first.appointment, replayed: true });
    expect(await count()).toBe(1);
  });

  it("rejects the same key with a different request", async () => {
    await booking.book(request(), "key-1");
    await expect(
      booking.book(request({ startTime: "2027-01-11T11:00:00+01:00" }), "key-1"),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("creates one appointment when the same key arrives concurrently", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => booking.book(request(), "key-2")));
    expect(new Set(results.map((r) => r.appointment.id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await count()).toBe(1);
  });
});

describe("concurrency", () => {
  it("gives the last free slot to exactly one of 20 requests", async () => {
    await booking.book(request()); // leaves one bay and one technician
    const vehicles = await newVehicles(20);

    const results = await Promise.allSettled(vehicles.map((vehicleId) => booking.book(request({ vehicleId }))));

    const losers = results.filter((r) => r.status === "rejected");
    expect(losers).toHaveLength(19);
    for (const loser of losers) expect(loser.reason).toMatchObject({ code: "NO_CAPACITY" });
    expect(conflicts).toEqual([]); // the lock queues them, so nobody collides
    expect(await count()).toBe(2);
  });

  it("fills all capacity when the losers of a race retry", async () => {
    const vehicles = await newVehicles(10);
    const results = await Promise.allSettled(vehicles.map((vehicleId) => booking.book(request({ vehicleId }))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(await count()).toBe(2);
  });

  // Regression: without the lock one of these rounds took ~97s of repeated deadlocks.
  it("stays fast and fills capacity over repeated races", async () => {
    const vehicles = await newVehicles(10);
    for (let round = 0; round < 25; round++) {
      await pool.query("DELETE FROM appointment");
      await Promise.allSettled(vehicles.map((vehicleId) => booking.book(request({ vehicleId }))));
      expect(await count()).toBe(2);
    }
  }, 20_000);

  it("retries with other resources when a writer outside the lock takes them first", async () => {
    let raced = false;
    class Raced extends Repository {
      override withDealershipLock<T>(id: string, work: (tx: Repository) => Promise<T>): Promise<T> {
        return super.withDealershipLock(id, (tx) => {
          const read = tx.freeResources.bind(tx);
          tx.freeResources = async (...args) => {
            const free = await read(...args);
            if (!raced) {
              raced = true; // take the same bay and technician between the read and the insert
              await repo.insert({
                dealershipId: ids.dealership, customerId: ids.customer, vehicleId: ids.vehicle2,
                serviceTypeId: ids.oilChange, bayId: free.bayId!, technicianId: free.technicianId!,
                slot: args[3], idempotencyKey: null, requestHash: null,
              });
            }
            return free;
          };
          return work(tx);
        });
      }
    }
    const service = new BookingService(new Raced(pool), { now, onConflict: (code) => conflicts.push(code) });
    const { appointment } = await service.book(request());
    expect(conflicts).toEqual(["23P01"]);
    expect(appointment).toMatchObject({ bayId: ids.bay2, technicianId: ids.techSam });
  });
});

describe("cancel", () => {
  it("frees the slot, and cannot be done twice", async () => {
    const { appointment } = await booking.book(request());
    await booking.cancel(appointment.id);
    await expect(booking.book(request())).resolves.toBeDefined();
    await expect(booking.cancel(appointment.id)).rejects.toMatchObject({ code: "ALREADY_CANCELLED" });
    await expect(booking.cancel(randomUUID())).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("availability", () => {
  const query = { dealershipId: ids.dealership, serviceTypeId: ids.batteryCheck, date: "2027-01-11" };

  it("hides the times when the only qualified technician is busy", async () => {
    const before = await availability.openSlots(query);
    await booking.book(request({ serviceTypeId: ids.batteryCheck })); // 09:00-09:30 local
    const after = await availability.openSlots(query);
    expect(before).toHaveLength(20);
    expect(after).toHaveLength(19);
    expect(after.map((s) => s.start.toISOString())).not.toContain("2027-01-11T08:00:00.000Z");
  });

  it("rejects an impossible date", async () => {
    await expect(availability.openSlots({ ...query, date: "2027-02-30" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
  });
});
