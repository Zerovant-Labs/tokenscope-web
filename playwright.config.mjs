import { defineConfig } from '@playwright/test';
import { resolvePort } from './scripts/preview-port.mjs';

// One port per run. The main process resolves it (PREVIEW_PORT if set, else a free one) and puts it in the environment, which the
// workers and the preview server inherit; so every part of the run agrees and no other run can collide with it.
const port = await resolvePort();
process.env.PREVIEW_PORT = String(port);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests',
  workers: 1,
  forbidOnly: !!process.env.CI,
  use: {
    baseURL,
    // Chromium by default. BROWSER=firefox or webkit selects another engine.
    browserName: process.env.BROWSER || 'chromium',
    reducedMotion: 'reduce',
  },
  webServer: {
    command: 'node scripts/preview.mjs',
    url: baseURL,
    env: { PREVIEW_PORT: String(port) },
    // A server that is already there is not ours: never adopt it.
    reuseExistingServer: false,
  },
});
