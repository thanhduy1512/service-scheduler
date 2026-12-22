import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { expect, test as base, type Browser, type Page, type Route } from "@playwright/test";
import pg from "pg";

/** A real server and a real database for the whole run. */
const test = base.extend<{ user: () => Promise<Page> }, { server: { url: string; pool: pg.Pool } }>({
  server: [
    async ({}, use) => {
      const child = spawn(process.execPath, ["--import", "tsx", "e2e/server.ts"], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      const [line] = (await Promise.race([
        once(createInterface({ input: child.stdout! }), "line"),
        once(child, "exit").then(() => Promise.reject(new Error("e2e server failed to start"))),
      ])) as [string];
      const { url, databaseUrl } = JSON.parse(line) as { url: string; databaseUrl: string };
      const pool = new pg.Pool({ connectionString: databaseUrl });
      await use({ url, pool });
      await pool.end();
      child.kill("SIGTERM");
      await once(child, "exit");
    },
    { scope: "worker", timeout: 120_000 },
  ],
  /** Opens the page as a new, independent person (own browser context and storage). */
  user: async ({ browser, server }: { browser: Browser; server: { url: string; pool: pg.Pool } }, use) => {
    await server.pool.query("DELETE FROM appointment");
    const contexts: Awaited<ReturnType<Browser["newContext"]>>[] = [];
    await use(async () => {
      const context = await browser.newContext({ baseURL: server.url });
      contexts.push(context);
      const page = await context.newPage();
      await page.goto("/");
      await expect(slot(page, "09:00")).toBeVisible();
      return page;
    });
    await Promise.all(contexts.map((c) => c.close()));
  },
});

const slot = (page: Page, time: string) => page.getByRole("button", { name: time, exact: true });
const message = (page: Page) => page.getByRole("status");
const appointments = (page: Page) => page.locator("#appointments li").filter({ hasText: "·" });

async function choose(page: Page, options: { vehicle?: string; service?: string }) {
  if (options.vehicle) {
    const reloaded = page.waitForResponse((r) => r.url().includes("/availability"));
    await page.getByRole("radio", { name: options.vehicle }).check();
    await reloaded;
  }
  if (options.service) {
    // Wait for the slot list that belongs to the new service before anyone clicks in it.
    const reloaded = page.waitForResponse((r) => r.url().includes("/availability"));
    await page.getByRole("radio", { name: options.service }).check();
    await reloaded;
  }
}

/**
 * Clicks on both pages, holding the two booking requests until both have been sent, then releases
 * them together. Without this, "simultaneous" clicks could reach the server one after the other.
 */
async function clickTogether(a: [Page, string], b: [Page, string]) {
  const held: Route[] = [];
  const barrier = async (route: Route) => {
    held.push(route);
    if (held.length === 2) await Promise.all(held.map((r) => r.continue()));
  };
  await Promise.all([a, b].map(([page]) => page.route("**/appointments", barrier)));
  await Promise.all([a, b].map(([page, time]) => slot(page, time).click()));
  await Promise.all([a, b].map(([page]) => expect(message(page)).toBeVisible()));
  expect(held, "both requests were in flight at once").toHaveLength(2);
  await Promise.all([a, b].map(([page]) => page.unroute("**/appointments")));
}

const outcomes = async (...pages: Page[]) => (await Promise.all(pages.map((p) => message(p).innerText()))).sort();

async function confirmed(pool: pg.Pool) {
  const { rows } = await pool.query<{ bay_id: string; technician_id: string }>(
    "SELECT bay_id, technician_id FROM appointment WHERE status = 'CONFIRMED'",
  );
  return rows;
}

test.describe("two bookings at the same moment", () => {
  test("both succeed when there is capacity for two, with different bays and technicians", async ({ user, server }) => {
    const [first, second] = [await user(), await user()];
    await choose(second, { vehicle: "Demo Two" });

    await clickTogether([first, "09:00"], [second, "09:00"]);

    for (const page of [first, second]) await expect(message(page)).toContainText("Confirmed");
    const rows = await confirmed(server.pool);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.bay_id)).size).toBe(2);
    expect(new Set(rows.map((r) => r.technician_id)).size).toBe(2);
  });

  test("only one wins when a single technician is qualified", async ({ user, server }) => {
    const [first, second] = [await user(), await user()];
    await choose(first, { service: "Battery check" });
    await choose(second, { service: "Battery check", vehicle: "Demo Two" });

    await clickTogether([first, "09:00"], [second, "09:00"]);

    const [confirmation, refusal] = await outcomes(first, second);
    expect(confirmation).toContain("Confirmed");
    expect(refusal).toContain("no qualified technician free");
    expect(await confirmed(server.pool)).toHaveLength(1);
  });

  test("the same vehicle cannot be booked twice", async ({ user, server }) => {
    const [first, second] = [await user(), await user()];

    await clickTogether([first, "09:00"], [second, "09:00"]);

    const [confirmation, refusal] = await outcomes(first, second);
    expect(confirmation).toContain("Confirmed");
    expect(refusal).toContain("This car is already booked then");
    expect(await confirmed(server.pool)).toHaveLength(1);
  });

  test("partly overlapping times count as a clash", async ({ user, server }) => {
    const [first, second] = [await user(), await user()];
    await choose(second, { service: "Battery check" }); // same vehicle

    await clickTogether([first, "09:00"], [second, "09:30"]); // 09:00-10:00 and 09:30-10:00

    const [confirmation, refusal] = await outcomes(first, second);
    expect(confirmation).toContain("Confirmed");
    expect(refusal).toContain("This car is already booked then");
    expect(await confirmed(server.pool)).toHaveLength(1);
  });

  test("back-to-back times do not clash", async ({ user, server }) => {
    const [first, second] = [await user(), await user()];

    await clickTogether([first, "09:00"], [second, "10:00"]); // same vehicle

    for (const page of [first, second]) await expect(message(page)).toContainText("Confirmed");
    expect(await confirmed(server.pool)).toHaveLength(2);
  });
});

test.describe("the workshop board and race button", () => {
  test("racing both cars books one and shows it on the board", async ({ user, server }) => {
    const page = await user();
    await choose(page, { service: "Battery check" });

    await page.getByRole("button", { name: /Race both cars for/ }).click();

    await expect(message(page)).toContainText("✓");
    await expect(message(page)).toContainText("no qualified technician free");
    await expect(page.locator("#board .block")).toHaveCount(2); // one bay row, one technician row
    expect(await confirmed(server.pool)).toHaveLength(1);
  });

  test("another person's booking appears on the board by itself", async ({ user }) => {
    const [watcher, booker] = [await user(), await user()];
    await expect(watcher.locator("#board .block")).toHaveCount(0);

    await slot(booker, "09:00").click();

    await expect(watcher.locator("#board .block")).toHaveCount(2, { timeout: 10_000 });
  });
});

test.describe("edge cases", () => {
  test("a double-click books once", async ({ user, server }) => {
    const page = await user();
    await slot(page, "09:00").dblclick();
    await expect(appointments(page)).toHaveCount(1);
    expect(await confirmed(server.pool)).toHaveLength(1);
  });

  test("times the chosen car is busy are greyed out, until the car or booking changes", async ({ user }) => {
    const page = await user();
    await slot(page, "09:00").click();

    for (const time of ["08:30", "09:00", "09:30"]) await expect(slot(page, time)).toBeDisabled();
    await expect(slot(page, "10:00")).toBeEnabled(); // back-to-back is fine
    await choose(page, { vehicle: "Demo Two" });
    await expect(slot(page, "09:00")).toBeEnabled();
    await choose(page, { vehicle: "Demo One" });
    await appointments(page).getByRole("button", { name: "Cancel" }).click();
    await expect(slot(page, "09:00")).toBeEnabled();
  });

  test("a stale slot list is refused and then refreshed", async ({ user }) => {
    const stale = await user();
    await choose(stale, { service: "Battery check", vehicle: "Demo Two" });
    const quick = await user();
    await choose(quick, { service: "Battery check" });
    await slot(quick, "09:00").click();
    await expect(message(quick)).toContainText("Confirmed");

    await slot(stale, "09:00").click(); // still on screen for this user

    await expect(message(stale)).toContainText("That time is full");
    await expect(message(stale)).not.toContainText("NO_CAPACITY"); // codes are for logs, not people
    await expect(slot(stale, "09:00")).toHaveCount(0);
  });

  test("cancelling in two tabs cancels once and tells the second tab", async ({ user }) => {
    const first = await user();
    await slot(first, "09:00").click();
    await expect(message(first)).toContainText("Confirmed");
    const second = await first.context().newPage();
    await second.goto("/");

    await appointments(first).getByRole("button", { name: "Cancel" }).click();
    await expect(message(first)).toContainText("cancelled");
    await appointments(second).getByRole("button", { name: "Cancel" }).click();

    await expect(message(second)).toContainText("Already cancelled");
    await expect(second.locator("#appointments li.cancelled")).toHaveCount(1);
  });

  /** The server handles the request, but the answer never reaches the browser. */
  const loseReply = async (route: Route) => {
    await route.fetch();
    await route.abort("connectionreset");
  };

  test("a lost reply is retried and books once", async ({ user, server }) => {
    const page = await user();
    await page.route("**/appointments", loseReply, { times: 1 });

    await slot(page, "09:00").click();

    await expect(message(page)).toContainText("Confirmed");
    await expect(appointments(page)).toHaveCount(1);
    expect(await confirmed(server.pool)).toHaveLength(1);
  });

  test("after every reply is lost, clicking again shows the booking that was made", async ({ user, server }) => {
    const page = await user();
    await choose(page, { service: "Battery check" }); // the slot is full once booked
    await page.route("**/appointments", loseReply);
    await slot(page, "09:00").click();
    await expect(message(page)).toContainText("No answer from the server");
    await page.unroute("**/appointments");

    await slot(page, "09:00").click(); // the user tries again

    await expect(message(page)).toContainText("Confirmed");
    await expect(appointments(page)).toHaveCount(1);
    expect(await confirmed(server.pool)).toHaveLength(1);
  });
});
