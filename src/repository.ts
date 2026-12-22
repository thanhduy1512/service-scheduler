import type pg from "pg";
import type { OpeningHours, Slot } from "./domain/time.js";
import { traced } from "./observability/tracing.js";

export interface Appointment {
  id: string;
  dealershipId: string;
  customerId: string;
  vehicleId: string;
  serviceTypeId: string;
  technicianId: string;
  bayId: string;
  startTime: Date;
  endTime: Date;
  status: "CONFIRMED" | "CANCELLED";
}

export interface NewAppointment {
  dealershipId: string;
  customerId: string;
  vehicleId: string;
  serviceTypeId: string;
  technicianId: string;
  bayId: string;
  slot: Slot;
  idempotencyKey: string | null;
  requestHash: string | null;
}

export interface Schedule {
  timezone: string;
  opensAt: string;
  closesAt: string;
  bays: { id: string; name: string }[];
  technicians: { id: string; name: string }[];
  appointments: { id: string; bayId: string; technicianId: string; serviceName: string; startTime: Date; endTime: Date }[];
}

export interface FreeResources {
  bayId: string | null;
  technicianId: string | null;
  vehicleBusy: boolean;
}

const COLUMNS = `id, dealership_id AS "dealershipId", customer_id AS "customerId", vehicle_id AS "vehicleId",
  service_type_id AS "serviceTypeId", technician_id AS "technicianId", bay_id AS "bayId",
  lower(slot) AS "startTime", upper(slot) AS "endTime", status`;

/** "bay is free" and "technician is qualified and free", shared by booking and availability. */
const freeBay = (slot: string) => `
  b.dealership_id = $1 AND NOT EXISTS (
    SELECT 1 FROM appointment a WHERE a.bay_id = b.id AND a.status = 'CONFIRMED' AND a.slot && ${slot})`;

const freeTechnician = (slot: string) => `
  t.dealership_id = $1
  AND EXISTS (SELECT 1 FROM technician_skill ts WHERE ts.technician_id = t.id AND ts.skill_id = $2)
  AND NOT EXISTS (
    SELECT 1 FROM appointment a WHERE a.technician_id = t.id AND a.status = 'CONFIRMED' AND a.slot && ${slot})`;

/** All SQL lives here. */
export class Repository {
  private readonly db: pg.Pool | pg.PoolClient;

  constructor(
    private readonly pool: pg.Pool,
    client?: pg.PoolClient,
  ) {
    this.db = client ?? pool;
  }

  /** Every query gets a span named after its purpose. Parameters are never recorded. */
  private query<T extends pg.QueryResultRow>(name: string, sql: string, params: unknown[]) {
    return traced(`db.${name}`, () => this.db.query<T>(sql, params), { "db.system.name": "postgresql" });
  }

  private async first<T extends pg.QueryResultRow>(name: string, sql: string, params: unknown[]): Promise<T | null> {
    const { rows } = await this.query<T>(name, sql, params);
    return rows[0] ?? null;
  }

  /**
   * Runs `work` in a transaction that holds the dealership's booking lock, so bookings for one
   * dealership are made one at a time. Without it, concurrent inserts wait on each other's
   * exclusion constraints and deadlock repeatedly.
   *
   * `work` must only query through the repository it is given: asking the pool for a second
   * connection while others queue on the lock could exhaust the pool.
   */
  async withDealershipLock<T>(dealershipId: string, work: (tx: Repository) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '5s'");
      // Its own span, so time spent queueing behind other bookings is visible.
      await traced("db.dealership_lock", () =>
        client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [dealershipId]),
      );
      const result = await work(new Repository(this.pool, client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch((rollbackError: Error) => (broken = rollbackError));
      throw error;
    } finally {
      client.release(broken); // a connection that cannot roll back is discarded
    }
  }

  dealership(id: string): Promise<OpeningHours | null> {
    return this.first("dealership", 
      `SELECT timezone, opens_at AS "opensAt", closes_at AS "closesAt" FROM dealership WHERE id = $1`,
      [id],
    );
  }

  serviceType(id: string): Promise<{ durationMinutes: number; skillId: string } | null> {
    return this.first("service_type", 
      `SELECT duration_minutes AS "durationMinutes", required_skill_id AS "skillId" FROM service_type WHERE id = $1`,
      [id],
    );
  }

  vehicle(id: string): Promise<{ customerId: string } | null> {
    return this.first("vehicle", `SELECT customer_id AS "customerId" FROM vehicle WHERE id = $1`, [id]);
  }

  async freeResources(dealershipId: string, skillId: string, vehicleId: string, slot: Slot): Promise<FreeResources> {
    const range = "tstzrange($3, $4)";
    const row = await this.first<FreeResources>("free_resources", 
      `SELECT
         (SELECT b.id FROM service_bay b WHERE ${freeBay(range)} ORDER BY b.name, b.id LIMIT 1) AS "bayId",
         (SELECT t.id FROM technician t WHERE ${freeTechnician(range)} ORDER BY t.name, t.id LIMIT 1) AS "technicianId",
         EXISTS (SELECT 1 FROM appointment a
                  WHERE a.vehicle_id = $5 AND a.status = 'CONFIRMED' AND a.slot && ${range}) AS "vehicleBusy"`,
      [dealershipId, skillId, slot.start, slot.end, vehicleId],
    );
    return row!;
  }

  /** Of the candidate slots, those with both a free bay and a free qualified technician. */
  async openSlots(
    dealershipId: string,
    skillId: string,
    candidates: Slot[],
    vehicleId?: string,
  ): Promise<(Slot & { vehicleBusy?: boolean })[]> {
    const range = "tstzrange(c.starts, c.ends)";
    const { rows } = await this.query<Slot>("open_slots", 
      `SELECT c.starts AS start, c.ends AS "end"${vehicleId
          ? `, EXISTS (SELECT 1 FROM appointment a
                        WHERE a.vehicle_id = $5 AND a.status = 'CONFIRMED' AND a.slot && ${range}) AS "vehicleBusy"`
          : ""}
         FROM unnest($3::timestamptz[], $4::timestamptz[]) AS c(starts, ends)
        WHERE EXISTS (SELECT 1 FROM service_bay b WHERE ${freeBay(range)})
          AND EXISTS (SELECT 1 FROM technician t WHERE ${freeTechnician(range)})
        ORDER BY c.starts`,
      [dealershipId, skillId, candidates.map((s) => s.start), candidates.map((s) => s.end), ...(vehicleId ? [vehicleId] : [])],
    );
    return rows;
  }

  /** One local day of a dealership's workshop. Holds no customer or vehicle data. */
  async schedule(dealershipId: string, date: string): Promise<Omit<Schedule, "timezone" | "opensAt" | "closesAt">> {
    const [bays, technicians, appointments] = await Promise.all([
      this.query<Schedule["bays"][number]>(
        "bays", "SELECT id, name FROM service_bay WHERE dealership_id = $1 ORDER BY name, id", [dealershipId]),
      this.query<Schedule["technicians"][number]>(
        "technicians", "SELECT id, name FROM technician WHERE dealership_id = $1 ORDER BY name, id", [dealershipId]),
      // Midnight to midnight in the dealership's timezone, so DST days are right too.
      this.query<Schedule["appointments"][number]>(
        "schedule",
        `SELECT a.id, a.bay_id AS "bayId", a.technician_id AS "technicianId", s.name AS "serviceName",
                lower(a.slot) AS "startTime", upper(a.slot) AS "endTime"
           FROM appointment a
           JOIN service_type s ON s.id = a.service_type_id
           JOIN dealership d ON d.id = a.dealership_id
          WHERE a.dealership_id = $1 AND a.status = 'CONFIRMED'
            AND a.slot && tstzrange($2::date::timestamp AT TIME ZONE d.timezone,
                                    ($2::date + 1)::timestamp AT TIME ZONE d.timezone)
          ORDER BY lower(a.slot), a.id`,
        [dealershipId, date],
      ),
    ]);
    return { bays: bays.rows, technicians: technicians.rows, appointments: appointments.rows };
  }

  async insert(a: NewAppointment): Promise<Appointment> {
    const row = await this.first<Appointment>("insert_appointment", 
      `INSERT INTO appointment (dealership_id, customer_id, vehicle_id, service_type_id,
         technician_id, bay_id, slot, idempotency_key, request_hash)
       VALUES ($1,$2,$3,$4,$5,$6,tstzrange($7,$8),$9,$10) RETURNING ${COLUMNS}`,
      [a.dealershipId, a.customerId, a.vehicleId, a.serviceTypeId, a.technicianId, a.bayId,
        a.slot.start, a.slot.end, a.idempotencyKey, a.requestHash],
    );
    return row!;
  }

  byId(id: string): Promise<Appointment | null> {
    return this.first("appointment_by_id", `SELECT ${COLUMNS} FROM appointment WHERE id = $1`, [id]);
  }

  byIdempotencyKey(key: string): Promise<(Appointment & { requestHash: string }) | null> {
    return this.first("appointment_by_key", 
      `SELECT ${COLUMNS}, request_hash AS "requestHash" FROM appointment WHERE idempotency_key = $1`,
      [key],
    );
  }

  /** Returns false when there was no confirmed appointment to cancel. */
  async cancel(id: string): Promise<boolean> {
    const { rowCount } = await this.query("cancel_appointment", 
      `UPDATE appointment SET status = 'CANCELLED' WHERE id = $1 AND status = 'CONFIRMED'`,
      [id],
    );
    return rowCount === 1;
  }
}
