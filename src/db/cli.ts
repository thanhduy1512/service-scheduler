import { migrate } from "./migrate.js";
import { seed } from "./seed.js";

const url = process.env.DATABASE_URL ?? "postgres://scheduler:scheduler@localhost:5440/scheduler";
const command = process.argv[2];

if (command === "migrate") {
  const applied = await migrate(url);
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Nothing to apply");
} else if (command === "seed") {
  await seed(url);
  console.log("Seed data present");
} else {
  console.error("Usage: cli.ts <migrate|seed>");
  process.exitCode = 1;
}
