// Open Plugin Analytics: a local catcher.
// Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.
//
// A small receiver for tests and for trying a client on your own machine. It checks every batch against
// schema/batch.schema.json and keeps what it received in memory. It stores nothing on disk.
//
//   node kit/tests/catcher.mjs 8787
//   OPA_REMOTE=http://127.0.0.1:8787/in/ok  (then start your product)
//
// Addresses:
//   POST /in/ok          answers 202 {"accepted": n}, or 422 when the batch does not match the schema
//   POST /in/s/<status>  answers with that status, to try a client against 400, 410, 429 or 500
//   POST /in/redirect    answers 307 to /in/ok, which a client must not follow
//   GET  /in/<anything>  answers with a remote description (SPEC.md 6.2)
//
// It needs ajv 8. Run `npm install` in this folder, or set OPA_AJV to an ajv folder you already have.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

export const repoRoot = path.resolve(here, '..', '..');

/** The console program that kit/tests/juce builds, or undefined when it is not built. OPA_JUCE_TEST_BIN wins. */
export function findJuceTestProgram() {
  const folder = path.join(repoRoot, 'kit', 'tests', 'juce', 'build', 'OpaJuceTest_artefacts');
  const names = process.platform === 'win32' ? ['OpaJuceTest.exe', 'opa-juce-test.exe'] : ['OpaJuceTest', 'opa-juce-test'];
  const built = ['Debug', 'Release', ''].flatMap((config) => names.map((name) => path.join(folder, config, name)));

  return [process.env.OPA_JUCE_TEST_BIN, ...built].filter(Boolean).find((candidate) => fs.existsSync(candidate));
}

function loadAjv2020() {
  const places = [];

  if (process.env.OPA_AJV) {
    places.push(path.join(process.env.OPA_AJV, 'dist', '2020.js'));
  }

  places.push('ajv/dist/2020.js');

  for (const place of places) {
    try {
      const loaded = require(place);
      return loaded.default || loaded.Ajv2020 || loaded;
    } catch {
      // try the next place
    }
  }

  throw new Error('ajv was not found. Run `npm install` in kit/tests, or set OPA_AJV to an ajv folder.');
}

export function makeValidators() {
  const Ajv2020 = loadAjv2020();
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const read = (name) => JSON.parse(fs.readFileSync(path.join(repoRoot, 'schema', name), 'utf8'));

  ajv.addSchema(read('apa.schema.json'));

  return {
    batch: ajv.compile(read('batch.schema.json')),
    remote: ajv.compile(read('remote.schema.json')),
    apa: ajv.getSchema('https://raw.githubusercontent.com/sournd/open-plugin-analytics/main/schema/apa.schema.json'),
    apaPart: ajv.compile(read('apa-part.schema.json')),
  };
}

const description = {
  spec: '0.1',
  operator: 'Local catcher',
  privacy_url: 'https://example.com/privacy',
  erasure_contact: 'privacy@example.com',
  consent_model: 'opt_in',
  retention_days: 1,
  stores_ip: false,
};

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Accept-Language',
};

/** Starts a catcher. `requests` fills up with one entry for each POST. */
export async function startCatcher({ port = 0, log = null } = {}) {
  const validate = makeValidators().batch;
  const requests = [];

  const server = http.createServer((request, response) => {
    const chunks = [];

    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const send = (status, body, extra = {}) => {
        response.writeHead(status, { 'Content-Type': 'application/json', ...cors, ...extra });
        response.end(body === null ? '' : JSON.stringify(body));
      };

      const url = request.url || '/';

      if (request.method === 'OPTIONS') {
        return send(204, null);
      }

      if (request.method === 'GET' && url.startsWith('/in/')) {
        return send(200, description);
      }

      if (request.method !== 'POST' || !url.startsWith('/in/')) {
        return send(404, { error: 'Unknown address.' });
      }

      const raw = Buffer.concat(chunks);
      let json = null;

      try {
        json = JSON.parse(raw.toString('utf8'));
      } catch {
        json = null;
      }

      const valid = json !== null && validate(json) === true;
      const errors = valid ? [] : (validate.errors || [{ message: 'not JSON' }]).map((e) => `${e.instancePath || '/'} ${e.message}`);
      const forced = /^\/in\/s\/(\d{3})/.exec(url);
      const entry = { at: Date.now(), path: url, headers: request.headers, bytes: raw.length, body: raw.toString('utf8'), json, valid, errors, status: 0 };

      requests.push(entry);

      if (url.startsWith('/in/redirect')) {
        entry.status = 307;
        return send(307, null, { Location: '/in/ok' });
      }

      if (forced) {
        entry.status = Number(forced[1]);
      } else {
        entry.status = valid ? 202 : 422;
      }

      if (log) {
        log(entry);
      }

      if (entry.status === 202) {
        return send(202, { accepted: json.events.length });
      }

      return send(entry.status, { error: errors.join('; ') || `Answering ${entry.status} as asked.` });
    });
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    base,
    requests,
    events: () => requests.flatMap((r) => (r.json && Array.isArray(r.json.events) ? r.json.events : [])),
    clear: () => requests.splice(0, requests.length),
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const catcher = await startCatcher({
    port: Number(process.argv[2] || 8787),
    log: (entry) => {
      const names = entry.json && Array.isArray(entry.json.events) ? entry.json.events.map((e) => e.event).join(', ') : '';
      console.log(`${entry.status} ${entry.path} ${entry.valid ? 'valid' : 'NOT VALID: ' + entry.errors.join('; ')} [${names}]`);
    },
  });

  console.log(`Catching at ${catcher.base}/in/ok`);
}
