import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:41900';

export default defineConfig({
  testDir: './tests',
  workers: 1,
  forbidOnly: !!process.env.CI,
  use: {
    baseURL,
    browserName: 'chromium',
    reducedMotion: 'reduce',
  },
  webServer: {
    command: 'node scripts/preview.mjs',
    url: baseURL,
  },
});
