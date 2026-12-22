import pg from "pg";
import { buildApp } from "./http/app.js";
import { startTelemetry } from "./observability/telemetry.js";

const stopTelemetry = startTelemetry(); // before buildApp, which creates the instruments

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgres://scheduler:scheduler@localhost:5440/scheduler",
  max: Number(process.env.DB_POOL_SIZE ?? 10),
  connectionTimeoutMillis: 5_000,
});

const app = await buildApp({ pool, logger: { level: process.env.LOG_LEVEL ?? "info" } });
// An idle connection dropped by the database must not crash the process.
pool.on("error", (error) => app.log.error({ err: error }, "idle database connection failed"));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close(); // lets in-flight requests finish
    await pool.end();
    await stopTelemetry(); // flushes buffered spans
  });
}

await app.listen({ port: Number(process.env.PORT ?? 3100), host: process.env.HOST ?? "127.0.0.1" });
