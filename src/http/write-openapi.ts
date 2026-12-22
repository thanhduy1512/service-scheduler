import { writeFile } from "node:fs/promises";
import { openapiYaml } from "./openapi.js";

await writeFile(new URL("../../openapi.yaml", import.meta.url), await openapiYaml());
