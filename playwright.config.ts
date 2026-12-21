import { defineConfig } from '@playwright/test';

const PORT = 8799;
// Set BASE_URL to test a deployed copy instead of a local one.
const baseURL = process.env['BASE_URL'] ?? `http://localhost:${PORT}`;

export default defineConfig({
  testDir: 'e2e',
  timeout: process.env['CI'] ? 90_000 : 40_000,
  fullyParallel: true,
  // The machines on GitHub are small, and some tests have eight pages open.
  workers: process.env['CI'] ? 2 : 4,
  retries: process.env['CI'] ? 1 : 0,
  reporter: 'line',
  use: { baseURL, acceptDownloads: true, trace: 'retain-on-failure' },
  ...(process.env['BASE_URL'] ? {} : { webServer: { command: `node e2e/serve.mjs ${PORT}`, url: baseURL, reuseExistingServer: true, timeout: 60_000 } }),
});
