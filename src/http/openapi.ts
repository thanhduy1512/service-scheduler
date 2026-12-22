import pg from "pg";
import { buildApp } from "./app.js";

/** The contract is generated from the route schemas, so it cannot drift from the code. */
export async function openapiYaml(): Promise<string> {
  const app = await buildApp({ pool: new pg.Pool() }); // never connects
  await app.ready();
  const yaml = app.swagger({ yaml: true });
  await app.close();
  return yaml;
}
