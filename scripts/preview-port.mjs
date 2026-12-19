// The port the mock preview and Playwright share. PREVIEW_PORT is an explicit override (for a demo); otherwise a free loopback port is
// asked of the operating system, so two runs or two agents on one machine never collide.
import { createServer } from 'node:net';

export function explicitPort(env = process.env) {
  if (env.PREVIEW_PORT === undefined || env.PREVIEW_PORT === '') return undefined;
  const n = Number(env.PREVIEW_PORT);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('PREVIEW_PORT must be a port from 1 to 65535');
  return n;
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

export async function resolvePort(env = process.env) {
  return explicitPort(env) ?? freePort();
}
