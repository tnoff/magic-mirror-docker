#!/usr/bin/env node
// Smoke test of a running MagicMirror: asks it what a browser would and exits 0 if every check passes,
// 1 if any fails (2 if misconfigured). One line per check (PASS or FAIL), then "N/M checks passed".
//
// Node standard library only (global fetch), so the same file runs in two places:
//   - in this image as /usr/local/bin/mirror-smoke, from the smoke CronJobs in tnoff/docker-apps, against
//     each site's in-cluster Service. That path skips DNS, TLS and the ingress.
//   - on a GitHub runner, from .github/workflows/smoke-public.yml, against https://tyler-north.com/mirror/<site>.
//     That path walks all of it, including the ingress rewrite that strips the /mirror/<site> prefix.
//
// SMOKE_BASE_URL         the site root, no trailing slash: http://mirror-svc.mirror-dublin.svc.cluster.local:8080
//                        or https://tyler-north.com/mirror/dublin
// SMOKE_EXPECT_BASEPATH  what /config/ must report as basePath, e.g. /mirror/dublin/. It is the same value
//                        in the cluster and on the public url: basePath is a client-side hint that has to
//                        match the ingress path, and this is the check that it does.
// SMOKE_EXPECT_MODULES   comma separated module names /config/ must list, e.g. clock,weather,MMM-BartTimes
// SMOKE_TRIES            attempts per request (default 3), so one dropped connection does not fail the run
// SMOKE_TIMEOUT          seconds per attempt (default 15)
//
// Read only: GETs, no auth, no secrets in or out. It cannot tell whether the weather or the transit
// board has data (that comes from third-party APIs through the module node helpers, over a websocket);
// it tells whether the mirror a browser would load is up, correctly routed and not leaking its keys.

'use strict';

// An answer from the proxy layer in front of an app that is restarting is worth another try; any other
// status, even a 404, is an answer.
const RETRY_STATUS = new Set([502, 503, 504]);

// Sent on every request: the collector tags spans from `tnoff-smoke/*` as traffic=smoke, which is how the
// probes are told apart from the screens and visitors in Tempo (node's default agent is just `node`).
const USER_AGENT = 'tnoff-smoke/mirror';

async function fetchOnce(url, timeoutMs) {
  // redirect: 'manual' on purpose. A redirect from nginx names the public host, which a pod cannot
  // reach (ingress-nginx needs PROXY protocol and kube-proxy skips the load balancer), so following it
  // would turn a routing fault into a timeout. The paths used here never redirect; if one does, that is
  // the finding.
  const res = await fetch(url, {
    redirect: 'manual',
    headers: { 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, body };
}

async function get(base, path, { tries, timeoutMs }) {
  let last = { status: 0, headers: new Headers(), body: Buffer.alloc(0), error: 'no response' };
  for (let n = 0; n < tries; n++) {
    if (n > 0) await new Promise((r) => setTimeout(r, 1000));
    try {
      last = await fetchOnce(base + path, timeoutMs);
    } catch (err) {
      last = { status: 0, headers: new Headers(), body: Buffer.alloc(0), error: err.cause?.code || err.name };
      continue;
    }
    if (!RETRY_STATUS.has(last.status)) return last;
  }
  return last;
}

// Secrets reach the browser through /config/ unless MagicMirror redacts them. It does that for any env var
// named SECRET_*: it serves **SECRET_NAME** and the server-side helper puts the value back. So a bare
// SECRET_NAME with no ** in front of it is a value about to be served.
const UNREDACTED_SECRET = /(?<!\*\*)SECRET_[A-Z0-9_]+/;

async function run(env, out = console.log) {
  const base = (env.SMOKE_BASE_URL || '').replace(/\/+$/, '');
  if (!base) {
    process.stderr.write('SMOKE_BASE_URL is not set\n');
    return 2;
  }
  const opts = {
    tries: Number(env.SMOKE_TRIES || 3),
    timeoutMs: Number(env.SMOKE_TIMEOUT || 15) * 1000,
  };
  const expectBasePath = env.SMOKE_EXPECT_BASEPATH || '';
  const expectModules = (env.SMOKE_EXPECT_MODULES || '').split(',').map((s) => s.trim()).filter(Boolean);

  let passed = 0;
  let total = 0;
  const pass = (msg) => { passed++; total++; out(`PASS ${msg}`); };
  const fail = (msg) => { total++; out(`FAIL ${msg}`); };
  const describe = (r) => (r.status ? String(r.status) : `none (${r.error || 'no response'})`);

  // /health is what the kubelet probes; if this fails nothing else is worth reading.
  const health = await get(base, '/health', opts);
  let healthStatus = null;
  try { healthStatus = JSON.parse(health.body.toString()).status; } catch { /* not JSON */ }
  if (health.status === 200 && healthStatus === 'ok') pass('health: 200 {"status":"ok"}');
  else fail(`health: status ${describe(health)}, body not {"status":"ok"}`);

  const index = await get(base, '/', opts);
  if (index.status === 200 && index.body.toString().includes('MagicMirror')) {
    pass('index: 200 and the MagicMirror page');
  } else {
    fail(`index: status ${describe(index)} or not the MagicMirror page`);
  }

  // The page asks for these relative to its own path, so if the ingress rewrite is wrong the page loads
  // and then every asset 404s: a blank mirror with a green index check.
  const js = await get(base, '/js/main.js', opts);
  if (js.status === 200 && js.body.length > 1000 && /javascript/.test(js.headers.get('content-type') || '')) {
    pass('asset: /js/main.js is JavaScript');
  } else {
    fail(`asset: /js/main.js status ${describe(js)}, or not JavaScript over 1 KB`);
  }
  const css = await get(base, '/css/main.css', opts);
  if (css.status === 200 && /css/.test(css.headers.get('content-type') || '')) {
    pass('asset: /css/main.css is CSS');
  } else {
    fail(`asset: /css/main.css status ${describe(css)}, or not CSS`);
  }

  const cfg = await get(base, '/config/', opts);
  let config = null;
  if (cfg.status === 200) {
    try { config = JSON.parse(cfg.body.toString()); } catch { /* not JSON */ }
  }
  if (config === null) {
    fail(`config: /config/ status ${describe(cfg)}, or not JSON`);
    fail('config: basePath, needs /config/');
    fail('config: modules, needs /config/');
    fail('config: secrets, needs /config/');
  } else {
    pass('config: /config/ is JSON');
    if (!expectBasePath) {
      pass('config: basePath not checked (SMOKE_EXPECT_BASEPATH unset)');
    } else if (config.basePath === expectBasePath) {
      pass(`config: basePath is ${expectBasePath}`);
    } else {
      fail(`config: basePath is ${JSON.stringify(config.basePath)}, expected ${JSON.stringify(expectBasePath)}`);
    }
    const have = new Set((config.modules || []).map((m) => m.module));
    const missing = expectModules.filter((m) => !have.has(m));
    if (missing.length === 0) pass(`config: modules include ${expectModules.length ? expectModules.join(', ') : 'any (none required)'}`);
    else fail(`config: modules missing ${missing.join(', ')}`);
    if (UNREDACTED_SECRET.test(cfg.body.toString())) fail('config: an unredacted SECRET_ value is served at /config/');
    else pass('config: no unredacted SECRET_ value served');
  }

  // The mirror page opens this the moment it loads. Through the ingress it also proves the rewrite
  // reaches socket.io (a different path from the page) and that polling is not buffered.
  const sock = await get(base, '/socket.io/?EIO=4&transport=polling', opts);
  const sockBody = sock.body.toString();
  if (sock.status === 200 && sockBody.startsWith('0{') && sockBody.includes('"sid"')) {
    pass('socket.io: polling handshake gives a session id');
  } else {
    fail(`socket.io: status ${describe(sock)}, or no session id in the handshake`);
  }

  // A path that does not exist must 404. A catch-all that answers 200 would hide every broken link.
  const missingPage = await get(base, '/smoke-no-such-page', opts);
  if (missingPage.status === 404) pass('missing page: 404 for /smoke-no-such-page');
  else fail(`missing page: status ${describe(missingPage)} for /smoke-no-such-page, expected 404`);

  out(`${passed}/${total} checks passed`);
  return passed === total ? 0 : 1;
}

module.exports = { run };

if (require.main === module) {
  run(process.env).then((code) => process.exit(code), (err) => {
    process.stderr.write(`smoke test crashed: ${err.stack || err}\n`);
    process.exit(1);
  });
}
