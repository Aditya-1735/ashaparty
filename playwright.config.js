import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  use: { channel: 'chrome', screenshot: 'only-on-failure' },
  workers: 1,
  retries: 0,
  timeout: 90_000,
});
