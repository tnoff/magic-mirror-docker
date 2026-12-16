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

1. **OTel preload** — `sed -i 's|node ./serveronly|node --require ./otel-init.js serveronly|'`
   on `package.json`'s `server` script. This is how the OTel SDK gets
   loaded before any MagicMirror code runs.
2. **`/health` endpoint** — `sed` inserts an Express route after the
   `/env` handler in `js/server.js`, returning `{"status":"ok"}`. The
   `HEALTHCHECK` in the Dockerfile depends on this — don't remove it.
3. **Drop the upstream `postinstall`** — a Node one-liner deletes
   `scripts.postinstall` from `package.json`. Upstream's postinstall
   shells out to `git clean`, which fails inside the image (no `.git`).

If you bump `MAGICMIRROR_REF` and either patch stops matching, the build
fails loudly — `sed` exits 0 even when no replacement happens, so check
the diff if `--require ./otel-init.js` doesn't appear in the final
image.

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
- Tests: `node --test 'smoke/*.test.js'` (a fake MagicMirror on localhost, one failure mode per test).

## File permissions on mounted volumes

Mounts at `/opt/mirror/env/` must be readable by UID 1000. On the host:

```bash
chmod 644 /path/to/config.js
chmod 755 /path/to/custom-startup.sh   # if used
```

Otherwise the container starts but `envsubst` fails opening the file
and the symptom looks like "MagicMirror won't load my config".
