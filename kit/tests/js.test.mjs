// Open Plugin Analytics: tests for the JavaScript client.
// Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.
//
// Loads kit/js/opa.js the way a web view does, as a classic script with no module system, into a fresh
// context that has a storage stub and a fetch stub. Every batch is checked against the schema.
//
//   node --test kit/tests/js.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
import { after, before, test } from 'node:test';
import { makeValidators, repoRoot, startCatcher } from './catcher.mjs';

const source = fs.readFileSync(path.join(repoRoot, 'kit/js/opa.js'), 'utf8');
const validate = makeValidators().batch;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fast = { firstSendSeconds: 0.05, intervalSeconds: 0.4, writeDelayMs: 10, heartbeatSeconds: 0.05, connectTimeoutMs: 1000 };

function makeStorage() {
  const map = new Map();

  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
  };
}

/** A fetch that records every request, checks it against the schema and answers with `status`. */
function makeFetch(status = 202) {
  const calls = [];

  const fetch = async (url, init) => {
    const json = JSON.parse(init.body);
    const valid = validate(json) === true;

    calls.push({ url, init, json, valid, errors: valid ? [] : validate.errors.map((e) => `${e.instancePath} ${e.message}`) });

    if (fetch.delay > 0) {
      await sleep(fetch.delay);
    }

    if (fetch.status === 0) {
      throw new TypeError('network down');
    }

    return { status: fetch.status };
  };

  fetch.status = status;
  fetch.delay = 0;
  fetch.calls = calls;
  fetch.events = () => calls.flatMap((c) => c.json.events);
  fetch.names = () => fetch.events().map((e) => e.event);

  return fetch;
}

/** One page: a fresh global, the script run in it, and a way to end the page without a clean exit. */
function loadPage({ storage, fetch, globals = {}, clock = { offset: 0 } }) {
  const handles = new Set();
  const listeners = {};

  class PageDate extends Date {
    constructor(...args) {
      if (args.length === 0) { super(Date.now() + clock.offset); } else { super(...args); }
    }

    static now() { return Date.now() + clock.offset; }
  }

  const context = vm.createContext({
    localStorage: storage,
    fetch,
    crypto: webcrypto,
    AbortController,
    Date: PageDate,
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32', doNotTrack: null },
    document: {
      visibilityState: 'visible',
      addEventListener: (name, fn) => { listeners[name] = fn; },
      removeEventListener: (name) => { delete listeners[name]; },
    },
    addEventListener: (name, fn) => { listeners[name] = fn; },
    removeEventListener: (name) => { delete listeners[name]; },
    setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); handles.add(h); return h; },
    setInterval: (fn, ms) => { const h = setInterval(fn, ms); handles.add(h); return h; },
    clearTimeout: (h) => { clearTimeout(h); handles.delete(h); },
    clearInterval: (h) => { clearInterval(h); handles.delete(h); },
    ...globals,
  });

  vm.runInContext(source, context, { filename: 'opa.js' });

  return {
    OPA: context.OPA,
    context,
    fire: (name) => listeners[name] && listeners[name](),
    kill: () => { for (const h of handles) { clearTimeout(h); clearInterval(h); } handles.clear(); },
  };
}

const pages = [];

function start(overrides = {}, page = {}) {
  const storage = page.storage || makeStorage();
  const fetch = page.fetch || makeFetch();
  const loaded = loadPage({ storage, fetch, globals: page.globals, clock: page.clock });

  const client = loaded.OPA.create({
    product: 'example-mixer-panel',
    developer: 'example-audio',
    remote: loaded.OPA.remote('https://stats.example.com/in'),
    version: '0.5.2',
    consentModel: 'notice',
    host: 'Example DAW',
    hostVersion: '3.1.2',
    timing: fast,
    waitForInteraction: false,   // most tests are about what happens after the first use; the tests of the wait set it
    ...overrides,
  });

  pages.push(loaded);
  return { client, storage, fetch, ...loaded };
}

after(() => pages.forEach((p) => p.kill()));

function assertAllValid(fetch) {
  for (const call of fetch.calls) {
    assert.equal(call.valid, true, `a batch did not match the schema: ${call.errors.join('; ')}\n${call.init.body}`);
    assert.ok(call.json.events.length <= 25);
    assert.ok(Buffer.byteLength(call.init.body) <= 64 * 1024);
  }
}

const queueOf = (storage) => JSON.parse(storage.getItem('opa.example-audio.example-mixer-panel.queue') || '[]').map((i) => i.e);

// -------------------------------------------------------------------------------------------------

test('the file is one classic script in ES2019, with no modules and no dependencies', () => {
  assert.ok(!/^\s*(import|export)\s/m.test(source), 'module syntax');
  assert.ok(!/\brequire\s*\(/.test(source), 'a dependency');

  // Names that arrived after ES2019.
  for (const later of ['globalThis', 'replaceAll', 'allSettled', 'matchAll', 'structuredClone', 'Object.hasOwn', '.at(']) {
    assert.ok(!source.includes(later), `${later} is newer than ES2019`);
  }

  const { OPA } = loadPage({ storage: makeStorage(), fetch: makeFetch() });
  assert.equal(typeof OPA.create, 'function', 'the script must leave OPA on the global object');
  assert.equal(OPA.specVersion, '0.1');
});

test('the syntax is no newer than ES2019', { skip: process.env.OPA_TYPESCRIPT ? false : 'set OPA_TYPESCRIPT to a typescript folder to run this check' }, () => {
  const ts = createRequire(import.meta.url)(process.env.OPA_TYPESCRIPT);
  const file = ts.createSourceFile('opa.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const K = ts.SyntaxKind;
  const tooNew = [];

  const banned = new Set([
    K.QuestionQuestionToken, K.QuestionDotToken, K.QuestionQuestionEqualsToken, K.BarBarEqualsToken, K.AmpersandAmpersandEqualsToken,
    K.BigIntLiteral, K.PrivateIdentifier, K.ClassStaticBlockDeclaration, K.ImportDeclaration, K.ExportDeclaration, K.ExportAssignment,
    K.MetaProperty, K.AwaitExpression,
  ]);

  const visit = (node) => {
    if (banned.has(node.kind) || (node.kind === K.NumericLiteral && node.getText().includes('_')) || (node.kind === K.CallExpression && node.expression.kind === K.ImportKeyword)) {
      tooNew.push(`${K[node.kind]} at line ${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
    }

    node.getChildren().forEach(visit);
  };

  visit(file);
  assert.deepEqual(tooNew, []);
  assert.deepEqual(file.parseDiagnostics.map((d) => d.messageText), []);
});

test('a full run: every helper, valid batches, add-on context, nothing of the person', async () => {
  const { client, fetch, storage, OPA } = start({
    channel: 'direct',
    labels: {
      panel: ['sounds', 'mixer'],
      control: ['gain'],
      preset: ['Glass Pad', 'Warm Keys'],
      reason: ['sample_rate_unsupported', 'network'],
      link: ['manual', 'store'],
      provider: ['own'],
      edition: ['pro'],
      mode: ['poly'],
    },
  });

  assert.equal(client.isUsable(), true);
  assert.equal(client.needsConsentPrompt(), true);
  assert.equal(client.isRecording(), true);
  assert.equal(client.remoteHost(), 'stats.example.com');
  assert.match(client.installId(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  client.opened();
  client.panelOpened('sounds');

  for (let i = 0; i < 50; i++) { client.controlChanged('gain'); }           // a burst: one travels

  client.controlChanged(OPA.own('width'), 0.75);                            // stated to be the developer's own, with a value
  client.controlChanged('Track 3: Bob vocal', NaN);                         // theirs: becomes `other`; NaN is left out
  client.presetLoaded('Glass Pad');
  client.presetLoaded('My Song 7 final FINAL');                             // theirs: no name travels
  client.presetLoadedUser();
  client.errorShown('sample_rate_unsupported');
  client.errorShown('Could not open C:\\Users\\bob\\take3.wav');           // theirs: becomes `other`
  client.linkOpened('manual');
  client.linkOpened('https://example.com/?ref=bob');                         // an address: becomes `other`
  client.perfSample(12.5, 2);
  client.perfSample(99);                                                    // inside the hour: held
  client.audioContext(48000, 512, 2);
  client.hangDetected(4);
  client.trialStarted(14);
  client.trialEnded('activated');
  client.trialEnded('because bob said so');
  client.licenseActivated('own', 'pro');
  client.licenseActivated('LICENCE-KEY-1234-5678');                         // not on the list: becomes `other`
  client.licenseDeactivated();
  client.licenseFailed('network');
  client.updateOffered('0.6.0');
  client.updateOffered('../../etc/passwd');                                 // not a version: not sent
  client.updateAccepted('0.6.0');
  client.configSnapshot({ knob_1: 0.5, oversampling: true, mode: 'poly', title: 'Bob\'s secret project', nested: { a: 1 }, list: [1], nothing: null });
  client.track('sequence_exported', { steps: 16, swing: false, name: 'bob.mid' });
  client.track('Not A Valid Name');
  client.track('bad_props', { 'Bad Key': 1, ok: 2, nan: NaN });

  await sleep(1100);
  client.panelClosed('sounds');
  client.panelClosed('mixer');                                              // never opened: nothing is sent
  client.closed();
  await client.sendNow();

  assertAllValid(fetch);
  assert.ok(fetch.calls.length >= 2, 'more than 25 events must take more than one request');
  assert.equal(client.queued(), 0);

  const first = fetch.calls[0];
  assert.equal(first.url, 'https://stats.example.com/in');
  assert.equal(first.init.method, 'POST');
  assert.equal(first.init.headers['Content-Type'], 'application/json');
  assert.equal(first.init.headers['Accept-Language'], 'en', 'the person\'s language settings must not ride along');
  assert.match(first.json.context.language, /^[a-z]{2}$/, 'two letters at most: the main language, never the list');
  assert.equal(first.init.credentials, 'omit');
  assert.equal(first.init.redirect, 'error');
  assert.equal(first.init.referrerPolicy, 'no-referrer');

  assert.deepEqual(first.json.context, {
    product: 'example-mixer-panel', kind: 'addon', version: '0.5.2', install_id: client.installId(), os: 'windows',
    language: first.json.context.language, host: 'example-daw', host_version: '3.1.2', format: 'addon', channel: 'direct',
  });

  const events = fetch.events();
  const of = (name) => events.filter((e) => e.event === name).map((e) => e.props);

  assert.deepEqual(fetch.names().slice(0, 2), ['first_run', 'launched']);
  assert.deepEqual(of('control_changed'), [{ control: 'gain' }, { control: 'width', value: 0.75 }, { control: 'other' }]);
  assert.deepEqual(of('preset_loaded'), [{ source: 'factory', preset: 'Glass Pad' }, { source: 'user' }, { source: 'user' }]);
  assert.deepEqual(of('error_shown'), [{ reason: 'sample_rate_unsupported' }, { reason: 'other' }]);
  assert.deepEqual(of('link_opened'), [{ link: 'manual' }, { link: 'other' }]);
  assert.deepEqual(of('perf_sample'), [{ cpu_pct: 12.5, xruns: 2 }]);
  assert.deepEqual(of('audio_context'), [{ sample_rate: 48000, block_size: 512, channels: 2 }]);
  assert.deepEqual(of('trial_started'), [{ days: 14 }]);
  assert.deepEqual(of('trial_ended'), [{ reason: 'activated' }, { reason: 'other' }]);
  assert.deepEqual(of('license_activated'), [{ provider: 'own', edition: 'pro' }, { provider: 'other' }]);
  assert.deepEqual(of('license_deactivated'), [undefined]);
  assert.deepEqual(of('license_failed'), [{ reason: 'network' }]);
  assert.deepEqual(of('update_offered'), [{ to: '0.6.0' }]);
  assert.deepEqual(of('update_accepted'), [{ to: '0.6.0' }]);
  assert.deepEqual(of('config_snapshot'), [{ knob_1: 0.5, oversampling: true, mode: 'poly', title: 'other' }]);
  assert.deepEqual(of('sequence_exported'), [{ steps: 16, swing: false, name: 'other' }]);
  assert.deepEqual(of('bad_props'), [{ ok: 2 }]);
  assert.equal(of('panel_opened')[0].panel, 'sounds');
  assert.equal(of('panel_closed').length, 1);
  assert.ok(of('panel_closed')[0].seconds >= 1);
  assert.ok(of('closed')[0].seconds >= 1);
  assert.ok(!fetch.names().includes('crashed'));

  const wire = JSON.stringify(fetch.calls.map((c) => [c.init.body, c.init.headers]));

  for (const secret of ['My Song', 'bob', 'Bob', 'Users', 'take3', 'secret', 'passwd', 'LICENCE-KEY', 'Track 3']) {
    assert.ok(!wire.includes(secret), `"${secret}" travelled`);
  }

  client.dispose();
  assert.equal(storage.getItem('opa.example-audio.example-mixer-panel.runs'), null, 'a clean exit leaves no marker');
});

test('the schedule: a send soon after launch, another at the interval, and one when 20 are waiting', async () => {
  const { client, fetch } = start({ timing: { ...fast, firstSendSeconds: 0.15, intervalSeconds: 0.5 } });

  await sleep(60);
  assert.equal(fetch.calls.length, 0, 'nothing is sent the moment the page loads');
  await sleep(200);
  assert.deepEqual(fetch.names(), ['first_run', 'launched']);

  client.track('one_more');
  await sleep(120);
  assert.equal(fetch.calls.length, 1, 'one event does not make a request of its own');
  await sleep(600);
  assert.deepEqual(fetch.names(), ['first_run', 'launched', 'one_more']);

  const waiting = start({ timing: { ...fast, firstSendSeconds: 3600 } });

  for (let i = 0; i < 17; i++) { waiting.client.track('step_done', { n: i }); }

  await sleep(80);
  assert.equal(waiting.fetch.calls.length, 0, '19 waiting, the two launch events included, is not yet 20');
  waiting.client.track('step_done', { n: 17 });
  await sleep(80);
  assert.equal(waiting.fetch.calls.length, 1);
  assert.equal(waiting.fetch.events().length, 20);
  assertAllValid(waiting.fetch);
});

test('the queue survives a reload, and old events keep their version', async () => {
  const storage = makeStorage();
  const down = makeFetch(0);

  const first = start({ version: '0.5.0' }, { storage, fetch: down });
  first.client.track('step_done', { n: 1 });
  await first.client.sendNow();
  assert.equal(down.calls.length, 1);
  assert.deepEqual(queueOf(storage).map((e) => e.event), ['first_run', 'launched', 'step_done']);
  first.client.dispose();

  const broken = makeFetch(500);
  const second = start({ version: '0.5.0' }, { storage, fetch: broken });
  await second.client.sendNow();
  assert.equal(queueOf(storage).length, 4, 'a server error keeps the batch');
  second.client.dispose();

  const up = makeFetch(202);
  const third = start({ version: '0.6.0' }, { storage, fetch: up });
  assert.equal(third.client.installId(), first.client.installId(), 'the Install ID must stay the same across reloads');
  await third.client.sendNow();

  assertAllValid(up);
  assert.equal(up.calls[0].json.context.version, '0.6.0');
  assert.deepEqual(up.events().map((e) => [e.event, e.version]), [
    ['first_run', '0.5.0'], ['launched', '0.5.0'], ['step_done', '0.5.0'], ['launched', '0.5.0'], ['upgraded', undefined], ['launched', undefined],
  ]);
  assert.deepEqual(up.events()[4].props, { from: '0.5.0' });
  assert.equal(third.client.queued(), 0);
});

test('the queue has a cap and drops the oldest first', async () => {
  const { client, storage, fetch } = start({ queueCap: 30, timing: { ...fast, firstSendSeconds: 3600, sendWhenQueued: 100000 } }, { fetch: makeFetch(0) });

  for (let i = 0; i < 100; i++) {
    client.track('step_done', { n: i });
    if (i % 10 === 9) { await sleep(25); }
  }

  await sleep(50);
  assert.equal(fetch.calls.length, 0);
  assert.deepEqual(queueOf(storage).map((e) => e.props.n), Array.from({ length: 30 }, (_, i) => 70 + i));
});

test('opt_in is the default: nothing is recorded or sent until the person agrees', async () => {
  const { client, fetch, storage } = start({ consentModel: undefined });

  assert.equal(client.consentModel(), 'opt_in');
  assert.equal(client.needsConsentPrompt(), true);
  assert.equal(client.isRecording(), false);
  client.track('before_consent');
  await client.sendNow();
  await sleep(150);
  assert.equal(fetch.calls.length, 0);
  assert.equal(client.queued(), 0);

  client.setConsent('granted');
  client.track('after_consent');
  await client.sendNow();
  assertAllValid(fetch);
  assert.deepEqual(fetch.names(), ['first_run', 'launched', 'after_consent']);
  client.dispose();

  const again = start({ consentModel: 'opt_in' }, { storage });
  assert.equal(again.client.needsConsentPrompt(), false);
  await again.client.sendNow();
  assert.deepEqual(again.fetch.names(), ['launched']);
});

test('the switch: purge, one opt_out, silence, and opt_in on the way back', async () => {
  const { client, fetch, storage } = start({ timing: { ...fast, firstSendSeconds: 3600 } });

  for (let i = 0; i < 10; i++) { client.track('step_done', { n: i }); }

  await sleep(40);
  assert.equal(queueOf(storage).length, 12, 'the events were in storage before the switch');

  client.setConsent('denied');
  client.track('after_off');
  await sleep(60);

  assert.deepEqual(fetch.calls.map((c) => c.json.events.map((e) => e.event)), [['opt_out']]);
  assert.equal(client.queued(), 0);
  assert.equal(client.isRecording(), false);

  client.track('still_off');
  await client.sendNow();
  await sleep(500);
  assert.equal(fetch.calls.length, 1, 'nothing may be sent while the switch is off');

  client.setConsent('granted');
  client.track('back_on');
  await client.sendNow();
  assertAllValid(fetch);
  assert.deepEqual(fetch.names(), ['opt_out', 'opt_in', 'back_on']);
  client.dispose();

  // Turned off in another page of the same add-on: this page honours it and sends its one opt_out.
  storage.setItem('opa.example-audio.example-mixer-panel.consent', 'denied');
  const other = start({}, { storage });
  await sleep(60);
  assert.equal(other.client.consent(), 'denied');
  assert.deepEqual(other.fetch.names(), ['opt_out']);
  other.client.dispose();

  const later = start({}, { storage });
  later.client.track('quiet_event');
  await later.client.sendNow();
  assert.equal(later.fetch.calls.length, 0, 'the opt_out is sent once, then nothing');
});

test('an opt_out that could not be delivered is kept, alone, until it is', async () => {
  const fetch = makeFetch(0);
  const { client, storage } = start({ timing: { ...fast, firstSendSeconds: 3600 } }, { fetch });

  client.track('step_done');
  await sleep(40);
  client.setConsent('denied');
  await sleep(40);
  assert.deepEqual(queueOf(storage).map((e) => e.event), ['opt_out']);

  fetch.status = 202;
  await client.sendNow();
  assert.deepEqual(fetch.calls[fetch.calls.length - 1].json.events.map((e) => e.event), ['opt_out']);
  assert.equal(client.queued(), 0);
});

test('do not track, from the browser or the environment, is treated as denied', async () => {
  const fromBrowser = start({}, { globals: { navigator: { userAgent: '', platform: 'MacIntel', doNotTrack: '1' } } });
  const fromGlobal = start({}, { globals: { DO_NOT_TRACK: '1' } });

  for (const page of [fromBrowser, fromGlobal]) {
    assert.equal(page.client.isDoNotTrack(), true);
    assert.equal(page.client.isRecording(), false);
    page.client.track('quiet_event');
    await page.client.sendNow();
    await sleep(120);
    assert.equal(page.fetch.calls.length, 0);
    assert.equal(page.client.queued(), 0);
  }
});

test('a host that says denied wins over the product\'s own choice', async () => {
  const { client, fetch } = start({ timing: { ...fast, firstSendSeconds: 3600 } });

  client.setConsent('granted');
  client.track('step_done');
  await sleep(40);
  client.setHostConsent('denied');
  await sleep(60);
  assert.equal(client.isRecording(), false);
  assert.deepEqual(fetch.names(), ['opt_out']);
  client.track('still_off');
  await client.sendNow();
  assert.equal(fetch.calls.length, 1);
});

for (const status of [400, 422]) {
  test(`${status}: the batch is dropped and not retried`, async () => {
    const { client, fetch } = start({}, { fetch: makeFetch(status) });

    client.track('step_done');
    await client.sendNow();
    await client.sendNow();
    await sleep(500);
    assert.equal(fetch.calls.length, 1, 'one attempt and no retry');
    assert.equal(client.queued(), 0);
  });
}

test('429: the batch is kept and tried again at the next scheduled send, not hammered', async () => {
  const { client, fetch } = start({ timing: { ...fast, firstSendSeconds: 0.3, intervalSeconds: 0.6 } }, { fetch: makeFetch(429) });

  for (let i = 0; i < 24; i++) { client.track('step_done', { n: i }); }

  await sleep(1150);

  // One send because 20 were waiting, then the scheduled ones at 0.3 and 0.9 seconds.
  assert.ok(fetch.calls.length >= 2 && fetch.calls.length <= 3, `${fetch.calls.length} requests`);
  assert.ok(fetch.calls.every((c) => c.json.events.length === 25 && c.json.events[0].event === 'first_run'), 'the same batch each time');
  assert.equal(client.queued(), 26);
});

test('410: the client stops for good and clears its queue', async () => {
  const storage = makeStorage();
  const fetch = makeFetch(410);
  const { client } = start({}, { storage, fetch });

  client.track('step_done');
  await client.sendNow();
  assert.equal(fetch.calls.length, 1);
  assert.equal(client.queued(), 0);
  assert.equal(client.isRecording(), false);
  client.track('after_retired');
  await client.sendNow();
  client.dispose();

  const again = start({}, { storage, fetch });
  again.client.track('next_run');
  await again.client.sendNow();
  await sleep(120);
  assert.equal(fetch.calls.length, 1, 'nothing after a 410, on this page or the next');
  assert.equal(again.client.queued(), 0);
});

test('the remote: hosted by default, your own in one line, a test override, and plain HTTP only at home', () => {
  const { OPA } = loadPage({ storage: makeStorage(), fetch: makeFetch() });

  assert.equal(OPA.hosted('abc123'), 'https://audiopluginanalytics.com/in/abc123');
  assert.equal(OPA.hosted('abc/../123'), '');

  const allowed = (url) => OPA.checkRemote(url).url !== '';

  for (const ok of ['https://stats.example.com/in/abc', 'https://stats.example.com:8443/collect?k=1', 'http://localhost:8131/in/abc', 'http://127.0.0.1:8131/in/abc', 'http://[::1]:8131/in/abc']) {
    assert.equal(allowed(ok), true, ok);
  }

  for (const no of ['http://example.com/in/abc', 'http://localhost.example.com/in/abc', 'http://127.0.0.1.example.com/in', 'http://user@localhost/in/abc', 'https://user:pass@example.com/in', 'ftp://example.com/in', 'example.com/in', 'https://', 'http://192.168.1.10/in/abc', 'https://exa mple.com/in', '']) {
    assert.equal(allowed(no), false, no);
  }

  const hosted = start({ remote: OPA.hosted('abc123') });
  assert.equal(hosted.client.remoteHost(), 'audiopluginanalytics.com');

  const plain = start({ remote: 'http://example.com/in/abc' });
  assert.equal(plain.client.isUsable(), false);
  assert.match(plain.client.problem(), /Plain HTTP/);
  plain.client.track('step_done');
  assert.equal(plain.storage.map.size, 0, 'a client that is not usable stores nothing');

  const overridden = start({}, { globals: { OPA_REMOTE: 'http://127.0.0.1:8787/in/ok' } });
  assert.equal(overridden.client.remoteHost(), '127.0.0.1');

  const badOverride = start({}, { globals: { OPA_REMOTE: 'http://example.com/in/ok' } });
  assert.equal(badOverride.client.isUsable(), false, 'a bad override must not fall back to anything');

  const closed = start({ allowEnvironmentOverride: false }, { globals: { OPA_REMOTE: 'http://127.0.0.1:8787/in/ok' } });
  assert.equal(closed.client.remoteHost(), 'stats.example.com');
});

test('storage that is missing or throws makes the client silent, and never throws at the page', async () => {
  const throwing = {
    getItem: () => { throw new Error('denied'); },
    setItem: () => { throw new Error('denied'); },
    removeItem: () => { throw new Error('denied'); },
  };

  const { client, fetch } = start({}, { storage: throwing });
  assert.equal(client.isUsable(), false);
  assert.equal(client.problem(), 'Storage is not available.');
  client.track('step_done');
  client.setConsent('granted');
  client.panelOpened('sounds');
  await client.sendNow();
  assert.equal(fetch.calls.length, 0);
  assert.equal(client.installId(), '');
});

test('a page that dies is reported as `crashed` by a later one, once', async () => {
  const storage = makeStorage();
  const clock = { offset: 0 };

  const victim = start({ version: '0.5.1', labels: { stage: ['exporting'] } }, { storage, clock });
  victim.client.setStage('exporting');
  await victim.client.sendNow();
  await sleep(150);
  victim.kill();                               // no pagehide, no dispose: the marker stays

  assert.ok(storage.getItem('opa.example-audio.example-mixer-panel.runs'));

  // Straight away the marker is not yet stale: it could be a page that is still open.
  const soon = start({}, { storage, clock });
  await soon.client.sendNow();
  assert.ok(!soon.fetch.names().includes('crashed'));
  soon.client.dispose();

  clock.offset += 10 * 60 * 1000;
  const next = start({}, { storage, clock });
  await next.client.sendNow();
  assertAllValid(next.fetch);

  const crashed = next.fetch.events().filter((e) => e.event === 'crashed');
  assert.equal(crashed.length, 1);
  assert.equal(crashed[0].props.reason, 'unknown');
  assert.equal(crashed[0].props.stage, 'exporting');
  assert.ok(crashed[0].props.seconds >= 0 && crashed[0].props.seconds <= 2);
  assert.equal(crashed[0].version, '0.5.1', 'the crash belongs to the version that was running');
  next.client.dispose();

  clock.offset += 10 * 60 * 1000;
  const after = start({}, { storage, clock });
  await after.client.sendNow();
  assert.ok(!after.fetch.names().includes('crashed'), 'a crash is reported once');
});

test('a page that is hidden or leaves cleanly is not a crash', async () => {
  const storage = makeStorage();
  const clock = { offset: 0 };
  const runs = () => storage.getItem('opa.example-audio.example-mixer-panel.runs');

  const page = start({}, { storage, clock });
  assert.ok(runs());

  page.context.document.visibilityState = 'hidden';
  page.fire('visibilitychange');
  assert.equal(runs(), null, 'no marker while the page is hidden');

  page.context.document.visibilityState = 'visible';
  page.fire('visibilitychange');
  assert.ok(runs());

  page.client.track('step_done');
  page.fire('pagehide');
  assert.equal(runs(), null);
  assert.deepEqual(queueOf(storage).map((e) => e.event), ['first_run', 'launched', 'step_done'], 'events waiting in memory are stored as the page leaves');
  page.kill();

  clock.offset += 10 * 60 * 1000;
  const next = start({}, { storage, clock });
  await next.client.sendNow();
  assert.ok(!next.fetch.names().includes('crashed'));
});

test('a page that loads while nobody can see it is not a crash when it goes away', async () => {
  const storage = makeStorage();
  const clock = { offset: 0 };
  const runs = () => storage.getItem('opa.example-audio.example-mixer-panel.runs');
  const heard = {};
  const document = {
    visibilityState: 'hidden',
    addEventListener: (name, fn) => { heard[name] = fn; },
    removeEventListener: (name) => { delete heard[name]; },
  };

  // The window is covered or the screen is locked. The host closes the page without a word.
  const covered = start({}, { storage, clock, globals: { document } });
  covered.fire('pageshow');
  assert.equal(runs(), null, 'no marker for a page that is not on screen');
  covered.kill();

  clock.offset += 10 * 60 * 1000;
  const next = start({}, { storage, clock, globals: { document } });
  await next.client.sendNow();
  assert.ok(!next.fetch.names().includes('crashed'));

  document.visibilityState = 'visible';
  heard.visibilitychange();
  assert.ok(runs(), 'the marker appears when the page comes on screen');
  next.client.dispose();
});

/** A document that keeps what the client listens for, so a test can play the person using the page. */
function makeDocument(visibilityState = 'visible') {
  const heard = {};

  return {
    visibilityState,
    heard,
    addEventListener: (name, fn) => { heard[name] = fn; },
    removeEventListener: (name) => { delete heard[name]; },
  };
}

test('waitForInteraction: no Install ID, no event and no request until the person uses the page', async () => {
  const storage = makeStorage();
  const key = 'opa.example-audio.example-mixer-panel.';
  const document = makeDocument();

  const page = start({ waitForInteraction: true }, { storage, globals: { document } });
  assert.equal(page.client.isWaitingForInteraction(), true);
  assert.equal(page.client.installId(), '');
  assert.equal(page.client.isRecording(), false);

  page.client.track('step_done');
  await page.client.sendNow();
  assert.equal(storage.getItem(key + 'install_id'), null, 'no Install ID is stored');
  assert.equal(storage.getItem(key + 'runs'), null, 'no crash marker either');
  assert.deepEqual(queueOf(storage), []);
  assert.equal(page.fetch.calls.length, 0, 'nothing is sent');

  document.heard.pointerdown();
  assert.equal(page.client.isWaitingForInteraction(), false);
  assert.match(page.client.installId(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(storage.getItem(key + 'install_id'), page.client.installId());
  assert.ok(storage.getItem(key + 'runs'), 'the crash marker starts with the Install ID');
  assert.deepEqual(Object.keys(document.heard).sort(), ['visibilitychange'], 'it stops listening for clicks and keys');

  page.client.track('step_done');
  await page.client.sendNow();
  assertAllValid(page.fetch);
  assert.deepEqual(page.fetch.names(), ['first_run', 'launched', 'step_done']);
  assert.equal(page.fetch.calls[0].json.context.install_id, page.client.installId());
  page.client.dispose();

  // The next start finds the Install ID and does not wait.
  const next = start({ waitForInteraction: true }, { storage, globals: { document: makeDocument() } });
  assert.equal(next.client.isWaitingForInteraction(), false);
  assert.equal(next.client.installId(), page.client.installId());
  await next.client.sendNow();
  assert.deepEqual(next.fetch.names(), ['launched']);
  next.client.dispose();
});

test('waitForInteraction: what was held goes out soon after the first use, not at the next hourly send', async () => {
  const document = makeDocument();
  const page = start({ waitForInteraction: true, timing: { ...fast, intervalSeconds: 3600 } }, { globals: { document } });

  await new Promise((resolve) => setTimeout(resolve, 150));   // the first send passes with nothing to carry
  assert.equal(page.fetch.calls.length, 0);

  document.heard.pointerdown();
  await new Promise((resolve) => setTimeout(resolve, 250));
  assertAllValid(page.fetch);
  assert.deepEqual(page.fetch.names(), ['first_run', 'launched']);
  page.client.dispose();
});

test('waitForInteraction under opt_in: the choice and the first use are both needed, in either order', async () => {
  const early = makeDocument();
  const agreedFirst = start({ waitForInteraction: true, consentModel: 'opt_in' }, { globals: { document: early } });
  agreedFirst.client.setConsent('granted');   // set by code, before the person touched anything
  await agreedFirst.client.sendNow();
  assert.equal(agreedFirst.fetch.calls.length, 0);
  assert.equal(agreedFirst.client.installId(), '');

  early.heard.keydown();
  await agreedFirst.client.sendNow();
  assertAllValid(agreedFirst.fetch);
  assert.deepEqual(agreedFirst.fetch.names(), ['first_run', 'launched']);
  agreedFirst.client.dispose();

  const late = makeDocument();
  const usedFirst = start({ waitForInteraction: true, consentModel: 'opt_in' }, { globals: { document: late } });
  late.heard.mousedown();
  await usedFirst.client.sendNow();
  assert.equal(usedFirst.fetch.calls.length, 0, 'using the page is not agreeing');

  usedFirst.client.setConsent('granted');
  await usedFirst.client.sendNow();
  assertAllValid(usedFirst.fetch);
  assert.deepEqual(usedFirst.fetch.names(), ['first_run', 'launched']);
  usedFirst.client.dispose();
});

test('waitForInteraction: saying no before using the page sends nothing, and it is on unless switched off', async () => {
  const document = makeDocument();
  const refused = start({ waitForInteraction: true }, { globals: { document } });
  refused.client.setConsent('denied');
  await refused.client.sendNow();
  document.heard.pointerdown();
  await refused.client.sendNow();
  assert.equal(refused.fetch.calls.length, 0, 'there was no Install ID, so there is no opt_out to send');
  refused.client.dispose();

  const byDefault = start({ waitForInteraction: undefined }, { globals: { document: makeDocument() } });
  assert.equal(byDefault.client.isWaitingForInteraction(), true);
  assert.equal(byDefault.client.installId(), '');
  byDefault.client.dispose();

  const switchedOff = start({ waitForInteraction: false }, { globals: { document: makeDocument() } });
  assert.equal(switchedOff.client.isWaitingForInteraction(), false);
  assert.notEqual(switchedOff.client.installId(), '');
  switchedOff.client.dispose();
});

/** LUNA's `luna.secrets`, kept in a Map. */
function makeSecrets({ refuse = false } = {}) {
  const map = new Map();

  return {
    map,
    storage: 'keychain',
    get: async (name) => { if (refuse) { throw new Error('store_error'); } return map.has(name) ? map.get(name) : null; },
    set: async (name, value) => { if (refuse) { throw new Error('store_error'); } map.set(name, value); },
    delete: async (name) => { map.delete(name); },
  };
}

const lunaOptions = {
  product: 'example-mixer-panel',
  developer: 'example-audio',
  remote: 'https://stats.example.com/in',
  version: '0.5.2',
  consentModel: 'opt_in',
  timing: fast,
  waitForInteraction: false,
};

test('createInLuna: the Install ID and the choice come back from luna.secrets when the web view has wiped them', async () => {
  const secrets = makeSecrets();
  const storage = makeStorage();
  const first = loadPage({ storage, fetch: makeFetch() });
  pages.push(first);

  const a = await first.OPA.createInLuna({ secrets }, lunaOptions);
  a.setConsent('granted');
  const id = a.installId();
  await sleep(20);
  assert.equal(secrets.map.get('opa.example-audio.example-mixer-panel.install_id'), id);
  assert.equal(secrets.map.get('opa.example-audio.example-mixer-panel.consent'), 'granted');
  assert.ok(secrets.map.get('opa.example-audio.example-mixer-panel.state'), 'the state goes across, so first_run is not sent twice');
  assert.ok(![...secrets.map.keys()].some((k) => k.endsWith('.queue')), 'the queue stays in the page');
  a.dispose();
  first.kill();

  // The web view wipes everything between starts.
  storage.map.clear();
  const fetch = makeFetch();
  const second = loadPage({ storage, fetch });
  pages.push(second);
  const b = await second.OPA.createInLuna({ secrets }, lunaOptions);
  assert.equal(b.installId(), id);
  assert.equal(b.consent(), 'granted');
  await b.sendNow();
  assertAllValid(fetch);
  assert.deepEqual(fetch.names(), ['launched'], 'no second first_run');
  b.dispose();
});

test('createInLuna: a wipe in the middle of a run loses nothing, and a refusing store leaves plain create', async () => {
  const secrets = makeSecrets();
  const storage = makeStorage();
  const fetch = makeFetch();
  const page = loadPage({ storage, fetch });
  pages.push(page);

  const client = await page.OPA.createInLuna({ secrets }, { ...lunaOptions, timing: { ...fast, firstSendSeconds: 3600 } });
  client.setConsent('granted');
  client.track('step_done');
  await sleep(30);
  storage.map.clear();   // what the web view does five seconds in
  assert.equal(client.consent(), 'granted');
  assert.equal(client.isRecording(), true);
  await client.sendNow();
  assertAllValid(fetch);
  assert.deepEqual(fetch.names(), ['first_run', 'launched', 'step_done']);
  client.dispose();

  const refusing = loadPage({ storage: makeStorage(), fetch: makeFetch() });
  pages.push(refusing);
  const plain = await refusing.OPA.createInLuna({ secrets: makeSecrets({ refuse: true }) }, lunaOptions);
  assert.equal(plain.isUsable(), true);
  assert.notEqual(plain.installId(), '');
  plain.dispose();

  const none = loadPage({ storage: makeStorage(), fetch: makeFetch() });
  pages.push(none);
  const withoutLuna = await none.OPA.createInLuna(null, lunaOptions);
  assert.equal(withoutLuna.isUsable(), true);
  withoutLuna.dispose();
});

test('the system language goes in the context as two letters, and can be switched off', async () => {
  const withLanguage = start({}, { globals: { navigator: { userAgent: 'x', platform: 'MacIntel', language: 'pt-BR', doNotTrack: null } } });
  await withLanguage.client.sendNow();
  assertAllValid(withLanguage.fetch);
  assert.equal(withLanguage.fetch.calls[0].json.context.language, 'pt');
  withLanguage.client.dispose();

  const without = start({ sendLanguage: false }, { globals: { navigator: { userAgent: 'x', platform: 'MacIntel', language: 'pt-BR', doNotTrack: null } } });
  await without.client.sendNow();
  assert.equal('language' in without.fetch.calls[0].json.context, false);
  without.client.dispose();

  const odd = start({}, { globals: { navigator: { userAgent: 'x', platform: 'MacIntel', language: 'zh-Hant-TW', doNotTrack: null } } });
  await odd.client.sendNow();
  assertAllValid(odd.fetch);
  assert.equal(odd.fetch.calls[0].json.context.language, 'zh');
  odd.client.dispose();
});

test('two pages of one add-on share a queue without sending anything twice', async () => {
  const storage = makeStorage();
  const fetch = makeFetch();
  fetch.delay = 80;

  const a = start({ timing: { ...fast, firstSendSeconds: 3600 } }, { storage, fetch });
  const b = start({ timing: { ...fast, firstSendSeconds: 3600 } }, { storage, fetch });

  assert.equal(a.client.installId(), b.client.installId());

  for (let i = 0; i < 5; i++) {
    a.client.track('from_a', { n: i });
    b.client.track('from_b', { n: i });
  }

  await sleep(40);
  await Promise.all([a.client.sendNow(), b.client.sendNow()]);
  await sleep(50);
  await b.client.sendNow();

  assertAllValid(fetch);
  const names = fetch.names();
  assert.equal(names.filter((n) => n === 'from_a').length, 5);
  assert.equal(names.filter((n) => n === 'from_b').length, 5);
  assert.equal(names.filter((n) => n === 'first_run').length, 1);
  assert.equal(a.client.queued() + b.client.queued(), 0);
});

test('one Install ID and one choice for each product, or shared across a developer\'s products', async () => {
  const storage = makeStorage();
  const separateA = start({ product: 'product-a' }, { storage });
  const separateB = start({ product: 'product-b' }, { storage });

  assert.notEqual(separateA.client.installId(), separateB.client.installId());
  separateA.client.setConsent('denied');
  assert.equal(separateB.client.consent(), 'unset');

  const shared = makeStorage();
  const sharedA = start({ product: 'product-a', sharing: 'developer' }, { storage: shared });
  const sharedB = start({ product: 'product-b', sharing: 'developer' }, { storage: shared });

  assert.equal(sharedA.client.installId(), sharedB.client.installId());
  sharedA.client.setConsent('denied');
  assert.equal(sharedB.client.consent(), 'denied');
  assert.equal(sharedB.client.isRecording(), false);

  const otherDeveloper = start({ product: 'product-a', developer: 'someone-else', sharing: 'developer' }, { storage: shared });
  assert.notEqual(otherDeveloper.client.installId(), sharedA.client.installId(), 'two developers must never share');
  assert.equal(otherDeveloper.client.consent(), 'unset');
});

// -------------------------------------------------------------------------------------------------
// With the real fetch of this runtime, against the catcher over HTTP.

test('dev mode: a line for each event and each send, the dev channel, storage of its own', async () => {
  const lines = [];
  const { client, storage, fetch } = start({ debug: true, channel: 'direct', onLog: (l) => lines.push(l), labels: { control: ['gain'] } });
  const has = (pattern) => assert.ok(lines.some((l) => pattern.test(l)), `no line matches ${pattern}\n${lines.join('\n')}`);

  assert.equal(client.isDebug(), true);

  client.controlChanged('gain');
  client.controlChanged('gain');
  client.controlChanged('My Secret Track');
  client.track('Not A Valid Name');
  await client.sendNow();

  client.setConsent('denied');
  client.track('after_off');
  await sleep(50);

  assert.ok(lines.length > 0 && lines.every((l) => l.startsWith('opa: ')), lines.join('\n'));
  assert.match(lines[0], new RegExp(`^opa: dev mode\\. Product example-mixer-panel, install ${client.installId()}, consent unset under notice, remote stats\\.example\\.com, channel dev, storage keys under opa-dev\\.`));

  has(/^opa: recorded first_run$/);
  has(/^opa: recorded launched$/);
  has(/^opa: recorded control_changed \{"control":"gain"\}$/);
  has(/^opa: not recorded control_changed: at most one every 60 seconds for gain$/);
  has(/^opa: recorded control_changed \{"control":"other"\}$/);
  has(/^opa: not recorded: "Not A Valid Name" is not a valid event name$/);
  has(/^opa: sent 4 events to stats\.example\.com: status 202, removed from the queue$/);
  has(/^opa: consent is now denied$/);
  has(/^opa: the queue is cleared and one opt_out is left to send$/);
  has(/^opa: sent 1 event to stats\.example\.com: status 202, removed from the queue$/);
  has(/^opa: not recorded after_off: consent is denied$/);

  // The address holds the project key, so only its host is ever written. Nothing the person typed is, either.
  assert.ok(lines.every((l) => !l.includes('/in') && !l.includes('My Secret Track')), lines.join('\n'));

  assertAllValid(fetch);
  assert.ok(fetch.calls.every((c) => c.json.context.channel === 'dev'), '`dev` whatever `channel` says');
  assert.ok(fetch.events().every((e) => e.channel === undefined));
  assert.ok([...storage.map.keys()].every((k) => k.startsWith('opa-dev.')), [...storage.map.keys()].join(', '));
});

test('dev mode is off unless asked for, and OPA_DEBUG=1 asks for it where OPA_REMOTE is read', async () => {
  const quiet = [];
  const off = start({}, { globals: { console: { log: (l) => quiet.push(l) } } });

  off.client.track('step_done');
  await off.client.sendNow();
  assert.equal(off.client.isDebug(), false);
  assert.deepEqual(quiet, [], 'a client that is not in dev mode writes nothing');
  assert.equal(off.fetch.calls[0].json.context.channel, undefined);
  assert.ok([...off.storage.map.keys()].every((k) => k.startsWith('opa.')));

  // The same person's released add-on and a dev build, side by side in one store.
  const lines = [];
  const on = start({}, { storage: off.storage, globals: { OPA_DEBUG: '1', console: { log: (l) => lines.push(l) } } });

  on.client.track('step_done');
  await on.client.sendNow();
  assert.equal(on.client.isDebug(), true);
  assert.ok(lines.some((l) => /^opa: recorded step_done$/.test(l)), 'with no onLog the lines go to the console');
  assert.notEqual(on.client.installId(), off.client.installId(), 'dev mode has an Install ID of its own');
  assert.equal(on.fetch.calls[0].json.context.channel, 'dev');
  assert.deepEqual(on.fetch.names(), ['first_run', 'launched', 'step_done'], 'and a first run of its own');
  assert.equal(off.storage.getItem('opa.example-audio.example-mixer-panel.install_id'), off.client.installId());

  const refused = start({ allowEnvironmentOverride: false }, { globals: { OPA_DEBUG: '1', console: { log: (l) => quiet.push(l) } } });
  assert.equal(refused.client.isDebug(), false);
  assert.deepEqual(quiet, []);
});

let catcher;

before(async () => { catcher = await startCatcher(); });
after(async () => { await catcher.close(); });

test('real fetch: a batch reaches the catcher and validates there', async () => {
  const { client } = start({ remote: `${catcher.base}/in/ok` }, { fetch: globalThis.fetch });

  client.panelOpened('sounds');
  await client.sendNow();

  assert.equal(catcher.requests.length, 1);
  assert.equal(catcher.requests[0].valid, true, catcher.requests[0].errors.join('; '));
  assert.match(catcher.requests[0].headers['content-type'], /^application\/json/);
  assert.ok(!('cookie' in catcher.requests[0].headers));
  assert.equal(catcher.requests[0].headers['accept-language'], 'en');
  assert.deepEqual(catcher.requests[0].json.events.map((e) => e.event), ['first_run', 'launched', 'panel_opened']);
  assert.equal(catcher.requests[0].json.events[2].props.panel, 'other', 'a panel name that is not on the list');
  assert.equal(client.queued(), 0);
});

test('real fetch: a redirect is not followed', async () => {
  catcher.clear();
  const { client } = start({ remote: `${catcher.base}/in/redirect` }, { fetch: globalThis.fetch });

  await client.sendNow();
  assert.ok(catcher.requests.length >= 1);
  assert.ok(catcher.requests.every((r) => r.path === '/in/redirect'));
  assert.equal(client.queued(), 2, 'kept for the next scheduled send');
});
