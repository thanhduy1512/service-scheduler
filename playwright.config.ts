import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.e2e.ts", // not *.spec.ts, so Vitest does not pick these up
  workers: 1, // one database, reset before each test
  // Uses the installed Google Chrome, so no browser download is needed.
  use: { channel: "chrome", trace: "retain-on-failure" },
});
