# AGENTS.md

Guidance for AI coding agents working in this repository. For end-user
usage (mounting config, env vars, ports) see [README.md](README.md); for
build, run, and CI see [DEVELOPMENT.md](DEVELOPMENT.md).

## What this repo is

A single-Dockerfile build that bundles [MagicMirror²](https://github.com/MagicMirrorOrg/MagicMirror)
with two third-party modules and an OpenTelemetry preload, then ships
the result to OCIR (`linux/arm64`; the cluster is ARM64).

Image surface:

- `/opt/mirror/MagicMirror/` — upstream MagicMirror, untouched except
  for the OTel preload patch
- `/opt/mirror/MagicMirror/modules/MMM-BartTimes/` —
  `tnoff/MMM-BartTimes` at the pinned commit
- `/opt/mirror/MagicMirror/modules/MMM-Wallpaper/` —
  `kolbyjack/MMM-Wallpaper` at the pinned commit
- `/opt/mirror/env/` — the **mount point** for the user's
  `config.js` and optional `custom-startup.sh`
- `/opt/mirror/startup.sh` — runs `envsubst` over the mounted
  `config.js`, optionally execs `custom-startup.sh`, then launches the
  server

Container runs as `node` (UID 1000, GID 1000).

## Non-obvious internals

### Three Dockerfile patches to MagicMirror

The Dockerfile rewrites MagicMirror in place after the upstream tarball
is extracted:

1. **OTel preload** — `sed` rewrites `package.json`'s `server` script
   (`node ./serveronly/index.mjs`) to add `--require ./otel-init.js` and
   `--import ./otel-register.mjs`. This is how the OTel SDK gets loaded
   before any MagicMirror code runs, and the import hook is what makes the
   SDK see MagicMirror's ES modules.
2. **`/health` endpoint** — `sed` inserts an Express route after the
   `/env` handler in `js/server.mjs`, returning `{"status":"ok"}`. The
   `HEALTHCHECK` in the Dockerfile depends on this — don't remove it.
3. **Drop the upstream `postinstall`** — a Node one-liner deletes
   `scripts.postinstall` from `package.json`. Upstream's postinstall
   shells out to `git clean`, which fails inside the image (no `.git`).

If you bump `MAGICMIRROR_REF` and either patch stops matching, the build
fails: each `sed` is followed by a `grep -q` that checks it landed (`sed`
itself exits 0 when nothing matches, which once let an upstream rename drop
the OTel preload from a green build). The 2027-01 ES-module conversion
renamed `js/server.js` to `.mjs` and changed the `server` script.

### Span sanitizer (`files/node/span-sanitizer.js`)

A span processor, listed ahead of the batch exporter in `otel-init.js`, that rewrites spans as they start:

- **Query strings are stripped** from `url.full`, `http.url`, `http.target` and `url.query` (`?redacted`, path kept).
  The weather module calls OpenWeatherMap with `APPID=<key>` in the query, and the HTTP instrumentation records the
  whole URL; before this the key was stored in Tempo and the trace archive. The collector in `tnoff/docker-apps`
  strips the same attributes for every service, as a second line, so keep both.
- **A bare client span name (`GET`) becomes `GET <host>`**, from `server.address`. Bounded by the hosts the mirror
  talks to, never by a path. Spans a module names itself (`bart.alerts`) are left alone, and server spans are
  never renamed.

`otel-init.js` also turns off the socket.io, dns and net instrumentations: socket.io is the server pushing module
updates to the browser (a PRODUCER `send /<module>` span every ~30s), dns and net add `dns.lookup`, `tcp.connect`
and `tls.connect` under every outgoing call. Tests: `node --test 'files/node/*.test.js'` (plain Node, no install).

### `envsubst` runs at container start, not build

`config.js` is processed by `envsubst` from `gettext` every time the
container starts (`files/startup.sh`). Environment variables in the
mounted config are substituted then copied to MagicMirror's expected
location. This is why the user has to pass them via `-e` on `docker
run`, not bake them in.

### Renovate-driven SHA pinning

All three upstream refs are pinned by commit SHA via `ARG`s annotated
with `# renovate: datasource=git-refs …`. Renovate opens PRs to bump
them (`MMM_BARTTIMES_REF` tracks `main` of `tnoff/MMM-BartTimes`; the module
is fetched as a tarball of that commit, not cloned). Don't replace the SHAs with branch names — `master` would
re-pull on every cache miss and silently break reproducibility.

### The smoke test is part of the image

`smoke/mirror-smoke.js` is `COPY`'d to `/usr/local/bin/mirror-smoke` and the smoke CronJobs in `docker-apps`
(`apps/mirror/<site>/smoke-cronjob.yaml`) run the image's own copy, so a pin bump for the image is a bump for
its test and the post-deploy Job re-runs on every image bump. Consequences:

- It must stay **Node standard library only**: it runs in the image (no `npm install` for it) and on a
  GitHub runner (`smoke-public.yml`, no install step).
- `smoke/*` is in the image-input filter in `ci.yml` and `cd.yml` (keep the two identical): a script change is
  checked as an image build on the PR, and ships a new image, moving every site's pin, when it merges with a
  `VERSION` bump.
- It does not follow redirects, on purpose: a redirect from nginx names the public host, which a pod cannot
  reach, so following one would turn a routing fault into a timeout.
- The `SECRET_` check mirrors how MagicMirror redacts `/config/` (`**SECRET_NAME**`). If the redaction
  convention changes upstream, that check has to change with it.
- Every request carries the user agent `tnoff-smoke/mirror`; the collector tags those server spans `traffic=smoke` (a span
  attribute in Tempo, not a metric label), so probes can be told apart from the screens. Keep that user agent.
- Tests: `node --test 'smoke/*.test.js'` (a fake MagicMirror on localhost, one failure mode per test).

## Observability

`telemetry.yaml` declares what the image emits, written by hand (MagicMirror is Node, so the otel-contract pytest
plugin has nothing to run): the Express SERVER spans, the CLIENT spans for OpenWeatherMap, Bing and BART, and the
socket.io PRODUCER spans. Update it with any change to a span, and when the sanitizer or `otel-init.js` change what is
emitted.

`observability/` is what Flux applies to Grafana (a folder, one dashboard and five alert rules). **One image runs as
three Deployments** (concord, dublin, sanjose), so they are one service, `magic-mirror`, told apart by the resource
attribute `mirror.site` (`OTEL_RESOURCE_ATTRIBUTES` in each Deployment), which the collector keeps as the span-metrics
label `mirror_site` and keys its series on (`tnoff/docker-apps#2543`; without it the three copies' series merge into
one group labelled with whichever pod reported first). The dashboard has a `site` selector for that label, and each
mirror has its own spans-absent rule, because the other two would hide a dead third. A new copy needs its own rule and
an `ingress mirror-<name>` entry under `external_spans` in `observability/lint.yaml` (the collector names the edge span
from the path, in `monitoring/collector/config.yaml` of `tnoff/docker-apps`).

The dashboard and the rules were printed by `observability-lint generate-dashboard --kind web` and `generate-rules` and
are edited like any file: nothing regenerates them. The site selector and the per-site rules are hand edits on top of
the generator's output (it has no per-label option), and the dashboard has no logs panel because nothing ships the
mirrors' stdout to Loki. CI runs `observability-lint check .` against `telemetry.yaml` and a `kubectl kustomize` render
when `observability/` or `telemetry.yaml` changes. This is not part of the image, so such a PR has no VERSION bump and
no changelog fragment.

## File permissions on mounted volumes

Mounts at `/opt/mirror/env/` must be readable by UID 1000. On the host:

```bash
chmod 644 /path/to/config.js
chmod 755 /path/to/custom-startup.sh   # if used
```

Otherwise the container starts but `envsubst` fails opening the file
and the symptom looks like "MagicMirror won't load my config".
