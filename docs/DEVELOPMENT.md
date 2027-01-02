# Development

Build, test, and CI for this Docker image. End-user documentation
(mounting config, env vars, ports) lives in [README.md](README.md); for
agent-facing internals see [AGENTS.md](AGENTS.md).

## Prerequisites

- Docker with `buildx` (CI builds `linux/arm64`, the cluster architecture)

## Building locally

```bash
docker build -t magic-mirror .
```

Build for the cluster architecture (what CI pushes):

```bash
docker buildx build --platform linux/arm64 .
```

Override a pinned upstream ref (the `# renovate:` comments in the
Dockerfile mark these for Renovate to bump):

```bash
docker build --build-arg MAGICMIRROR_REF=master -t magic-mirror:dev .
```

## Running locally

```bash
docker run --rm \
  -v "$PWD/example-config.js:/opt/mirror/env/config.js:ro" \
  -p 8080:8080 \
  magic-mirror
```

Then `curl http://localhost:8080/health` should return
`{"status":"ok"}` once the container is up.

## CI/CD

CI is GitHub Actions. Three files in `.github/workflows/` carry the pipeline, plus the public smoke probe and the
fleet failure notifier. Shared logic comes from `tnoff/github-workflows`, SHA-pinned and kept current by Renovate.

**`ci.yml`** runs on pull requests. `CI result` is the one context the branch ruleset requires.

| Job | What it does |
|---|---|
| `Detect what changed` | Decides which of the others a PR needs, from the files it changes |
| `Secrets, smoke tests and workflow contracts` | Secret scan (always), `node --test 'smoke/*.test.js'` (when `smoke/` or `.github/` changed), the workflow contracts check (when `.github/` changed) |
| `Build and scan image` | `docker-build-check.yml`: builds the Dockerfile and scans the image. Only when the Dockerfile, `files/` or `smoke/` changed. Pushes nothing |
| `Bump version` | On `renovate/dev-*` PRs: bumps `VERSION` and writes a changelog fragment |

**`cd.yml`** runs on every push to `main`, and one run does what that push needs:

* `Release` mirrors the repo to its GitLab copy on every push. When `VERSION` changed it also folds the changelog
  fragments, tags the commit and creates the GitHub release, all in the one run.
* `Push image` and `Trigger docker-apps bump` run only when `VERSION` changed **and** the Dockerfile, `files/` or
  `smoke/` changed: they build and push the image (`:<short-sha>` and `:latest`, to OCIR, logging in with a
  short-lived token from the job's GitHub OIDC identity), then send `repository_dispatch` (`bump_source:
  magic-mirror`) to `docker-apps`, whose `bump-image-pin.yml` opens the PR that bumps the pin at every
  `apps/mirror/<site>`. So an image change that does not bump `VERSION` ships nothing until the next bump.
* `Publish TechDocs` publishes this site to Backstage when `docs/`, `mkdocs.yml`, `catalog-info.yaml` or the root
  README changed.

**`scheduled.yml`** runs weekly, and by hand from the Actions tab: Renovate and stale-branch pruning. A manual run
does Renovate only, unless you tick branch cleanup.

**`smoke-public.yml`** runs the smoke test every 15 minutes against each public mirror url (dispatched from the
cluster; its `schedule:` is a backup). Failures go to `#smoke-tests`. It is deliberately its own file.

Renovate's code updates (the pinned MagicMirror and module refs, the base image, npm packages) go on `renovate/dev-`
branches, which bump `VERSION`. Everything that is not code (action and workflow pins) is one grouped PR with no
bump, so it never releases.

`VERSION` is the single source of truth: bump it and add a changelog fragment, and CI tags the commit and pushes
the new image. Don't tag manually.

## Updating MagicMirror or modules

Three upstream refs are pinned in the Dockerfile via `ARG` + `# renovate`
comments:

| ARG | Source |
|---|---|
| `MAGICMIRROR_REF` | `MagicMirrorOrg/MagicMirror` (GitHub) |
| `MMM_BARTTIMES_REF` | `tnoff/MMM-BartTimes` (GitHub) |
| `MMM_WALLPAPER_REF` | `kolbyjack/MMM-Wallpaper` (GitHub) |

Renovate watches each via the `# renovate: datasource=git-refs …`
comments above the ARG line and opens PRs to bump the SHA. Don't edit
the comments — Renovate parses them and silent breakage there means
silent staleness.

To add a new module, add another `ARG`, ADD, and `npm install` block in
the Dockerfile mirroring the existing pattern, and a matching
`# renovate:` annotation if the module lives in a git repo Renovate can
poll.

## Modifying OpenTelemetry instrumentation

`files/node/otel-init.js` is preloaded via Node's `--require` flag (the
Dockerfile patches `package.json` to add it). MagicMirror is ES modules, so
`files/node/otel-register.mjs` is also loaded with `--import`: it registers
import-in-the-middle's hook, without which only bare, unrouted `GET` spans
come out (the SDK patches `require()`d modules only). The OTLP *exporter* is
configured entirely via standard OTEL env vars
(`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`, …) — nothing to
edit in the image for that.

The *instrumentation set* does carry two deliberate departures from the
`getNodeAutoInstrumentations()` default. Both exist because the default
made this image the single largest source of spans in the cluster:

- **`@opentelemetry/instrumentation-router` is disabled.** MagicMirror's
  server is Express 5, which routes through the standalone `router`
  package. The auto set ships an instrumentation for both, and each
  traces the same middleware chain independently — every request
  produced two parallel sets of `middleware - *` / `request handler - *`
  spans describing the identical call, one tagged `express.*` and one
  tagged `router.*`. Disabling the router one halves the per-request span
  count and loses nothing.

  Do **not** disable `instrumentation-express` as well. It is what names
  the server span after the matched route; without it the span degrades
  from `GET /` to a bare `GET`.

- **`/health` is not traced**, via `ignoreIncomingRequestHook` on
  `instrumentation-http`. The endpoint is hit by the kubelet's readiness
  (10s) and liveness (30s) probes and by nothing else, at roughly 166
  probes per real page view. Skipping the request at the HTTP layer
  suppresses the whole subtree, not just the server span:
  `instrumentation-express` only creates middleware spans inside an
  active HTTP span, so with no span to parent them it emits nothing and
  leaves no orphans behind.

To re-check either claim after a dependency bump, count the spans a
request actually produces — point `OTEL_EXPORTER_OTLP_ENDPOINT` at a
local listener and hit `/health` and `/`. As of the versions in
`files/node/package.json`, `/health` yields 0 spans and `/` yields 4.
