// Open Plugin Analytics: tests for the apa folder schemas (SPEC.md section 6.3).
// Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.
//
// Checks the worked example in examples/apa against schema/apa.schema.json and schema/apa-part.schema.json,
// the folder-wide rules the schemas cannot see, and that the broken example fails.
//
//   node --test kit/tests/apa.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeValidators, repoRoot } from './catcher.mjs';

const { apa, apaPart } = makeValidators();
const read = (...parts) => JSON.parse(fs.readFileSync(path.join(repoRoot, ...parts), 'utf8'));

function readFolder(folder) {
  const manifest = read(folder, 'apa.json');
  const parts = (manifest.parts ?? []).map((name) => ({ name, body: read(folder, name) }));

  return { manifest, parts };
}

test('the example manifest passes its schema', () => {
  const { manifest } = readFolder('examples/apa');

  assert.equal(apa(manifest), true, JSON.stringify(apa.errors, null, 2));
});

test('every part the example lists passes the part schema', () => {
  const { parts } = readFolder('examples/apa');

  assert.ok(parts.length > 0);

  for (const part of parts) {
    assert.equal(apaPart(part.body), true, `${part.name}: ${JSON.stringify(apaPart.errors, null, 2)}`);
  }
});

test('no key is defined twice across the example folder, and every group an event names exists', () => {
  const { manifest, parts } = readFolder('examples/apa');
  const files = [{ name: 'apa.json', body: manifest }, ...parts];
  const seen = { groups: new Map(), events: new Map(), props: new Map(), channels: new Map() };

  for (const file of files) {
    for (const section of Object.keys(seen)) {
      for (const key of Object.keys(file.body[section] ?? {})) {
        assert.ok(!seen[section].has(key), `${section}.${key} is in ${seen[section].get(key)} and ${file.name}`);
        seen[section].set(key, file.name);
      }
    }
  }

  for (const file of files) {
    for (const [name, event] of Object.entries(file.body.events ?? {})) {
      if (event.group !== undefined) {
        assert.ok(seen.groups.has(event.group), `events.${name}.group names ${event.group}, which no file defines`);
      }
    }
  }
});

test('the broken example fails, naming the event and the part path', () => {
  assert.equal(apa(read('examples', 'invalid-apa.json')), false);

  const where = apa.errors.map((error) => `${error.instancePath} ${error.message}`).join('\n');

  assert.match(where, /\/events/);
  assert.match(where, /\/parts\/0/);
});

test('a part cannot carry products, spec or more parts', () => {
  assert.equal(apaPart({ products: { x: { name: 'X' } } }), false);
  assert.equal(apaPart({ spec: '0.1', props: { a: { label: 'A' } } }), false);
  assert.equal(apaPart({ parts: ['more.json'] }), false);
  assert.equal(apaPart({}), false);
});

test('labels, value lists and summaries keep to their limits', () => {
  const base = { spec: '0.1', products: { 'example-synth': { name: 'Example Synth' } } };

  assert.equal(apa({ ...base, props: { a: { label: 'x'.repeat(65) } } }), false);
  assert.equal(apa({ ...base, props: { a: { label: 'A', summary: 'median' } } }), false);
  assert.equal(apa({ ...base, props: { a: { label: 'A', values: { one: '' } } } }), false);
  assert.equal(apa({ ...base, products: { 'example-synth': { name: 'X', url: 'http://example.com' } } }), false);
  assert.equal(apa({ ...base, parts: ['apa.json'] }), false);
  assert.equal(apa({ ...base, props: { a: { label: 'A', type: 'number', summary: 'range', unit: 'ms' } } }), true);
});
