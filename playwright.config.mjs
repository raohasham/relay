import { defineConfig } from "@playwright/test";
if (!process.env.RELAY_URL)
  throw new Error("Set RELAY_URL to a disposable test server");
export default defineConfig({
  testDir: "tests",
  testMatch: "*.spec.mjs",
  workers: 1,
  use: {
    baseURL: process.env.RELAY_URL,
    launchOptions: { executablePath: process.env.CHROMIUM_PATH },
  },
});
