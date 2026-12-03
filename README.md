# Magic Mirror Docker

Dockerized [MagicMirror](https://github.com/MagicMirrorOrg/MagicMirror) installation with OpenTelemetry instrumentation.

## Features

- **MagicMirror Core**: Upstream MagicMirror at a Renovate-pinned commit
- **Custom Modules**: Pre-installed with MMM-BartTimes and MMM-Wallpaper
- **OpenTelemetry Integration**: Automatic instrumentation with OTLP trace export
- **Environment Variable Support**: Config files processed with `envsubst` for easy environment-based configuration
- **Custom Startup Scripts**: Support for custom initialization logic
- **Security**: Runs as non-root user (UID 1000)
- **Health Check**: Built-in `/health` endpoint with Docker `HEALTHCHECK` configured

## Usage

### Basic Example

```bash
docker run -d \
  -v /path/to/config.js:/opt/mirror/env/config.js:ro \
  -p 8080:8080 \
  your-registry/magic-mirror:latest
```

### With OpenTelemetry Configuration

```bash
docker run -d \
  -v /path/to/config.js:/opt/mirror/env/config.js:ro \
  -e OTEL_EXPORTER_OTLP_ENDPOINT=http://your-collector:4318 \
  -e OTEL_SERVICE_NAME=magic-mirror \
  -p 8080:8080 \
  your-registry/magic-mirror:latest
```

### With Custom Startup Script

```bash
docker run -d \
  -v /path/to/config.js:/opt/mirror/env/config.js:ro \
  -v /path/to/custom-startup.sh:/opt/mirror/env/custom-startup.sh:ro \
  -p 8080:8080 \
  your-registry/magic-mirror:latest
```

## Configuration

### Required Mount

Your MagicMirror `config.js` file must be mounted at `/opt/mirror/env/config.js`.

**Important**: The container runs as user `node` (UID 1000, GID 1000). Ensure mounted files are readable by UID 1000:

```bash
# On the host
chmod 644 /path/to/config.js
```

### Environment Variable Substitution

The config file is processed with `envsubst` at startup, allowing you to use environment variables:

```javascript
// In your config.js
var config = {
    address: "${MIRROR_ADDRESS}",
    port: ${MIRROR_PORT},
    // ... rest of config
}
```

Then pass the variables at runtime:

```bash
docker run -e MIRROR_ADDRESS=0.0.0.0 -e MIRROR_PORT=8080 ...
```

### Custom Startup Script (Optional)

Place a custom bash script at `/opt/mirror/env/custom-startup.sh` to run additional initialization before MagicMirror starts:

```bash
#!/bin/bash
# Your custom initialization
echo "Running custom startup tasks..."
```

Ensure the script is readable:

```bash
chmod 755 /path/to/custom-startup.sh
```

## Health Check

The container exposes a `/health` endpoint on port 8080 that returns `{"status":"ok"}` once the MagicMirror Express server is running. Docker's `HEALTHCHECK` polls this endpoint automatically:

- **Interval**: 30s
- **Timeout**: 10s
- **Start period**: 60s (grace period for server startup)
- **Retries**: 3

You can also query it manually:

```bash
curl http://localhost:8080/health
```

## Smoke test

`smoke/mirror-smoke.js` (Node standard library only, installed in the image as `mirror-smoke`) asks a
running mirror what a browser would: `/health`, the index page, `/js/main.js` and `/css/main.css`, `/config/`,
the socket.io polling handshake, and a 404 for a page that does not exist. It prints `PASS` or `FAIL` per
check and exits 0 or 1. It only reads.

```bash
SMOKE_BASE_URL=https://tyler-north.com/mirror/dublin \
SMOKE_EXPECT_BASEPATH=/mirror/dublin/ \
SMOKE_EXPECT_MODULES=clock,weather,MMM-BartTimes \
  node smoke/mirror-smoke.js
```

| Variable | Purpose |
|---|---|
| `SMOKE_BASE_URL` | The site root with no trailing slash. Required. |
| `SMOKE_EXPECT_BASEPATH` | What `/config/` must report as `basePath`. The same value in the cluster and on the public url; it is the check that `basePath` in the ConfigMap matches the Ingress path. |
| `SMOKE_EXPECT_MODULES` | Comma separated module names `/config/` must list. |
| `SMOKE_TRIES`, `SMOKE_TIMEOUT` | Attempts per request (3) and seconds per attempt (15). |

`/config/` is also checked for secrets: MagicMirror serves any `SECRET_*` environment variable as
`**SECRET_NAME**` and puts the value back server side, so a bare `SECRET_NAME` there is a value about to be
sent to every browser. It does **not** tell whether weather or the transit board has data: that comes from
third-party APIs through the module node helpers over a websocket.

It runs in two places, so a failure says which side of the ingress is broken:

- **In the cluster**: a CronJob per site in
  [`tnoff/docker-apps`](https://github.com/tnoff/docker-apps/tree/main/apps/mirror) runs it with this image
  against the site's Service every 15 minutes, and once after each deploy. A pod cannot reach the public url
  (ingress-nginx needs PROXY protocol and kube-proxy skips the load balancer), so this covers the mirror but
  not DNS or the ingress.
- **From GitHub**: `.github/workflows/smoke-public.yml` runs it every 15 minutes against each of
  `https://tyler-north.com/mirror/{dublin,concord,sanjose}`. That walks the whole public path, including the
  ingress rewrite that strips the `/mirror/<site>` prefix. It is started by a `workflow_dispatch` from the `smoke-public-dispatch` CronJob in the cluster (docker-apps `monitoring/public-probe-dispatcher`), because GitHub runs `schedule:` triggers only a few times a day (tnoff/docker-apps#1773); the workflow's own `schedule:` is a backup. If the dispatcher stops, `Public Probe Dispatch Stale` fires in `#smoke-tests`.

Failures post to `#smoke-tests` in Discord. If the public probe fails and the in-cluster one passes, look in
front of the mirror (the ingress rewrite, DNS, the load balancer).

## OpenTelemetry Configuration

The container includes OpenTelemetry auto-instrumentation. Configure using standard OpenTelemetry environment variables:

- `OTEL_EXPORTER_OTLP_ENDPOINT`: OTLP collector endpoint (default: http://localhost:4318)
- `OTEL_SERVICE_NAME`: Service name for traces (default: auto-detected)
- `OTEL_EXPORTER_OTLP_HEADERS`: Additional headers for OTLP export
- See [OpenTelemetry documentation](https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/) for full configuration options

Two things are tuned in-image rather than by env var: requests to `/health` are not traced (it is a probe endpoint, and tracing it drowned out real traffic), and `@opentelemetry/instrumentation-router` is disabled because it duplicates every span `@opentelemetry/instrumentation-express` already emits. See [DEVELOPMENT.md](https://github.com/tnoff/magic-mirror-docker/blob/main/docs/DEVELOPMENT.md#modifying-opentelemetry-instrumentation).

## Building

```bash
docker build -t magic-mirror .
```

See [DEVELOPMENT.md](https://github.com/tnoff/magic-mirror-docker/blob/main/docs/DEVELOPMENT.md) for pinned refs, CI and release.

## Included MagicMirror Modules

- **[MMM-BartTimes](https://github.com/tnoff/MMM-BartTimes)**: Display BART transit times (fetched at build time at a Renovate-pinned commit, `ARG MMM_BARTTIMES_REF`)
- **[MMM-Wallpaper](https://github.com/kolbyjack/MMM-Wallpaper)**: Background image slideshow

## Deployment

CI pushes the image to OCIR (`linux/arm64`) tagged `:<short-sha>` and `:latest`
and sends a `repository_dispatch` (`bump_source: magic-mirror`) to
`tnoff/docker-apps`. Its `bump-image-pin.yml` opens one PR that rewrites the
pin for every site under
[`apps/mirror/`](https://github.com/tnoff/docker-apps/tree/main/apps/mirror)
(dublin, concord, sanjose). Each site mounts its own `mirror-config` ConfigMap
at `/opt/mirror/env/`; API keys (`mirror-openweather-key`, `mirror-bart-key`)
are terraform-managed Secrets passed in as environment variables.

## License

See [LICENSE](LICENSE) file.
