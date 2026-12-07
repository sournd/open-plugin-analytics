// Open Plugin Analytics: tests for the JUCE client.
// Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.
//
// Runs the console program in kit/tests/juce against the local catcher and checks what arrived.
// Build it first (see kit/tests/juce/CMakeLists.txt). OPA_JUCE_TEST_BIN names the program when it is not
// in the default place.
//
//   node --test kit/tests/juce.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { findJuceTestProgram, startCatcher } from './catcher.mjs';

const bin = findJuceTestProgram();
const windows = process.platform === 'win32';
const skip = bin ? false : 'the JUCE test program is not built';

let catcher;

before(async () => {
  catcher = await startCatcher();
});

after(async () => {
  await catcher.close();
});

function freshRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'opa-juce-'));
}

function productDir(root) {
  return path.join(root, 'example-audio', 'opa', 'example-synth');
}

function environment(extra) {
  const env = { ...process.env, ...extra };

  if (!('DO_NOT_TRACK' in extra)) {
    delete env.DO_NOT_TRACK;
  }

  if (!('OPA_REMOTE' in extra)) {
    delete env.OPA_REMOTE;
  }

  if (!('OPA_DEBUG' in extra)) {
    delete env.OPA_DEBUG;
  }

  return env;
}

/** Runs one scenario to the end and returns what it printed as an object. It must not block this process:
    the catcher lives here too. */
async function run(scenario, root, { remote, env = {}, args = [] } = {}) {
  const child = spawn(bin, [scenario, root, ...(remote ? [remote] : []), ...args], { env: environment(env) });
  const result = { stdout: '', stderr: '', status: null };

  child.stdout.on('data', (d) => { result.stdout += d; });
  child.stderr.on('data', (d) => { result.stderr += d; });

  const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
  result.status = await new Promise((resolve) => child.once('close', resolve));
  clearTimeout(timer);

  const said = {};

  for (const line of result.stdout.split(/\r?\n/)) {
    const eq = line.indexOf('=');

    if (eq > 0) {
      said[line.slice(0, eq)] = line.slice(eq + 1);
    }
  }

  // A debug build prints every failed assertion and every leaked object. Three scenarios trip one assertion
  // each on purpose: an event name that is refused (twice), and a remote that is refused.
  // On Windows JUCE writes both to the debugger's output, which a parent process cannot read, so nothing is
  // expected here.
  const tripped = scenario === 'basic' || scenario === 'debug' || env.OPA_REMOTE === 'http://example.com/in/abc' ? 1 : 0;
  const expected = windows ? 0 : tripped;
  assert.equal((result.stderr.match(/JUCE Assertion failure/g) || []).length, expected, result.stderr);
  assert.ok(!/leak/i.test(result.stderr), result.stderr);

  return { said, status: result.status, stderr: result.stderr, stdout: result.stdout };
}

function queueLines(root) {
  const file = path.join(productDir(root), 'queue.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

function markers(root) {
  return fs.readdirSync(productDir(root)).filter((f) => f.endsWith('.marker'));
}

function assertAllValid() {
  for (const r of catcher.requests) {
    assert.equal(r.valid, true, `a batch did not match the schema: ${r.errors.join('; ')}\n${r.body}`);
    assert.ok(r.json.events.length <= 25, 'more than 25 events in one request');
    assert.ok(r.bytes <= 64 * 1024, 'a request body over 64 KB');
    assert.match(r.headers['content-type'] || '', /^application\/json/);
  }
}

const names = () => catcher.events().map((e) => e.event);

test('a full run: every helper, valid batches, own thread, nothing of the person', { skip }, async () => {
  catcher.clear();
  const root = freshRoot();
  const { said, status, stderr } = await run('basic', root, { env: { OPA_REMOTE: `${catcher.base}/in/ok` } });

  assert.equal(status, 0, stderr);
  assert.equal(said.usable, 'true');
  assert.equal(said.drained, 'true');
  assert.equal(said.sends_off_own_thread, '0', 'a send ran off the client\'s own thread');
  assert.equal(said.remote_host, '127.0.0.1');
  assert.equal(said.needs_prompt, 'true');
  assert.equal(said.same_install_id, 'true');
  assertAllValid();

  assert.ok(catcher.requests.length >= 2, 'more than 25 events must take more than one request');

  const context = catcher.requests[0].json.context;
  assert.deepEqual(
    { product: context.product, kind: context.kind, version: context.version, install_id: context.install_id, os: context.os, host: context.host, host_version: context.host_version, format: context.format, channel: context.channel },
    { product: 'example-synth', kind: 'plugin', version: '1.4.0', install_id: said.install_id, os: { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform], host: 'reaper', host_version: '7.30', format: 'vst3', channel: 'direct' },
  );
  assert.match(context.install_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  const events = catcher.events();
  const all = names();
  const count = (name) => all.filter((n) => n === name).length;
  const one = (name) => events.find((e) => e.event === name);

  assert.deepEqual(all.slice(0, 2), ['first_run', 'launched']);
  assert.equal(count('launched'), 1, 'two clients in one process must send `launched` once');

  // Rule C5: fifty changes of one control, from two clients, are one event. A second control is its own.
  assert.deepEqual(events.filter((e) => e.event === 'control_changed').map((e) => e.props.control), ['cutoff', 'resonance']);
  assert.deepEqual(events.filter((e) => e.event === 'control_changed').map((e) => e.props.value), [undefined, 0.5], 'a value travels only when given');

  // Promise P2: a factory name travels, the person's own does not.
  assert.deepEqual(events.filter((e) => e.event === 'preset_loaded').map((e) => e.props), [
    { source: 'factory', preset: 'Glass Pad' }, { source: 'factory', preset: 'Warm Keys' }, { source: 'user' },
  ]);
  assert.deepEqual(events.filter((e) => e.event === 'error_shown').map((e) => e.props.reason), ['sample_rate_unsupported', 'other']);
  assert.deepEqual(events.filter((e) => e.event === 'link_opened').map((e) => e.props), [{ link: 'manual' }]);

  assert.equal(count('perf_sample'), 1, 'perf_sample is held to one an hour');
  assert.deepEqual(one('perf_sample').props, { cpu_pct: 12.5, xruns: 2 });
  assert.deepEqual(one('audio_context').props, { sample_rate: 48000, block_size: 512, channels: 2 });
  assert.deepEqual(one('hang_detected').props, { seconds: 4 });
  assert.deepEqual(one('trial_started').props, { days: 14 });
  assert.deepEqual(one('trial_ended').props, { reason: 'activated' });
  assert.deepEqual(one('license_activated').props, { provider: 'ilok', edition: 'pro' });
  assert.equal(one('license_deactivated').props, undefined);
  assert.deepEqual(one('license_failed').props, { reason: 'network' });
  assert.deepEqual(events.filter((e) => e.event === 'update_offered').map((e) => e.props), [{ to: '1.5.0' }]);
  assert.deepEqual(one('update_accepted').props, { to: '1.5.0' });
  assert.equal(Object.keys(one('config_snapshot').props).length, 32);
  assert.deepEqual(one('sequence_exported').props, { steps: 16, swing: false });
  assert.equal(count('not_a_valid_name'), 0);

  // Through juce::Analytics: listed text passes, unlisted text becomes `other`, numbers and flags pass.
  assert.deepEqual(one('theme_changed').props, { theme: 'dark', font_size: 14, typed: 'other', page: 'settings', enabled: true });

  assert.equal(one('panel_opened').props.panel, 'sounds');
  assert.equal(one('panel_closed').props.panel, 'sounds');
  assert.ok(one('panel_closed').props.seconds >= 1, 'the dwell time of a panel');
  assert.equal(count('panel_closed'), 1, 'a panel that was never opened must not report a close');
  assert.ok(one('closed').props.seconds >= 1);
  assert.equal(count('crashed'), 0);

  // Promises P1 to P3: nothing that could be the person's, in any body or header.
  const wire = JSON.stringify(catcher.requests.map((r) => [r.body, r.headers]));

  for (const secret of ['My Song', 'bob', 'Bob', '/Users/', 'take3', 'secret', 'passwd', '"plan"', os.userInfo().username, os.hostname().split('.')[0]]) {
    assert.ok(!wire.includes(secret), `"${secret}" travelled`);
  }

  assert.ok(!('cookie' in catcher.requests[0].headers));

  // The operating system's HTTP stack must not add the host program's name or the person's languages.
  assert.equal(catcher.requests[0].headers['user-agent'], 'opa-juce/0.1');
  assert.equal(catcher.requests[0].headers['accept-language'], 'en');

  // The system's main language travels in the context as two letters, never the region or the list.
  assert.match(JSON.parse(catcher.requests[0].body).context.language, /^[a-z]{2}$/);

  // A clean exit leaves no marker and, with everything sent, no queue.
  assert.deepEqual(markers(root), []);
  assert.deepEqual(queueLines(root), []);
});

test('the queue survives a restart, and old events keep their version', { skip }, async () => {
  catcher.clear();
  const root = freshRoot();

  // No answer at all: nothing is listening on port 9.
  const first = await run('session', root, { remote: 'http://127.0.0.1:9/in/nobody', args: ['1.0.0'] });
  assert.equal(first.said.last_status, '0');
  assert.equal(catcher.requests.length, 0);
  assert.deepEqual(queueLines(root).map((e) => e.event), ['first_run', 'launched', 'step_done', 'step_done', 'step_done', 'step_done', 'step_done']);

  // A server error: still kept.
  const second = await run('session', root, { remote: `${catcher.base}/in/s/500`, args: ['1.0.0'] });
  assert.equal(second.said.last_status, '500');
  assert.equal(queueLines(root).length, 13);
  catcher.clear();

  // After an update, with a remote that answers.
  const third = await run('session', root, { remote: `${catcher.base}/in/ok`, args: ['1.1.0'] });
  assert.equal(third.said.queued, '0');
  assert.equal(third.said.install_id, first.said.install_id, 'the Install ID must stay the same across runs');
  assertAllValid();

  const events = catcher.events();
  assert.equal(events.length, 13 + 7);
  assert.equal(catcher.requests[0].json.context.version, '1.1.0');
  assert.ok(events.slice(0, 13).every((e) => e.version === '1.0.0'), 'events queued under 1.0.0 must say so');
  assert.ok(events.slice(13).every((e) => e.version === undefined));
  assert.deepEqual(events[13], { event: 'upgraded', ts: events[13].ts, props: { from: '1.0.0' } });
  assert.equal(events.filter((e) => e.event === 'first_run').length, 1);
  assert.equal(events.filter((e) => e.event === 'crashed').length, 0, 'clean exits must not look like crashes');
  assert.ok(events.every((e, i) => i === 0 || e.ts >= events[i - 1].ts), 'oldest first');
});

test('the queue has a cap and drops the oldest first', { skip }, async () => {
  const root = freshRoot();
  const { said } = await run('cap', root, { remote: 'http://127.0.0.1:9/in/nobody' });

  assert.equal(said.queued, '30');
  const lines = queueLines(root);
  assert.equal(lines.length, 30);
  assert.deepEqual(lines.map((e) => e.props.n), Array.from({ length: 30 }, (_, i) => 70 + i));
});

test('opt_in: nothing is recorded or sent until the person agrees', { skip }, async () => {
  catcher.clear();
  const root = freshRoot();
  const { said } = await run('opt-in', root, { remote: `${catcher.base}/in/ok` });

  assert.equal(said.needs_prompt, 'true');
  assert.equal(said.recording_before, 'false');
  assert.equal(said.sends_before, '0');
  assert.equal(said.queued_before, '0');
  assert.equal(said.recording_after, 'true');
  assertAllValid();
  assert.deepEqual(names(), ['first_run', 'launched', 'after_consent']);

  // The choice is on disk, so the next run does not ask again and sends no second first_run.
  catcher.clear();
  const again = await run('quiet', root, { remote: `${catcher.base}/in/ok` });
  assert.equal(again.said.consent, 'granted');
  assert.deepEqual(names(), ['launched', 'quiet_event']);
});

test('the switch: purge, one opt_out, silence, and opt_in on the way back', { skip }, async () => {
  catcher.clear();
  const root = freshRoot();
  const { said } = await run('switch-off', root, { remote: `${catcher.base}/in/ok` });

  assert.equal(said.queued_before, '12', 'the events were on disk before the switch');
  assert.equal(said.sends_after_off, '1');
  assert.equal(said.queued_after_off, '0');
  assert.equal(said.recording_after_off, 'false');
  assert.equal(said.sends_while_off, '1', 'nothing may be sent while the switch is off');
  assertAllValid();

  assert.deepEqual(catcher.requests[0].json.events.map((e) => e.event), ['opt_out']);
  assert.deepEqual(catcher.requests.slice(1).flatMap((r) => r.json.events.map((e) => e.event)), ['opt_in', 'back_on']);
  assert.ok(!names().includes('step_done') && !names().includes('after_off') && !names().includes('still_off'));
});

test('a stored `denied` holds across runs, and a choice made elsewhere is honoured', { skip }, async () => {
  catcher.clear();
  const root = freshRoot();

  await run('quiet', root, { remote: `${catcher.base}/in/ok` });
  assert.deepEqual(names(), ['first_run', 'launched', 'quiet_event']);
  catcher.clear();

  // Something else (an installer, another product of the same developer) turns it off on disk.
  const install = path.join(productDir(root), 'install.txt');
  fs.writeFileSync(install, fs.readFileSync(install, 'utf8').replace(/consent=.*/, 'consent=denied'));

  const off = await run('quiet', root, { remote: `${catcher.base}/in/ok` });
  assert.equal(off.said.consent, 'denied');
  assert.equal(off.said.recording, 'false');
  assert.deepEqual(names(), ['opt_out'], 'a choice that changed elsewhere gets its one opt_out');
  catcher.clear();

  const still = await run('quiet', root, { remote: `${catcher.base}/in/ok` });
  assert.equal(still.said.sends, '0');
  assert.equal(catcher.requests.length, 0, 'the opt_out is sent once, then nothing');
  assert.deepEqual(queueLines(root), []);
});

test('DO_NOT_TRACK=1 is treated as denied', { skip }, async () => {
  catcher.clear();
  const root = freshRoot();
  const { said } = await run('quiet', root, { remote: `${catcher.base}/in/ok`, env: { DO_NOT_TRACK: '1' } });

  assert.equal(said.do_not_track, 'true');
  assert.equal(said.recording, 'false');
  assert.equal(said.sends, '0');
  assert.equal(catcher.requests.length, 0);
  assert.deepEqual(queueLines(root), []);
});

for (const status of [400, 422]) {
  test(`${status}: the batch is dropped and not retried`, { skip }, async () => {
    catcher.clear();
    const root = freshRoot();
    const { said } = await run('quiet', root, { remote: `${catcher.base}/in/s/${status}` });

    assert.equal(said.queued, '0');
    assert.equal(catcher.requests.length, 1, 'one attempt and no retry');
    assert.deepEqual(queueLines(root), []);
  });
}

test('429: the batch is kept and tried again at the next scheduled send, not hammered', { skip }, async () => {
  catcher.clear();
  const root = freshRoot();
  const { said } = await run('refused', root, { remote: `${catcher.base}/in/s/429` });

  assert.equal(said.last_status, '429');
  assert.equal(said.queued, '26');
  assert.equal(queueLines(root).length, 26);

  // In 3.7 seconds: one send because 20 were waiting, then the scheduled ones at 1 and 3 seconds.
  assert.ok(catcher.requests.length >= 2 && catcher.requests.length <= 3, `${catcher.requests.length} requests`);
  assert.ok(catcher.requests.every((r) => r.json.events.length === 25 && r.json.events[0].event === 'first_run'), 'the same batch each time');
});

test('410: the client stops for good and clears its queue', { skip }, async () => {
  catcher.clear();
  const root = freshRoot();
  const first = await run('quiet', root, { remote: `${catcher.base}/in/s/410` });

  assert.equal(first.said.queued, '0');
  assert.equal(catcher.requests.length, 1);
  assert.deepEqual(queueLines(root), []);

  const second = await run('quiet', root, { remote: `${catcher.base}/in/s/410` });
  assert.equal(second.said.recording, 'false');
  assert.equal(second.said.sends, '0');
  assert.equal(catcher.requests.length, 1, 'nothing after a 410, in this run or the next');
  assert.deepEqual(queueLines(root), []);
});

test('a redirect is not followed', { skip }, async () => {
  catcher.clear();
  const root = freshRoot();
  await run('quiet', root, { remote: `${catcher.base}/in/redirect` });

  assert.ok(catcher.requests.length >= 1);
  assert.ok(catcher.requests.every((r) => r.path === '/in/redirect'), 'the batch went to an address the developer did not set');
  assert.equal(queueLines(root).length, 3, 'kept for the next scheduled send');
});

test('a remote that is not allowed makes the client silent', { skip }, async () => {
  catcher.clear();
  const root = freshRoot();

  const plain = await run('quiet', root, { remote: `${catcher.base}/in/ok`, env: { OPA_REMOTE: 'http://example.com/in/abc' } });
  assert.equal(plain.said.usable, 'false');
  assert.match(plain.said.problem, /Plain HTTP/);
  assert.equal(plain.said.sends, '0');
  assert.equal(catcher.requests.length, 0);
  assert.ok(!fs.existsSync(path.join(root, 'example-audio')), 'a client that is not usable writes nothing');

  const checks = spawnSync(bin, ['remote-check'], { encoding: 'utf8' }).stdout;
  assert.match(checks, /remote ok http:\/\/localhost:8131\/in\/abc/);
  assert.match(checks, /remote ok http:\/\/127\.0\.0\.1:8131\/in\/abc/);
  assert.match(checks, /remote ok http:\/\/\[::1\]:8131\/in\/abc/);
  assert.match(checks, /remote no http:\/\/example\.com\/in\/abc/);
  assert.match(checks, /remote no http:\/\/localhost\.example\.com\/in\/abc/);
  assert.match(checks, /remote no http:\/\/192\.168\.1\.10\/in\/abc/);
  assert.match(checks, /remote no http:\/\/user@localhost\/in\/abc/);
  assert.match(checks, /hosted=https:\/\/audiopluginanalytics\.com\/in\/abc123\r?\n/);
  assert.match(checks, /hosted_bad=\r?\n/);
  assert.match(checks, /install_ids_valid=true/);
});

test('a run that dies is reported as `crashed` at the next launch, once', { skip }, async () => {
  catcher.clear();
  const root = freshRoot();

  const victim = await run('crash-victim', root, { remote: `${catcher.base}/in/ok` });
  assert.equal(victim.status, 3);
  assert.equal(markers(root).length, 1, 'the marker of the dead run stays behind');
  const before = catcher.requests.length;

  await run('session', root, { remote: `${catcher.base}/in/ok`, args: ['1.4.0'] });
  assertAllValid();

  const crashed = catcher.requests.slice(before).flatMap((r) => r.json.events).filter((e) => e.event === 'crashed');
  assert.equal(crashed.length, 1);
  assert.equal(crashed[0].props.reason, 'unknown');
  assert.equal(crashed[0].props.stage, 'exporting');
  assert.ok(crashed[0].props.seconds >= 1 && crashed[0].props.seconds <= 4, `seconds was ${crashed[0].props.seconds}`);
  assert.equal(crashed[0].version, '1.3.9', 'the crash belongs to the version that was running');
  assert.deepEqual(markers(root), []);

  catcher.clear();
  await run('session', root, { remote: `${catcher.base}/in/ok`, args: ['1.4.0'] });
  assert.ok(!names().includes('crashed'), 'a crash is reported once');
});

test('a run still going in another process is not a crash', { skip }, async () => {
  catcher.clear();
  const root = freshRoot();

  const long = spawn(bin, ['long-run', root, `${catcher.base}/in/ok`], { env: environment({}) });
  await new Promise((resolve) => long.stdout.once('data', resolve));

  await run('session', root, { remote: `${catcher.base}/in/ok`, args: ['1.4.0'] });
  await new Promise((resolve) => long.once('exit', resolve));

  assertAllValid();
  assert.ok(!names().includes('crashed'));
  assert.equal(names().filter((n) => n === 'first_run').length, 1);
  assert.deepEqual(markers(root), []);
});

test('dev mode: a line for each event and each send, the dev channel, files of its own', { skip }, async () => {
  catcher.clear();
  const root = freshRoot();
  const { said, status, stdout, stderr } = await run('debug', root, { remote: `${catcher.base}/in/ok` });

  assert.equal(status, 0, stderr);
  assert.equal(said.debug, 'true');
  assertAllValid();

  const lines = stdout.split(/\r?\n/).filter((l) => l.startsWith('log=')).map((l) => l.slice(4));
  const has = (pattern) => assert.ok(lines.some((l) => pattern.test(l)), `no line matches ${pattern}\n${lines.join('\n')}`);

  assert.ok(lines.length > 0 && lines.every((l) => l.startsWith('opa: ')), lines.join('\n'));
  assert.match(lines[0], new RegExp(`^opa: dev mode\\. Product example-synth, install ${said.install_id}, consent unset under notice, remote 127\\.0\\.0\\.1, channel dev, files in .*opa-dev`));

  has(/^opa: recorded first_run$/);
  has(/^opa: recorded launched$/);
  has(/^opa: recorded preset_loaded \{.*"Glass Pad".*\}$/);
  has(/^opa: recorded control_changed \{.*"cutoff".*\}$/);
  has(/^opa: not recorded control_changed: at most one every 60 seconds for cutoff$/);
  has(/^opa: not recorded: "Not A Valid Name" is not a valid event name$/);
  has(/^opa: sent \d+ events? to 127\.0\.0\.1: status 202, removed from the queue$/);
  has(/^opa: consent is now denied$/);
  has(/^opa: the queue is cleared and one opt_out is left to send$/);
  has(/^opa: not recorded after_off: consent is denied$/);

  // The address holds the project key, so only its host is ever written.
  assert.ok(lines.every((l) => !l.includes('/in/')), 'a line shows the remote address');

  // `dev` whatever Options::channel says, and it rides in the context, so no event repeats it.
  assert.ok(catcher.requests.length >= 2);
  assert.ok(catcher.requests.every((r) => r.json.context.channel === 'dev'));
  assert.ok(catcher.events().every((e) => e.channel === undefined));
  assert.deepEqual(names().slice(-1), ['opt_out']);

  assert.ok(fs.existsSync(path.join(root, 'example-audio', 'opa-dev', 'example-synth', 'install.txt')));
  assert.ok(!fs.existsSync(path.join(root, 'example-audio', 'opa')), 'dev mode must not touch the released product\'s folder');
});

test('OPA_DEBUG=1 switches dev mode on from outside and leaves the released product alone', { skip }, async () => {
  catcher.clear();
  const root = freshRoot();
  const remote = `${catcher.base}/in/ok`;

  const released = await run('session', root, { remote });
  assert.ok(!/opa: /.test(released.stderr), 'a run that is not in dev mode writes no lines');
  assert.equal(catcher.requests[0].json.context.channel, undefined);
  catcher.clear();

  const dev = await run('session', root, { remote, env: { OPA_DEBUG: '1' } });

  // With no onLog the lines go to juce::Logger: standard error on macOS and Linux, the debugger's output on
  // Windows, where this test cannot read them.
  if (!windows) {
    assert.match(dev.stderr, /opa: dev mode\. Product example-synth/);
    assert.match(dev.stderr, /opa: recorded step_done/);
    assert.match(dev.stderr, /opa: sent \d+ events? to 127\.0\.0\.1: status 202/);
  }

  assert.notEqual(dev.said.install_id, released.said.install_id, 'dev mode has an Install ID of its own');
  assert.ok(catcher.requests.every((r) => r.json.context.channel === 'dev' && r.json.context.install_id === dev.said.install_id));
  assert.equal(names().filter((n) => n === 'first_run').length, 1, 'a first run of its own');
  assertAllValid();
  catcher.clear();

  const again = await run('session', root, { remote });
  assert.equal(again.said.install_id, released.said.install_id);
  assert.ok(catcher.requests.every((r) => r.json.context.channel === undefined));
});
