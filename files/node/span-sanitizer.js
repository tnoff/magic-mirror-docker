'use strict';

// A span processor that cleans spans as they START, before anything can export them.
//
// 1. Query strings. MagicMirror's weather module calls OpenWeatherMap with the API key in the query
//    (`...onecall?lat=..&APPID=<key>`), and the HTTP instrumentation records that whole URL as `url.full`.
//    The key then sat in Tempo and the trace archive. A URL attribute keeps its path and loses its query
//    here; the collector in tnoff/docker-apps does the same for every service, as a second line.
// 2. Bare client span names. An outgoing request is named after its method alone (`GET`), so the weather
//    call, the transit calls and anything else are indistinguishable in a trace list and in span metrics.
//    They become `GET <host>`: bounded by the number of hosts the mirror talks to, never by a path.
//
// Both rewrites use attributes the HTTP instrumentation passes when it creates the span, so onStart sees them.

const URL_ATTRIBUTES = ['url.full', 'http.url', 'http.target', 'url.query'];
const REDACTED = 'redacted';
const BARE_METHOD = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)$/;
// SpanKind.CLIENT. Compared by value so this file needs no @opentelemetry/api import.
const SPAN_KIND_CLIENT = 2;

function stripQuery(value) {
  if (typeof value !== 'string') return value;
  const at = value.indexOf('?');
  return at === -1 ? value : `${value.slice(0, at)}?${REDACTED}`;
}

class SpanSanitizer {
  onStart(span) {
    const attributes = span.attributes || {};
    for (const key of URL_ATTRIBUTES) {
      const value = attributes[key];
      if (typeof value !== 'string') continue;
      // `url.query` is the bare query, with no path to keep.
      span.setAttribute(key, key === 'url.query' ? REDACTED : stripQuery(value));
    }
    const host = attributes['server.address'] || attributes['net.peer.name'];
    if (span.kind === SPAN_KIND_CLIENT && BARE_METHOD.test(span.name) && host) {
      span.updateName(`${span.name} ${host}`);
    }
  }

  onEnd() {}

  forceFlush() {
    return Promise.resolve();
  }

  shutdown() {
    return Promise.resolve();
  }
}

module.exports = { SpanSanitizer, stripQuery };
