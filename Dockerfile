# -slim, not the full node image. The full variant carries ~950 MB of build
# toolchain (a 588 MB apt layer among others) that nothing here needs: the
# runtime is `node serveronly`, and the only build-time package required is
# gettext, installed below. Measured on amd64: 2.13 GB -> 1.18 GB, a 45% cut,
# with the image verified at parity -- same node v25.9.0, envsubst present,
# identical 658 node_modules packages, both source patches applied.
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214

# Setup basics
# Update to latest for security fixes
RUN apt-get update && \
    apt-get install -y gettext && \
    apt-get upgrade -y --no-install-recommends && \
    rm -rf /var/lib/apt/lists/*

# renovate: datasource=git-refs depName=MagicMirror packageName=https://github.com/MagicMirrorOrg/MagicMirror currentValue=master
ARG MAGICMIRROR_REF=91d1d4b1102e70c7e3d0051496a1bf480df41452
# MMM-BartTimes flipped to GitHub-canonical; the GitLab copy is frozen at this
# very SHA, so a git-refs datasource pointed there would report "up to date"
# forever and this pin would silently stop moving. Same archive byte-for-byte
# (74538 bytes, 25 entries) -- verified 2026-08-27.
# renovate: datasource=git-refs depName=MMM-BartTimes packageName=https://github.com/tnoff/MMM-BartTimes currentValue=main
ARG MMM_BARTTIMES_REF=de25948aee3760114b187ea0fa1200f45044e328
# renovate: datasource=git-refs depName=MMM-Wallpaper packageName=https://github.com/kolbyjack/MMM-Wallpaper currentValue=master
ARG MMM_WALLPAPER_REF=1b8c182e7216db8f68371f1e931648277f0aa6a8

# Setup mirror
RUN mkdir -p /opt/mirror/MagicMirror
ADD https://github.com/MagicMirrorOrg/MagicMirror/archive/${MAGICMIRROR_REF}.tar.gz /tmp/magicmirror.tgz
RUN tar -xzf /tmp/magicmirror.tgz -C /opt/mirror/MagicMirror --strip-components=1 \
 && rm /tmp/magicmirror.tgz
RUN chown -R node:node /opt/mirror
COPY files/node/otel-init.js /opt/mirror/MagicMirror/
COPY files/node/span-sanitizer.js /opt/mirror/MagicMirror/
COPY files/node/otel-register.mjs /opt/mirror/MagicMirror/
COPY files/startup.sh /opt/mirror
RUN chmod +x /opt/mirror/startup.sh

USER node

RUN mkdir -p /opt/mirror/MagicMirror/modules/MMM-BartTimes \
             /opt/mirror/MagicMirror/modules/MMM-Wallpaper
ADD --chown=node:node https://github.com/tnoff/MMM-BartTimes/archive/${MMM_BARTTIMES_REF}.tar.gz /tmp/bart.tgz
RUN tar -xzf /tmp/bart.tgz -C /opt/mirror/MagicMirror/modules/MMM-BartTimes --strip-components=1 \
 && rm /tmp/bart.tgz
ADD --chown=node:node https://github.com/kolbyjack/MMM-Wallpaper/archive/${MMM_WALLPAPER_REF}.tar.gz /tmp/wallpaper.tgz
RUN tar -xzf /tmp/wallpaper.tgz -C /opt/mirror/MagicMirror/modules/MMM-Wallpaper --strip-components=1 \
 && rm /tmp/wallpaper.tgz

# Add in instrumentation files
# sed exits 0 when its pattern matches nothing, so each patch is followed by a grep that fails the build if it did
# not land. Without that, an upstream rename silently drops the patch: MagicMirror moved to ES modules
# (js/server.js became js/server.mjs, the server script became `node ./serveronly/index.mjs`) and the OTel preload
# would have vanished from a green build.
RUN sed -i.bak 's|"server": "node ./serveronly/index.mjs"|"server": "node --disable-warning=DEP0205 --require ./otel-init.js --import ./otel-register.mjs ./serveronly/index.mjs"|' /opt/mirror/MagicMirror/package.json \
 && grep -q -- '--require ./otel-init.js' /opt/mirror/MagicMirror/package.json
RUN sed -i '/app\.get("\/env".*getEnvVars/a\    app.get("/health", (req, res) => res.json({ status: "ok" }));' /opt/mirror/MagicMirror/js/server.mjs \
 && grep -q 'app.get("/health"' /opt/mirror/MagicMirror/js/server.mjs
# Strip MagicMirror's postinstall (it shells out to `git clean`, which has nothing to do without a .git dir)
RUN node -e 'const fs=require("fs"),p="/opt/mirror/MagicMirror/package.json",j=JSON.parse(fs.readFileSync(p));delete j.scripts.postinstall;fs.writeFileSync(p,JSON.stringify(j,null,2));'
# Run install on custom modules
WORKDIR /opt/mirror/MagicMirror/modules/MMM-BartTimes
# --omit=dev: the module's devDependencies are its test-only OpenTelemetry SDK
# (~18MB), which nothing at runtime imports — the SDK the module's spans
# actually report through is the one installed below from files/node.
RUN npm install --omit=dev
# markdown-it 14.3.2 (CVE-2026-111758) sits under jsdoc, a tooling dependency of
# gtfs-realtime-bindings; the fix is an in-range patch bump. Same reasoning as the main
# tree below: audit fix never crosses a major, and || true covers anything unfixable.
RUN npm audit fix --omit=dev || true
WORKDIR /opt/mirror/MagicMirror/modules/MMM-Wallpaper
RUN npm install

# Run final install
WORKDIR /opt/mirror/MagicMirror
# --omit=dev on both installs below: upstream's devDependencies are its test
# toolchain (vitest and vite, among others), which `node serveronly` never loads.
# Left in, they are image weight and scanner findings (vite CRITICAL, 2026-12-29).
# OTel instrumentation deps are declared (and Renovate-bumped) in
# files/node/package.json. COPY it in and install exactly those versions so a
# bump changes a real, COPY'd build input — invalidating this layer and
# producing a new image digest — instead of editing a file the build never
# reads (which left every rebuild byte-identical, collapsing all tags onto one
# manifest digest). Installed into MagicMirror's tree because otel-init.js is
# --require'd from this WORKDIR.
COPY --chown=node:node files/node/package.json /opt/mirror/MagicMirror/otel-deps.json
RUN OTEL_PKGS="$(node -e 'const d=require("./otel-deps.json").dependencies; process.stdout.write(Object.keys(d).map(k=>k+"@"+d[k]).join(" "))')" \
 && npm install --save --omit=dev --omit=optional $OTEL_PKGS \
 && rm otel-deps.json
# --omit=optional: upstream lists electron as an optionalDependency. This image runs
# `node serveronly` (no Electron window), so it is image weight and a scanner finding
# (CVE-2026-115570, plus a second copy of undici it pulls in).
RUN npm install --omit=dev --omit=optional
# Upstream's package-lock.json pins versions that its own ranges already allow fixes for
# (cross-spawn 7.0.6 via eslint, body-parser, engine.io, ws; cross-spawn was CRITICAL on
# 2026-12-31 and upstream master still pinned it). `npm audit fix` moves only the flagged
# packages to the newest in-range fix, never across a major, so the tree stays what
# upstream tested. What it cannot fix (domutils, behind html-to-text) is left as is; the
# `|| true` is for that: audit fix exits non-zero while anything unfixable remains.
RUN npm audit fix --omit=dev --omit=optional || true

# Create env directory for mounted config (will be a mount point)
RUN mkdir -p /opt/mirror/env

# The smoke test, run from the smoke CronJobs in tnoff/docker-apps (apps/mirror/<site>/smoke-cronjob.yaml)
# and from .github/workflows/smoke-public.yml. Node standard library only, so it needs no install step;
# a change to it is a change to the image, so the production pin moves and the post-deploy run uses it.
COPY --chmod=0755 smoke/mirror-smoke.js /usr/local/bin/mirror-smoke

HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
  CMD node -e "require('http').get('http://localhost:8080/health', (r) => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["bash", "/opt/mirror/startup.sh"]
