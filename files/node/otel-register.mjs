// MagicMirror is ES modules as of its 2027-01 conversion (js/*.mjs). otel-init.js (CommonJS, --require'd)
// starts the SDK, but require-in-the-middle only patches what is loaded through require(): an ES-module
// `import express from "express"` or `import http from "node:http"` goes untouched, so the HTTP and Express spans
// would silently disappear. This registers import-in-the-middle's hook, which the instrumentations use for the ESM
// case. It runs after otel-init.js (--require runs before --import), so the SDK already exists.
// module.register() is deprecated (DEP0205), but the hook is still the documented route for import-in-the-middle;
// the server script passes --disable-warning=DEP0205 so MagicMirror's log does not record it as an error.
import { register } from "node:module";

register("@opentelemetry/instrumentation/hook.mjs", import.meta.url);
