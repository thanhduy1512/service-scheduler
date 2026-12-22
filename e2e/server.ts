/**
 * Starts a throwaway database and the app, then prints their addresses as one JSON line.
 * Runs in its own process because Playwright's module loader cannot load Testcontainers.
 */
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { migrate } from "../src/db/migrate.js";
import { seed } from "../src/db/seed.js";
import { buildApp } from "../src/http/app.js";

const container = await new PostgreSqlContainer("postgres:16-alpine").start();
const databaseUrl = container.getConnectionUri();
await migrate(databaseUrl);
await seed(databaseUrl);
const pool = new pg.Pool({ connectionString: databaseUrl });
const app = await buildApp({ pool });
const url = await app.listen({ port: 0, host: "127.0.0.1" });

process.once("SIGTERM", async () => {
  await app.close();
  await pool.end();
  await container.stop();
  process.exit(0);
});
console.log(JSON.stringify({ url, databaseUrl }));
