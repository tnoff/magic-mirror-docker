'use strict';
// Runs mirror-smoke.js against a fake MagicMirror on localhost: `node --test smoke/`.

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { run } = require('./mirror-smoke.js');

const MODULES = ['clock', 'weather', 'MMM-BartTimes'];

// A MagicMirror that behaves, with knobs to break one thing at a time. `prefix` makes it serve behind a
// path the way the ingress does, minus the strip: this fake serves at root and the test points at root.
function fakeMirror(overrides = {}) {
  const config = {
    basePath: '/mirror/test/',
    modules: MODULES.map((module) => ({ module })),
    weatherKey: '**SECRET_OPENWEATHER_API_KEY**',
    ...overrides.config,
  };
  const routes = {
    '/health': () => [200, 'application/json', '{"status":"ok"}'],
    '/': () => [200, 'text/html', '<html><title>MagicMirror²</title></html>'],
    '/js/main.js': () => [200, 'text/javascript; charset=utf-8', 'x'.repeat(2000)],
    '/css/main.css': () => [200, 'text/css', 'body{}'],
    '/config/': () => [200, 'application/json', JSON.stringify(config)],
    '/socket.io/?EIO=4&transport=polling': () => [200, 'text/plain', '0{"sid":"abc","upgrades":["websocket"]}'],
    ...overrides.routes,
  };
  const server = http.createServer((req, res) => {
    if (overrides.onRequest) overrides.onRequest(req);
    const handler = routes[req.url];
    const [status, type, body] = handler ? handler() : [404, 'text/html', 'Cannot GET'];
    res.writeHead(status, { 'content-type': type });
    res.end(body);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function smoke(server, extra = {}) {
  const lines = [];
  const code = await run({
    SMOKE_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    SMOKE_EXPECT_BASEPATH: '/mirror/test/',
    SMOKE_EXPECT_MODULES: MODULES.join(','),
    SMOKE_TRIES: '1',
    SMOKE_TIMEOUT: '2',
    ...extra,
  }, (line) => lines.push(line));
  server.close();
  return { code, lines };
}

const failures = (lines) => lines.filter((l) => l.startsWith('FAIL'));

test('a healthy mirror passes every check', async () => {
  const { code, lines } = await smoke(await fakeMirror());
  assert.deepStrictEqual(failures(lines), []);
  assert.strictEqual(code, 0);
  assert.match(lines.at(-1), /^10\/10 checks passed$/);
});

test('a basePath that does not match the ingress path fails', async () => {
  const { code, lines } = await smoke(await fakeMirror({ config: { basePath: '/' } }));
  assert.strictEqual(code, 1);
  assert.match(failures(lines).join('\n'), /basePath is "\/", expected "\/mirror\/test\/"/);
});

test('a missing module fails and names it', async () => {
  const { code, lines } = await smoke(await fakeMirror({ config: { modules: [{ module: 'clock' }] } }));
  assert.strictEqual(code, 1);
  assert.match(failures(lines).join('\n'), /modules missing weather, MMM-BartTimes/);
});

test('an unredacted SECRET_ value in /config/ fails', async () => {
  const { code, lines } = await smoke(await fakeMirror({ config: { weatherKey: 'SECRET_OPENWEATHER_API_KEY' } }));
  assert.strictEqual(code, 1);
  assert.match(failures(lines).join('\n'), /unredacted SECRET_/);
});

test('a redacted **SECRET_** value is fine', async () => {
  const { code } = await smoke(await fakeMirror({ config: { weatherKey: '**SECRET_X**' } }));
  assert.strictEqual(code, 0);
});

test('a page that loads but whose assets 404 fails the asset checks only', async () => {
  const { code, lines } = await smoke(await fakeMirror({
    routes: { '/js/main.js': () => [404, 'text/html', 'no'], '/css/main.css': () => [404, 'text/html', 'no'] },
  }));
  assert.strictEqual(code, 1);
  assert.strictEqual(failures(lines).length, 2);
});

test('a socket.io path that is not routed fails', async () => {
  const { code, lines } = await smoke(await fakeMirror({
    routes: { '/socket.io/?EIO=4&transport=polling': () => [404, 'text/html', 'no'] },
  }));
  assert.strictEqual(code, 1);
  assert.match(failures(lines).join('\n'), /socket\.io/);
});

test('a catch-all that answers 200 for a missing page fails', async () => {
  const server = await fakeMirror();
  server.removeAllListeners('request');
  server.on('request', (req, res) => { res.writeHead(200); res.end('MagicMirror'); });
  const { code, lines } = await smoke(server);
  assert.strictEqual(code, 1);
  assert.match(failures(lines).join('\n'), /missing page/);
});

test('a redirect is a failure, not followed', async () => {
  const { code, lines } = await smoke(await fakeMirror({
    routes: { '/': () => [301, 'text/html', ''] },
  }));
  assert.strictEqual(code, 1);
  assert.match(failures(lines).join('\n'), /index: status 301/);
});

test('nothing listening fails every check without crashing', async () => {
  const server = await fakeMirror();
  const port = server.address().port;
  server.close();
  const lines = [];
  const code = await run({ SMOKE_BASE_URL: `http://127.0.0.1:${port}`, SMOKE_TRIES: '1', SMOKE_TIMEOUT: '1' }, (l) => lines.push(l));
  assert.strictEqual(code, 1);
  assert.match(lines.at(-1), /^0\/10 checks passed$/);
});

test('a missing SMOKE_BASE_URL is a configuration error', async () => {
  assert.strictEqual(await run({}, () => {}), 2);
});

test('a 503 is retried and the next answer counts', async () => {
  let n = 0;
  const { code } = await smoke(await fakeMirror({
    routes: { '/health': () => (n++ === 0 ? [503, 'text/plain', 'x'] : [200, 'application/json', '{"status":"ok"}']) },
  }), { SMOKE_TRIES: '2' });
  assert.strictEqual(code, 0);
});

test('every request says it is a smoke test', async () => {
  const agents = new Set();
  const { code } = await smoke(await fakeMirror({ onRequest: (req) => agents.add(req.headers['user-agent']) }));
  assert.strictEqual(code, 0);
  assert.deepStrictEqual([...agents], ['tnoff-smoke/mirror']);
});
