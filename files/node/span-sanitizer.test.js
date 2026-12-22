'use strict';
// `node --test 'files/node/*.test.js'`

const test = require('node:test');
const assert = require('node:assert');
const { SpanSanitizer, stripQuery } = require('./span-sanitizer.js');

const SECRET = 'not-a-real-key-0123456789';

// Just enough of a span for a processor: the attributes it was created with, settable, renamable.
function fakeSpan({ name = 'GET', kind = 2, attributes = {} } = {}) {
  return {
    name,
    kind,
    attributes: { ...attributes },
    setAttribute(key, value) { this.attributes[key] = value; },
    updateName(next) { this.name = next; },
  };
}

test('a URL keeps its path and loses its query', () => {
  assert.strictEqual(stripQuery('https://api.example.test/data/3.0/onecall?lat=1&APPID=x'), 'https://api.example.test/data/3.0/onecall?redacted');
  assert.strictEqual(stripQuery('/search?q=x'), '/search?redacted');
});

test('a URL with no query is left alone', () => {
  assert.strictEqual(stripQuery('https://api.example.test/status'), 'https://api.example.test/status');
});

test('a value that is not a string is left alone', () => {
  assert.strictEqual(stripQuery(undefined), undefined);
  assert.strictEqual(stripQuery(200), 200);
});

test('every URL attribute is stripped and the secret is nowhere in the span', () => {
  const span = fakeSpan({
    attributes: {
      'url.full': `https://api.example.test/onecall?APPID=${SECRET}`,
      'http.url': `https://api.example.test/onecall?APPID=${SECRET}`,
      'http.target': `/search?token=${SECRET}`,
      'url.query': `APPID=${SECRET}`,
    },
  });
  new SpanSanitizer().onStart(span);
  assert.strictEqual(span.attributes['url.full'], 'https://api.example.test/onecall?redacted');
  assert.strictEqual(span.attributes['http.target'], '/search?redacted');
  assert.strictEqual(span.attributes['url.query'], 'redacted');
  assert.ok(!JSON.stringify(span).includes(SECRET));
});

test('a bare client GET is named after its host', () => {
  const span = fakeSpan({ attributes: { 'server.address': 'api.openweathermap.org' } });
  new SpanSanitizer().onStart(span);
  assert.strictEqual(span.name, 'GET api.openweathermap.org');
});

test('the older peer-name attribute names the span when there is no server address', () => {
  const span = fakeSpan({ name: 'POST', attributes: { 'net.peer.name': 'api.example.test' } });
  new SpanSanitizer().onStart(span);
  assert.strictEqual(span.name, 'POST api.example.test');
});

test('a client span that already has a name is not renamed', () => {
  const span = fakeSpan({ name: 'bart.alerts', attributes: { 'server.address': 'api.bart.gov' } });
  new SpanSanitizer().onStart(span);
  assert.strictEqual(span.name, 'bart.alerts');
});

test('a server span is never renamed, even with a bare method name', () => {
  const span = fakeSpan({ kind: 1, attributes: { 'server.address': 'mirror.example.test' } });
  new SpanSanitizer().onStart(span);
  assert.strictEqual(span.name, 'GET');
});

test('a client span with no host keeps its bare name', () => {
  const span = fakeSpan();
  new SpanSanitizer().onStart(span);
  assert.strictEqual(span.name, 'GET');
});

test('flush and shutdown resolve', async () => {
  const processor = new SpanSanitizer();
  await processor.forceFlush();
  await processor.shutdown();
});
