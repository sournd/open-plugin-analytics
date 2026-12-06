// Open Plugin Analytics: tests for the installer scripts.
// Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.
//
// Runs kit/installer/opa-install.sh against the local catcher, under sh and under dash when it is there,
// and kit/installer/opa-install.ps1 under Windows PowerShell. Each script runs only on the systems it is for,
// and the same tests are put to both.
//
//   node --test kit/tests/installer.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { after, before, test } from 'node:test';
import { findJuceTestProgram, repoRoot, startCatcher } from './catcher.mjs';

const windows = process.platform === 'win32';
const shellScript = path.join(repoRoot, 'kit/installer/opa-install.sh');
const powerShellScript = path.join(repoRoot, 'kit/installer/opa-install.ps1');
const juceBin = findJuceTestProgram();

// The tests are written with the shell script's options. This is what PowerShell calls each of them.
const powerShellNames = {
  '--product': '-Product', '--developer': '-Developer', '--version': '-Version', '--key': '-Key', '--remote': '-Remote',
  '--data-root': '-DataRoot', '--consent': '-Consent', '--consent-model': '-ConsentModel', '--formats': '-Formats',
  '--seconds': '-Seconds', '--reason': '-Reason', '--channel': '-Channel', '--share-across-products': '-ShareAcrossProducts',
  '--debug': '-DevMode', '--verbose': '-Verbose',
};

const flavours = [
  ...['sh', ...(fs.existsSync('/bin/dash') ? ['/bin/dash'] : [])].map((shell) => ({
    name: shell,
    skip: windows ? 'the shell script is for macOS and Linux' : false,
    command: shell,
    lead: [shellScript],
    option: (word) => word,
    os: process.platform === 'darwin' ? 'macos' : 'linux',
  })),
  {
    name: 'powershell',
    skip: windows ? false : 'the PowerShell script is for Windows',
    command: 'powershell.exe',
    lead: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', powerShellScript],
    option: (word) => powerShellNames[word] || word,
    os: 'windows',
  },
];

const installIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let catcher;

before(async () => { catcher = await startCatcher(); });
after(async () => { await catcher.close(); });

function exec(command, args, env) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env });
    const result = { stdout: '', stderr: '', status: null };

    child.stdout.on('data', (d) => { result.stdout += d; });
    child.stderr.on('data', (d) => { result.stderr += d; });
    child.once('close', (status) => resolve({ ...result, status }));
  });
}

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  if (!('DO_NOT_TRACK' in extra)) { delete env.DO_NOT_TRACK; }
  if (!('OPA_REMOTE' in extra)) { delete env.OPA_REMOTE; }
  if (!('OPA_DEBUG' in extra)) { delete env.OPA_DEBUG; }
  return env;
}

const base = (root, remote) => ['--product', 'example-synth', '--developer', 'example-audio', '--version', '1.4.0', '--data-root', root, '--remote', remote, '--verbose'];

function readInstall(root, shared = false) {
  const file = path.join(root, 'example-audio', 'opa', ...(shared ? [] : ['example-synth']), 'install.txt');
  return Object.fromEntries(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

function assertAllValid() {
  for (const r of catcher.requests) {
    assert.equal(r.valid, true, `a batch did not match the schema: ${r.errors.join('; ')}\n${r.body}`);
    assert.match(r.headers['content-type'] || '', /^application\/json/);
    assert.ok(!('cookie' in r.headers));
    assert.match(r.headers['user-agent'], /^opa-(installer|juce)\/0\.1$/);
    assert.equal(r.headers['accept-language'], 'en');
  }
}

for (const flavour of flavours) {
  const { name, skip } = flavour;

  /** Runs the script with the shell script's options, whichever script it is. Both write their lines to
      standard error: `said` is that. */
  const call = async (args, env = {}) => {
    const result = await exec(flavour.command, [...flavour.lead, ...args.map(flavour.option)], cleanEnv(env));
    return { ...result, said: result.stderr };
  };

  const run = (root, action, extra = [], { remote = `${catcher.base}/in/ok`, env = {} } = {}) => call([action, ...base(root, remote), ...extra], env);
  const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), 'opa-installer-'));
  const events = () => catcher.events();

  test(`${name}: under opt_in it makes the Install ID and sends nothing without consent`, { skip }, async () => {
    catcher.clear();
    const root = fresh();
    const started = await run(root, 'started');
    const finished = await run(root, 'finished', ['--formats', 'vst3,au']);

    assert.equal(started.status, 0);
    assert.equal(finished.status, 0);
    assert.equal(started.stdout, '', 'nothing on standard output, ever');
    assert.equal(catcher.requests.length, 0);
    assert.match(finished.said, /opt_in and no consent yet: nothing sent/);

    // Without --verbose it says nothing at all.
    const unasked = await call(['started', ...base(root, `${catcher.base}/in/ok`).filter((word) => word !== '--verbose')]);
    assert.equal(unasked.status, 0);
    assert.equal(unasked.stdout + unasked.stderr, '');

    const install = readInstall(root);
    assert.match(install.install_id, installIdPattern);
    assert.equal(install.consent, 'unset');
    assert.deepEqual(fs.readdirSync(path.join(root, 'example-audio', 'opa', 'example-synth')), ['install.txt']);
  });

  test(`${name}: with consent it sends install_started and install_finished, as an installer`, { skip }, async () => {
    catcher.clear();
    const root = fresh();

    await run(root, 'started', ['--consent', 'granted', '--channel', 'direct']);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await run(root, 'finished', ['--formats', 'vst3,au,standalone', '--channel', 'direct']);
    assertAllValid();

    const install = readInstall(root);
    assert.equal(install.consent, 'granted', 'the choice made in the installer is stored for the product');
    assert.equal(catcher.requests.length, 2);

    const context = catcher.requests[1].json.context;
    assert.equal(context.product, 'example-synth');
    assert.equal(context.kind, 'installer');
    assert.equal(context.version, '1.4.0');
    assert.equal(context.install_id, install.install_id);
    assert.equal(context.os, flavour.os);
    assert.equal(context.channel, 'direct');
    assert.equal(catcher.requests[0].json.context.install_id, install.install_id);

    assert.deepEqual(events()[0], { event: 'install_started', ts: events()[0].ts });
    assert.equal(events()[1].event, 'install_finished');
    assert.equal(events()[1].props.formats, 'vst3,au,standalone');
    assert.ok(events()[1].props.seconds >= 1 && events()[1].props.seconds <= 10, 'seconds are counted from "started"');

    catcher.clear();
    await run(root, 'finished', ['--formats', 'vst3', '--seconds', '41']);
    assert.deepEqual(events()[0].props, { formats: 'vst3', seconds: 41 });

    catcher.clear();
    await run(root, 'finished', ['--formats', 'C:\\Program Files\\VST3']);
    assert.equal(catcher.requests.length, 0, 'a formats value that is not a plain list is not sent');
  });

  test(`${name}: install_failed carries one of the developer's labels, or other`, { skip }, async () => {
    catcher.clear();
    const root = fresh();

    await run(root, 'failed', ['--consent', 'granted', '--reason', 'disk_full']);
    await run(root, 'failed', ['--reason', 'cp: /Users/bob/Music: Permission denied']);
    await run(root, 'failed');
    await run(root, 'uninstalled');
    assertAllValid();

    assert.deepEqual(events().map((e) => [e.event, e.props]), [
      ['install_failed', { reason: 'disk_full' }], ['install_failed', { reason: 'other' }], ['install_failed', { reason: 'other' }], ['uninstalled', undefined],
    ]);
    assert.ok(!JSON.stringify(catcher.requests.map((r) => r.body)).includes('bob'));
  });

  test(`${name}: under notice it sends before a choice, and a no gets one opt_out, then silence`, { skip }, async () => {
    catcher.clear();
    const root = fresh();

    await run(root, 'started', ['--consent-model', 'notice']);
    assert.deepEqual(events().map((e) => e.event), ['install_started']);

    await run(root, 'finished', ['--consent-model', 'notice', '--formats', 'vst3', '--consent', 'denied']);
    assertAllValid();
    assert.deepEqual(events().map((e) => e.event), ['install_started', 'opt_out']);
    assert.equal(readInstall(root).consent, 'denied');

    await run(root, 'finished', ['--consent-model', 'notice', '--formats', 'vst3']);
    await run(root, 'uninstalled', ['--consent-model', 'notice']);
    assert.equal(catcher.requests.length, 2, 'nothing after the opt_out');

    // A no before anything was sent owes no opt_out.
    catcher.clear();
    const other = fresh();
    await run(other, 'started', ['--consent-model', 'notice', '--consent', 'denied']);
    assert.equal(catcher.requests.length, 0);
    assert.equal(readInstall(other).consent, 'denied');
  });

  test(`${name}: DO_NOT_TRACK, a remote that is not allowed and bad arguments all send nothing`, { skip }, async () => {
    catcher.clear();
    const root = fresh();

    const dnt = await run(root, 'started', ['--consent', 'granted'], { env: { DO_NOT_TRACK: '1' } });
    assert.match(dnt.said, /DO_NOT_TRACK is set/);

    const plain = await run(root, 'started', ['--consent', 'granted'], { remote: 'http://example.com/in/abc' });
    assert.match(plain.said, /plain HTTP is allowed only/);

    const lookalike = await run(root, 'started', ['--consent', 'granted'], { remote: 'http://localhost.example.com/in/abc' });
    assert.match(lookalike.said, /plain HTTP is allowed only/);

    const bad = await call(['started', '--product', 'Not A Slug', '--developer', 'example-audio', '--remote', `${catcher.base}/in/ok`, '--data-root', root, '--verbose']);
    assert.match(bad.said, /-product must be a slug/i);

    const unknown = await call(['explode']);
    const nothing = await call([]);

    for (const result of [dnt, plain, lookalike, bad, unknown, nothing]) {
      assert.equal(result.status, 0, 'the script must never fail an installer');
    }

    assert.equal(catcher.requests.length, 0);
  });

  test(`${name}: the remote can be the hosted default, your own, or a test override`, { skip }, async () => {
    catcher.clear();
    const root = fresh();

    const override = await call(['started', '--product', 'example-synth', '--developer', 'example-audio', '--key', 'abc123', '--consent', 'granted', '--data-root', root, '--verbose'], { OPA_REMOTE: `${catcher.base}/in/ok` });
    assert.match(override.said, /install_started sent to 127\.0\.0\.1: 202/);
    assert.equal(catcher.requests.length, 1);

    // Nothing listens on port 9: the script gives up quietly and still exits 0.
    const dead = await run(root, 'started', [], { remote: 'http://127.0.0.1:9/in/nobody' });
    assert.equal(dead.status, 0);
    assert.match(dead.said, /install_started sent to 127\.0\.0\.1: (000|no answer)/);

    const redirected = await run(root, 'started', [], { remote: `${catcher.base}/in/redirect` });
    assert.match(redirected.said, /: 307/);
    assert.ok(catcher.requests.slice(1).every((r) => r.path === '/in/redirect'), 'a redirect is not followed');
  });

  test(`${name}: one Install ID for all of a developer's products, when asked`, { skip }, async () => {
    catcher.clear();
    const root = fresh();

    await run(root, 'started', ['--consent', 'granted', '--share-across-products']);
    const shared = readInstall(root, true);
    assert.match(shared.install_id, installIdPattern);
    assert.ok(!fs.existsSync(path.join(root, 'example-audio', 'opa', 'example-synth', 'install.txt')));
    assert.equal(catcher.requests[0].json.context.install_id, shared.install_id);
  });

  test(`${name}: dev mode keeps files of its own, sends the dev channel and prints the batch`, { skip }, async () => {
    catcher.clear();
    const root = fresh();
    const devInstall = path.join(root, 'example-audio', 'opa-dev', 'example-synth', 'install.txt');

    const real = await run(root, 'started', ['--consent', 'granted', '--channel', 'direct']);
    assert.ok(!/dev mode|opa: batch/.test(real.said));
    assert.equal(catcher.requests[0].json.context.channel, 'direct');
    assert.ok(!fs.existsSync(devInstall));
    catcher.clear();

    const dev = await run(root, 'finished', ['--consent', 'granted', '--formats', 'vst3', '--channel', 'direct', '--debug']);
    assert.equal(dev.status, 0);
    assert.match(dev.said, /opa: dev mode\. Channel dev, files in .*opa-dev/);
    assert.match(dev.said, /opa: batch \{"spec":"0\.1",.*\}\r?$/m, 'the batch is one whole line');
    assert.match(dev.said, /install_finished sent to 127\.0\.0\.1: 202/);
    assertAllValid();

    const context = catcher.requests[0].json.context;
    assert.equal(context.channel, 'dev', '`dev` whatever --channel says');
    assert.notEqual(context.install_id, readInstall(root).install_id, 'dev mode has an Install ID of its own');
    assert.match(fs.readFileSync(devInstall, 'utf8'), new RegExp(`^install_id=${context.install_id}$`, 'm'));
    catcher.clear();

    // OPA_DEBUG=1 is the same as --debug, and it speaks without --verbose.
    const viaEnv = await call(['started', '--product', 'example-synth', '--developer', 'example-audio', '--consent', 'granted', '--data-root', root, '--remote', `${catcher.base}/in/ok`], { OPA_DEBUG: '1' });
    assert.match(viaEnv.said, /opa: dev mode\./);
    assert.equal(catcher.requests[0].json.context.channel, 'dev');
    assert.equal(catcher.requests[0].json.context.install_id, context.install_id);
  });

  test(`${name}: in dev mode the product's own client still finds what the installer left`, { skip: skip || (juceBin ? false : 'the JUCE test program is not built') }, async () => {
    catcher.clear();
    const root = fresh();

    await run(root, 'finished', ['--consent', 'granted', '--formats', 'vst3', '--debug']);
    const product = await exec(juceBin, ['opt-in', root, `${catcher.base}/in/ok`], cleanEnv({ OPA_DEBUG: '1' }));
    assertAllValid();

    assert.match(product.stdout, /needs_prompt=false/, 'the person already chose in the installer');
    assert.deepEqual([...new Set(catcher.requests.map((r) => r.json.context.install_id))].length, 1, 'one installation, one Install ID');
    assert.ok(catcher.requests.every((r) => r.json.context.channel === 'dev'));
    assert.ok(!fs.existsSync(path.join(root, 'example-audio', 'opa')));
  });

  test(`${name}: the product's own client picks up the Install ID and the choice the installer left`, { skip: skip || (juceBin ? false : 'the JUCE test program is not built') }, async () => {
    catcher.clear();
    const root = fresh();

    await run(root, 'finished', ['--consent', 'granted', '--formats', 'vst3']);
    const installed = readInstall(root);

    const product = await exec(juceBin, ['opt-in', root, `${catcher.base}/in/ok`], cleanEnv());
    assertAllValid();

    assert.match(product.stdout, /needs_prompt=false/, 'the person already chose in the installer');
    assert.match(product.stdout, /recording_before=true/);

    const ids = new Set(catcher.requests.map((r) => r.json.context.install_id));
    assert.deepEqual([...ids], [installed.install_id], 'one installation, one Install ID');
    assert.deepEqual([...new Set(catcher.requests.map((r) => r.json.context.kind))], ['installer', 'plugin']);
    assert.deepEqual(catcher.events().map((e) => e.event), ['install_finished', 'first_run', 'launched', 'before_consent', 'after_consent']);
  });
}
