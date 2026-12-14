import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

const page = await readFile(new URL('../dist/web.html', import.meta.url));
const fixtures = JSON.parse(
  await readFile(new URL('../tests/http-v1.json', import.meta.url), 'utf8'),
);
const origin = 'http://127.0.0.1:41900';

function send(response, status, contentType, body) {
  response.writeHead(status, {
    'Content-Type': contentType + '; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

createServer((request, response) => {
  const path = request.url.split('?', 1)[0];
  if (request.method === 'GET' && (path === '/' || path === '/index.html')) {
    send(response, 200, 'text/html', page);
  } else if (path === '/api/scan' && ['GET', 'POST'].includes(request.method)) {
    send(response, 200, 'application/json', JSON.stringify(fixtures.scan));
  } else if (path === '/api/sbf-run' && request.method === 'POST') {
    send(response, 200, 'application/json', JSON.stringify(fixtures.batch));
  } else {
    send(response, 404, 'application/json', JSON.stringify(fixtures.notFound));
  }
}).listen(41900, '127.0.0.1', () => console.log('Mock preview at ' + origin));
