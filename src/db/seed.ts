import pg from "pg";

/** Fixed ids so tests and cURL examples can refer to them. */
export const ids = {
  dealership: "00000000-0000-4000-8000-000000000001",
  otherDealership: "00000000-0000-4000-8000-000000000002",
  customer: "00000000-0000-4000-8000-000000000011",
  vehicle: "00000000-0000-4000-8000-000000000021",
  vehicle2: "00000000-0000-4000-8000-000000000022",
  skillMaintenance: "00000000-0000-4000-8000-000000000031",
  skillElectrical: "00000000-0000-4000-8000-000000000032",
  oilChange: "00000000-0000-4000-8000-000000000041",
  batteryCheck: "00000000-0000-4000-8000-000000000042",
  bay1: "00000000-0000-4000-8000-000000000051",
  bay2: "00000000-0000-4000-8000-000000000052",
  otherBay: "00000000-0000-4000-8000-000000000053",
  techAlex: "00000000-0000-4000-8000-000000000061",
  techSam: "00000000-0000-4000-8000-000000000062",
} as const;

export async function seed(databaseUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const insert = async (table: string, rows: Record<string, unknown>[]) => {
    for (const row of rows) {
      const columns = Object.keys(row);
      const params = columns.map((_, i) => `$${i + 1}`);
      await client.query(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${params.join(", ")}) ON CONFLICT DO NOTHING`,
        Object.values(row),
      );
    }
  };
  try {
    await client.query("BEGIN");
    const hours = { timezone: "Europe/Berlin", opens_at: "08:00", closes_at: "18:00" };
    await insert("dealership", [
      { id: ids.dealership, name: "Demo Motors North", ...hours },
      { id: ids.otherDealership, name: "Demo Motors South", ...hours },
    ]);
    await insert("customer", [{ id: ids.customer, name: "Demo Customer", email: "customer@example.test" }]);
    await insert("vehicle", [
      { id: ids.vehicle, customer_id: ids.customer, vin: "TESTV1N0000000001", make: "Demo", model: "One" },
      { id: ids.vehicle2, customer_id: ids.customer, vin: "TESTV1N0000000002", make: "Demo", model: "Two" },
    ]);
    await insert("skill", [
      { id: ids.skillMaintenance, name: "maintenance" },
      { id: ids.skillElectrical, name: "electrical" },
    ]);
    await insert("service_type", [
      { id: ids.oilChange, name: "Oil change", duration_minutes: 60, required_skill_id: ids.skillMaintenance },
      { id: ids.batteryCheck, name: "Battery check", duration_minutes: 30, required_skill_id: ids.skillElectrical },
    ]);
    await insert("service_bay", [
      { id: ids.bay1, dealership_id: ids.dealership, name: "Bay 1" },
      { id: ids.bay2, dealership_id: ids.dealership, name: "Bay 2" },
      { id: ids.otherBay, dealership_id: ids.otherDealership, name: "Bay 1" },
    ]);
    await insert("technician", [
      { id: ids.techAlex, dealership_id: ids.dealership, name: "Alex" },
      { id: ids.techSam, dealership_id: ids.dealership, name: "Sam" },
    ]);
    await insert("technician_skill", [
      { technician_id: ids.techAlex, skill_id: ids.skillMaintenance },
      { technician_id: ids.techSam, skill_id: ids.skillMaintenance },
      { technician_id: ids.techSam, skill_id: ids.skillElectrical },
    ]);
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}
