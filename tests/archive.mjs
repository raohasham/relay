// Use a dedicated test server with RELAY_ARCHIVE_AFTER=1s and no purge.
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Relay } from "@relay/workflow";
import { setTimeout as delay } from "node:timers/promises";

const url = process.env.RELAY_URL;
if (!url || !process.env.RELAY_VIEWER_TOKEN)
  throw Error("Expected test API and viewer credentials");
const api = new Relay(),
  name = "archive-" + randomUUID();
const { id } = await api.start(name, { input: { sample: "history" } });
await api.cancel(id);
for (let i = 0; i < 30; i++) {
  if ((await api.get(id)).archivedAt) break;
  await delay(200);
}
assert.ok((await api.get(id)).archivedAt);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
});
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.addInitScript(
    (t) => sessionStorage.setItem("relay-token", t),
    process.env.RELAY_VIEWER_TOKEN,
  );
  await page.goto(url + "/#/archive");
  await page.getByRole("button", { name: "Inspect " + name }).click();
  const modal = page.getByRole("dialog");
  await modal.getByText(/Archived /).waitFor();
  await modal.getByText("Input").click();
  assert.match(await modal.locator("pre").textContent(), /history/);
  console.log("Automatic archival and read-only archive inspection passed");
} finally {
  await browser.close();
}
