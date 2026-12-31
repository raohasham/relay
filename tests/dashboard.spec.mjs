import { test, expect } from "@playwright/test";
import { Relay, NonRetryableError } from "@relay/workflow";
import { randomUUID } from "node:crypto";

test.beforeEach(async ({ page }) => {
  if (process.env.RELAY_TOKEN)
    await page.addInitScript(
      (t) => sessionStorage.setItem("relay-token", t),
      process.env.RELAY_TOKEN,
    );
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
});
const unique = () => "test-" + randomUUID().slice(0, 8);
test("overview, time filters, trigger, inspect, cancel, search and filter", async ({
  page,
}) => {
  const name = unique();
  await page.getByLabel("Time range").selectOption("1");
  await expect(page.getByRole("img", { name: /last 1 hours/ })).toBeVisible();
  await page.getByRole("button", { name: "Trigger run" }).click();
  const modal = page.getByRole("dialog");
  await modal.getByLabel("Workflow").fill(name);
  await modal.getByLabel("Input").fill("{bad");
  await modal.getByText("Trigger run", { exact: true }).last().click();
  await expect(modal.getByRole("alert")).toContainText("valid JSON");
  await modal.getByLabel("Input").fill('{"quantity":5}');
  await modal.getByRole("button", { name: "Trigger run" }).click();
  await expect(modal.getByText("Queued")).toBeVisible();
  await modal.getByText("Input").click();
  await expect(modal.locator("pre")).toContainText("quantity");
  page.once("dialog", (d) => d.accept());
  await modal.getByText("Cancel run").click();
  await expect(modal.getByText("Canceled")).toBeVisible();
  await modal.getByLabel("Close").click();
  await expect(modal).toBeHidden();
  await page.getByRole("searchbox").fill(name);
  await expect(page.getByRole("searchbox")).toHaveValue(name);
  await page.getByLabel("Status", { exact: true }).selectOption("canceled");
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await page.getByRole("button", { name: "Inspect " + name }).click();
  await modal.getByText("Events").click();
  await expect(modal.locator(".event").first()).toContainText("canceled");
});
test("cron schedule validates, creates and deletes", async ({ page }) => {
  const name = unique();
  await page.getByRole("link", { name: "Schedules" }).click();
  await page.getByRole("button", { name: "Create schedule" }).click();
  const modal = page.getByRole("dialog");
  await modal.getByLabel("Workflow").fill(name);
  await modal.getByLabel("Cron").fill("invalid");
  await modal.getByRole("button", { name: "Create schedule" }).click();
  await expect(modal.getByRole("alert")).toContainText("cron");
  await modal.getByLabel("Cron").fill("0 13 * * *");
  await modal.getByRole("button", { name: "Create schedule" }).click();
  const row = page.getByRole("row").filter({ hasText: name });
  await expect(row).toContainText("0 13 * * *");
  page.once("dialog", (d) => d.accept());
  await row.getByTitle("Delete schedule").click();
  await expect(row).toHaveCount(0);
});
test("worker, workflow and dead-letter replay", async ({ page }) => {
  const worker = new Relay();
  const stop = new AbortController(),
    name = unique();
  let down = true;
  worker.define(name, async (step) =>
    step.run("dispatch", () => {
      if (down) throw new NonRetryableError("unavailable");
      return "sent";
    }),
  );
  const pending = worker.work({ pollMs: 50, signal: stop.signal, id: name });
  try {
    const { id } = await worker.start(name);
    await expect.poll(async () => (await worker.get(id)).status).toBe("dead");
    await page.getByRole("link", { name: "Workers", exact: true }).click();
    await expect(
      page.locator(".online").filter({ hasText: name }),
    ).toBeVisible();
    await page.reload();
    await page.getByRole("link", { name: "Workflows", exact: true }).click();
    await expect(page.getByRole("link", { name })).toBeVisible();
    await page.getByRole("link", { name: /Dead letters/ }).click();
    await page.getByRole("button", { name: "Inspect " + name }).click();
    down = false;
    const modal = page.getByRole("dialog");
    await modal.getByText("Redrive run").click();
    await expect(modal.locator(".step")).toContainText("Completed");
    await modal.getByText("Output").click();
    await expect(modal.locator("pre")).toContainText("sent");
  } finally {
    stop.abort();
    await pending;
  }
});
test("small screens can navigate without horizontal page overflow", async ({
  page,
}) => {
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 850 });
    expect(
      await page.evaluate(() => document.body.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
  await page.setViewportSize({ width: 390, height: 850 });
  await page.getByLabel("Menu", { exact: true }).click();
  await page.getByRole("link", { name: "Runs", exact: true }).click();
  await expect(page.getByRole("searchbox")).toBeVisible();
});

test("operator can disconnect and authenticate again", async ({ page }) => {
  test.skip(
    !process.env.RELAY_TOKEN,
    "Only authenticated deployments present a sign-in form",
  );
  // Use a new tab without the fixture's saved token.
  const tab = await page.context().newPage();
  await tab.goto("/");
  await expect(tab.getByLabel("Operator token")).toBeVisible();
  await tab.getByLabel("Operator token").fill("wrong");
  await tab.getByRole("button", { name: "Connect" }).click();
  await expect(tab.getByRole("alert")).toContainText(
    "Check your operator token",
  );
  await tab.getByLabel("Operator token").fill(process.env.RELAY_TOKEN);
  await tab.getByRole("button", { name: "Connect" }).click();
  await expect(tab.getByRole("heading", { name: "Overview" })).toBeVisible();
  await tab.getByRole("button", { name: "Production" }).click();
  await tab.getByRole("button", { name: "Disconnect" }).click();
  await expect(tab.getByLabel("Operator token")).toBeVisible();
});

test("viewer can inspect runs but cannot modify them", async ({ page }) => {
  test.skip(!process.env.RELAY_VIEWER_TOKEN, "Requires a read-only credential");
  const tab = await page.context().newPage();
  await tab.addInitScript(
    (token) => sessionStorage.setItem("relay-token", token),
    process.env.RELAY_VIEWER_TOKEN,
  );
  await tab.goto("/");
  await expect(tab.getByText("Read only")).toBeVisible();
  await expect(tab.getByRole("button", { name: "Trigger run" })).toHaveCount(0);
  const name = unique();
  const { id } = await new Relay().start(name);
  await tab.goto("/#/runs?id=" + id);
  const modal = tab.getByRole("dialog");
  await expect(modal.getByText(name)).toBeVisible();
  await expect(modal.getByText("Cancel run")).toHaveCount(0);
  await modal.getByLabel("Close").click();
  await tab.getByRole("link", { name: "Schedules" }).click();
  await expect(
    tab.getByRole("button", { name: "Create schedule" }),
  ).toHaveCount(0);
  await new Relay().cancel(id);
  await tab.getByRole("link", { name: "Archive" }).click();
  await expect(
    tab.getByRole("heading", { name: "Archived runs" }),
  ).toBeVisible();
});
