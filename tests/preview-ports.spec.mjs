// Two mock previews on one machine never share a port, and an explicit PREVIEW_PORT is honored. Only the processes this test starts
// are stopped, each by its own handle.
import { spawn } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { freePort } from '../scripts/preview-port.mjs';

const children = [];
test.afterEach(() => {
  while (children.length) children.pop().kill();
});

// Starts a preview and resolves with the origin it printed.
function start(extra = {}) {
  const env = { ...process.env, ...extra };
  if (!('PREVIEW_PORT' in extra)) delete env.PREVIEW_PORT;
  const child = spawn(process.execPath, ['scripts/preview.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  return new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(new Error(`the preview did not start: ${text}`)), 15_000);
    const read = chunk => {
      text += chunk;
      const found = /Mock preview at (http:\/\/127\.0\.0\.1:\d+)/.exec(text);
      if (found) {
        clearTimeout(timer);
        resolve(found[1]);
      }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`the preview exited with ${code}: ${text}`)); });
  });
}

test('two previews started together get different ports and both answer', async () => {
  const [first, second] = await Promise.all([start(), start()]);
  expect(first).not.toBe(second);
  for (const origin of [first, second]) {
    const response = await fetch(`${origin}/`);
    expect(response.status).toBe(200);
    expect((await fetch(`${origin}/api/scan`)).status).toBe(200);
  }
});

test('an explicit PREVIEW_PORT is used, and a second preview on it is refused rather than moved', async () => {
  const port = await freePort();
  expect(await start({ PREVIEW_PORT: String(port) })).toBe(`http://127.0.0.1:${port}`);
  await expect(start({ PREVIEW_PORT: String(port) })).rejects.toThrow(/exited/);
});

test('this run itself is on the port it chose', ({ baseURL }) => {
  expect(baseURL).toBe(`http://127.0.0.1:${process.env.PREVIEW_PORT}`);
});
