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

test('a folder may describe only the developer, but must describe something', () => {
  const developer = { name: 'Example Audio', accent: '#2563EB', links: { github: 'https://github.com/example-audio' } };

  assert.equal(apa({ spec: '0.1', developer }), true, JSON.stringify(apa.errors, null, 2));
  assert.equal(apa({ spec: '0.1' }), false);
});

test('pictures are png, jpeg or webp in the folder, images carry alt text, colours and links are checked', () => {
  const base = { spec: '0.1', products: { 'example-synth': { name: 'Example Synth' } } };
  const product = (extra) => ({ ...base, products: { 'example-synth': { name: 'Example Synth', ...extra } } });

  assert.equal(apa(product({ icon: 'icon.svg' })), false);
  assert.equal(apa(product({ icon: '../icon.png' })), false);
  assert.equal(apa(product({ images: [{ file: 'images/a.png' }] })), false);
  assert.equal(apa(product({ images: Array.from({ length: 7 }, (_, i) => ({ file: `images/a${i}.png`, alt: 'A' })) })), false);
  assert.equal(apa({ ...base, developer: { name: 'X', accent: 'blue' } }), false);
  assert.equal(apa({ ...base, developer: { name: 'X', links: { github: 'http://github.com/x' } } }), false);
  assert.equal(apa(product({ icon: 'icon.webp', images: [{ file: 'images/main.jpg', alt: 'Main page' }] })), true);
});

test('every picture the example names is in the folder, and the icon and logo are square', () => {
  const { manifest } = readFolder('examples/apa');
  const files = [
    manifest.developer.logo,
    ...Object.values(manifest.products).flatMap((p) => [p.icon, ...(p.images ?? []).map((i) => i.file)]),
  ].filter(Boolean);

  for (const file of files) {
    const bytes = fs.readFileSync(path.join(repoRoot, 'examples/apa', file));
    assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], `${file} is not a PNG`);
  }

  for (const file of [manifest.developer.logo, manifest.products['example-synth'].icon]) {
    const bytes = fs.readFileSync(path.join(repoRoot, 'examples/apa', file));
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    assert.ok(width === height && width >= 128, `${file} is ${width}x${height}`);
  }
});

test('a hotspot can name an event, narrowed to one prop value only with both', () => {
  const base = { spec: '0.1', products: { 'example-synth': { name: 'Example Synth' } } };
  const spot = (extra) => ({ ...base, products: { 'example-synth': { name: 'Example Synth', images: [{ file: 'images/main.png', alt: 'Main', hotspots: [{ x: 0.1, y: 0.1, w: 0.1, h: 0.1, ...extra }] }] } } });

  assert.equal(apa(spot({ event: 'view_changed' })), true, JSON.stringify(apa.errors));
  assert.equal(apa(spot({ event: 'view_changed', prop: 'view', value: 'simple' })), true, JSON.stringify(apa.errors));
  assert.equal(apa(spot({ event: 'scope_toggled', prop: 'on', value: 1 })), true, JSON.stringify(apa.errors));
  assert.equal(apa(spot({ event: 'view_changed', prop: 'view' })), false);
  assert.equal(apa(spot({ control: 'cutoff', prop: 'view', value: 'x' })), false);
  assert.equal(apa(spot({ event: 'View Changed' })), false);
  assert.equal(apa(spot({ event: 'view_changed', control: 'cutoff' })), false);
});

test('a control hotspot may end in a star, to match an open-ended family of controls', () => {
  const m = { spec: '0.1', products: { 'example-synth': { name: 'Example Synth', images: [{ file: 'images/main.png', alt: 'Main', hotspots: [{ control: 'Macro: *', x: 0.1, y: 0.1, w: 0.1, h: 0.1 }] }] } } };

  assert.equal(apa(m), true, JSON.stringify(apa.errors));
});

test('a product may list parts that describe it alone, and a part is never listed twice', () => {
  const m = (parts, top) => ({ spec: '0.1', products: { 'example-synth': { name: 'Example Synth', parts }, 'example-fx': { name: 'Example FX' } }, ...(top ? { parts: top } : {}) });

  assert.equal(apa(m(['synth-events.json'], ['shared.json'])), true, JSON.stringify(apa.errors));
  assert.equal(apa(m(['synth-events.json', 'synth-events.json'])), false);
  assert.equal(apa(m(['apa.json'])), false);
  assert.equal(apa(m(['Synth Events.json'])), false);
  assert.equal(apa(m(Array.from({ length: 21 }, (_, i) => `p${i}.json`))), false);
});

test('a prop may name the control whose setting it holds', () => {
  const m = (prop) => ({ spec: '0.1', products: { 'example-synth': { name: 'Example Synth' } }, events: { config_snapshot: { label: 'Settings snapshot', props: { sub_g: prop } } }, props: { sub_g: { label: 'Sub gain', control: 'sub_gain' } } });

  assert.equal(apa(m({})), true, JSON.stringify(apa.errors));
  assert.equal(apa(m({ control: 'sub_gain' })), true, JSON.stringify(apa.errors));
  assert.equal(apa(m({ control: '' })), false);
  assert.equal(apa(m({ control: 'x'.repeat(65) })), false);
  assert.equal(apaPart({ props: { sub_g: { label: 'Sub gain', control: 'sub_gain' } } }), true, JSON.stringify(apaPart.errors));
});
