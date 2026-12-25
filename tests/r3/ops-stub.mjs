// A loopback stand-in for the OPS-1 provider: it serves the built page and replays synthetic records with real streaming.
// It proves how the page consumes the contract. It proves nothing about the real provider, which is checked at D1.
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

const read = name => readFile(new URL(`./fixtures/OPS-1/${name}`, import.meta.url), 'utf8').then(JSON.parse);
export const valid = await read('valid.json');
export const invalid = await read('invalid.json');
export const record = name => structuredClone(valid.records.find(r => r.name === name).document);
export const TOKEN = 'synthetic-local-access-value';
export const ASSESSMENT = record('snapshot-running').latest.job_id;
export const CAMPAIGN = record('snapshot-campaign').latest.job_id;

const ENDED = ['completed', 'failed', 'cancelled'];
const page = await readFile(new URL('../../dist/web.html', import.meta.url));
// The strictest policy the page supports: its script, styles and font loader are inline.
const POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; "
  + "font-src https://fonts.gstatic.com; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export async function startStub() {
  const stub = {
    jobs: new Map(), requests: [], streams: new Map(), capabilities: record('capabilities'), nextCursor: null, pages: {},
    // Answers a request before the normal handling: return [status, body] to do so.
    intercept: () => null,
    add(snapshot) { this.jobs.set(snapshot.latest.job_id, snapshot); return snapshot; },
    // Appends one event. `skip` leaves a gap in the sequence; `quiet` changes the journal without telling subscribers.
    emit(id, change, { skip = 0, quiet = false, snapshot = {} } = {}) {
      const job = this.jobs.get(id);
      const e = { ...job.latest, message: null, metrics: [], evidence: [], event_type: 'state', ...change,
        sequence: String(BigInt(job.latest.sequence) + 1n + BigInt(skip)) };
      Object.assign(job, { latest: e, high_water: e.sequence }, snapshot);
      if (!quiet) this.send(id, e);
      return e;
    },
    send(id, e) { this.streams.get(id)?.write(`id: ${e.sequence}\nevent: ${e.event_type}\ndata: ${JSON.stringify(e)}\n\n`); },
    drop(id) { this.streams.get(id)?.destroy(); this.streams.delete(id); },
    calls(method, pattern) { return this.requests.filter(r => r.method === method && pattern.test(r.path)); },
    close() { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); },
  };
  const refuse = (code, message) => ({ schema: valid.schema, schema_version: 1, code, message, retryable: false, request_id: 'req-1' });

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://stub');
    const json = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': POLICY });
      return response.end(page);
    }
    let text = '';
    for await (const chunk of request) text += chunk;
    const call = { method: request.method, path: url.pathname + url.search, headers: request.headers, body: text ? JSON.parse(text) : null, at: Date.now() };
    stub.requests.push(call);
    const early = stub.intercept(call);
    if (early) return json(...early);
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return json(401, refuse('expired', 'session missing or expired'));
    if (url.pathname === '/api/v2/capabilities') return json(200, stub.capabilities);
    if (url.pathname === '/api/v2/jobs') {
      const cursor = url.searchParams.get('cursor');
      const jobs = cursor ? stub.pages[cursor] : [...stub.jobs.values()];
      return json(200, { schema: valid.schema, schema_version: 1, jobs, next_cursor: cursor ? null : stub.nextCursor });
    }
    const [, id, action] = url.pathname.match(/^\/api\/v2\/jobs\/([^/]+)(?:\/(\w+))?$/) || [];
    const job = stub.jobs.get(id);
    if (!job) return json(404, refuse('not-found', 'no such route or job'));
    if (!action) return json(200, job);
    if (action === 'events') {
      if (request.headers['last-event-id'] !== job.latest.sequence) return json(409, refuse('stale-cursor', 'read the snapshot and subscribe again'));
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      response.write(': open\n\n');
      stub.streams.set(id, response);
      return;
    }
    if (action === 'cancel') {
      if (ENDED.includes(job.latest.state)) return json(200, job);
      stub.emit(id, { state: 'cancel-requested' }, { snapshot: { controls: [] } });
    }
    return json(202, job);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  stub.origin = `http://127.0.0.1:${server.address().port}`;
  return stub;
}
