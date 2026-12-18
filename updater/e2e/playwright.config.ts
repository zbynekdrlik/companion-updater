import { defineConfig, devices } from "@playwright/test";

// The suite runs against a running updater binary: CI starts the freshly
// built one; after a deploy the same specs run against a rig
// (BASE_URL=http://companion.lan:8081). Nothing here starts a server.
const baseURL = process.env.BASE_URL;
if (!baseURL) {
  throw new Error("BASE_URL is not set (the updater dashboard to test, e.g. http://companion.lan:8081)");
}

export default defineConfig({
  testDir: "./tests",
  timeout: 30_000,
  retries: 0,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL,
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
