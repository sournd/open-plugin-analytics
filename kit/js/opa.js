/*!
 * Open Plugin Analytics: the JavaScript client, for add-ons that are web pages.
 * Follows SPEC.md 0.1, sections 3 to 7.
 * Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.
 *
 * One file, no dependencies, ES2019. It is a classic script, so it also loads from file://
 * where modules do not:
 *
 *   <script src="opa.js"></script>
 *   <script>
 *     var analytics = OPA.create({
 *       product: 'example-mixer-panel',
 *       developer: 'example-audio',
 *       remote: OPA.hosted('your-project-key'),
 *       version: '0.5.2',
 *       host: 'example-daw',
 *       labels: { panel: ['sounds', 'mixer'], control: ['gain'] }
 *     });
 *     analytics.panelOpened('sounds');
 *   </script>
 */
(function (root, factory) {
  'use strict';

  var api = factory(root);

  if (typeof module === 'object' && module !== null && typeof module.exports === 'object') {
    module.exports = api;
  }

  root.OPA = api;
}(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : typeof global !== 'undefined' ? global : this, function (root) {
  'use strict';

  var SPEC = '0.1';
  var HOSTED_BASE = 'https://audiopluginanalytics.com/in/';

  var SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
  var NAME = /^[a-z][a-z0-9_]{0,63}$/;
  var VERSION = /^[0-9A-Za-z.+_-]{1,32}$/;
  var INSTALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  var KINDS = ['plugin', 'addon', 'app', 'installer'];
  var FORMATS = ['vst3', 'au', 'aax', 'clap', 'lv2', 'standalone', 'addon'];
  var OSES = ['macos', 'windows', 'linux', 'ios', 'android'];
  var CONTEXT_FIELDS = ['version', 'os_version', 'host', 'host_version', 'format', 'channel'];
  var MAX_BODY = 60000;

  var DEFAULT_TIMING = {
    firstSendSeconds: 20,
    intervalSeconds: 3600,
    sendWhenQueued: 20,
    connectTimeoutMs: 8000,
    heartbeatSeconds: 30,
    writeDelayMs: 1500
  };

  // ---------------------------------------------------------------------------------------------
  // Small helpers.

  function nowSeconds() {
    return Math.floor(Date.now() / 1000);
  }

  function isString(v) {
    return typeof v === 'string';
  }

  /** "REAPER" to "reaper", "Example DAW 3" to "example-daw-3". */
  function slugify(text) {
    return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/, '');
  }

  /** A random version 4 UUID (SPEC.md 5.4). Nothing about the device goes in. */
  function makeInstallId() {
    var bytes = new Uint8Array(16);
    var source = root.crypto || (typeof crypto !== 'undefined' ? crypto : null);
    var i;

    if (source && typeof source.getRandomValues === 'function') {
      source.getRandomValues(bytes);
    } else {
      for (i = 0; i < 16; i++) {
        bytes[i] = Math.floor(Math.random() * 256);
      }
    }

    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    var hex = '';

    for (i = 0; i < 16; i++) {
      hex += (bytes[i] + 0x100).toString(16).slice(1);
    }

    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }

  /** SPEC.md 6.1: HTTPS, or plain HTTP on localhost, 127.0.0.1 or [::1] and nowhere else. */
  function checkRemote(candidate) {
    var url = String(candidate || '').trim();
    var secure = /^https:\/\//i.test(url);

    if (!secure && !/^http:\/\//i.test(url)) {
      return { url: '', host: '', problem: 'The remote must be an https:// address.' };
    }

    if (url.length > 2000 || /[\s"<>\\^`{|}]/.test(url)) {
      return { url: '', host: '', problem: 'The remote is not a valid address.' };
    }

    var authority = url.slice(url.indexOf('://') + 3).split(/[/?#]/)[0];
    var host;

    if (authority === '' || authority.indexOf('@') >= 0) {
      return { url: '', host: '', problem: 'The remote is not a valid address.' };
    }

    if (authority.charAt(0) === '[') {
      if (authority.indexOf(']') < 0) {
        return { url: '', host: '', problem: 'The remote is not a valid address.' };
      }

      host = authority.slice(0, authority.indexOf(']') + 1).toLowerCase();
    } else {
      host = authority.split(':')[0].toLowerCase();
    }

    if (host === '') {
      return { url: '', host: '', problem: 'The remote is not a valid address.' };
    }

    var local = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';

    if (!secure && !local) {
      return { url: '', host: '', problem: 'Plain HTTP is allowed only for localhost, 127.0.0.1 and [::1].' };
    }

    return { url: url, host: host, problem: '' };
  }

  /** The system's main language as two lowercase letters (SPEC.md 5.2): `en` from `en-GB`. Never the list. */
  function detectLanguage() {
    var tag = '';

    try {
      if (typeof navigator !== 'undefined' && navigator !== null && isString(navigator.language)) {
        tag = navigator.language;
      } else if (typeof Intl !== 'undefined' && Intl.DateTimeFormat) {
        tag = Intl.DateTimeFormat().resolvedOptions().locale || '';
      }
    } catch (e) {
      tag = '';
    }

    var code = String(tag).split(/[-_]/)[0].toLowerCase();
    return /^[a-z]{2}$/.test(code) ? code : '';
  }

  function detectOs() {
    if (typeof navigator !== 'undefined' && navigator) {
      var ua = String(navigator.userAgent || '');
      var platform = String(navigator.platform || '');

      if (/android/i.test(ua)) { return 'android'; }
      if (/iphone|ipad|ipod/i.test(ua) || (platform === 'MacIntel' && navigator.maxTouchPoints > 1)) { return 'ios'; }
      if (/mac/i.test(platform) || /mac os x/i.test(ua)) { return 'macos'; }
      if (/win/i.test(platform) || /windows/i.test(ua)) { return 'windows'; }
      if (/linux/i.test(platform) || /linux/i.test(ua)) { return 'linux'; }
    }

    if (typeof process !== 'undefined' && process && isString(process.platform)) {
      if (process.platform === 'darwin') { return 'macos'; }
      if (process.platform === 'win32') { return 'windows'; }
      if (process.platform === 'linux') { return 'linux'; }
    }

    return '';
  }

  function environment(name) {
    if (typeof process !== 'undefined' && process && process.env && isString(process.env[name])) {
      return process.env[name].trim();
    }

    return isString(root[name]) ? root[name].trim() : '';
  }

  function doNotTrack() {
    if (environment('DO_NOT_TRACK') === '1') {
      return true;
    }

    return typeof navigator !== 'undefined' && navigator !== null
      && (navigator.doNotTrack === '1' || navigator.globalPrivacyControl === true);
  }

  // ---------------------------------------------------------------------------------------------
  // Text the developer wrote (promise P2).

  function Own(text) {
    this.text = String(text);
  }

  /** States that this runtime string was written by the developer. Use it only when that is true. */
  function own(text) {
    return new Own(text);
  }

  // ---------------------------------------------------------------------------------------------

  // ---------------------------------------------------------------------------------------------
  // A host's own store. In LUNA, `luna.secrets` keeps strings for each add-on in the system's
  // keychain, where the web view's own clean-up cannot reach them.

  function noop() {}

  /** The storage keys that must outlive the page's storage: the Install ID, the choice, the state. */
  function lastingKeys(options) {
    var debug = options.debug === true || (options.allowEnvironmentOverride !== false && environment('OPA_DEBUG') === '1');
    var space = debug ? 'opa-dev.' : 'opa.';
    var developer = String(options.developer || '');
    var product = String(options.product || '');
    var installPrefix = space + developer + '.' + (options.sharing === 'developer' ? '' : product + '.');

    return [installPrefix + 'install_id', installPrefix + 'consent', space + developer + '.' + product + '.state'];
  }

  /**
   * Creates a client inside LUNA. Resolves to the same client `create` gives you.
   *
   * The Install ID, the choice and the client's state are copied to `luna.secrets` as they change, and
   * brought back from there when the page's own storage has lost them. Everything this page stores is
   * also held in memory while it runs, so nothing is lost when the web view clears it mid-run.
   * Where `luna.secrets` is missing, or answers with an error, this is plain `create`.
   */
  function createInLuna(luna, options) {
    options = options || {};

    var secrets = luna && luna.secrets;
    var base = options.storage || null;

    if (!base) {
      try {
        base = root.localStorage || null;
      } catch (e) {
        base = null;
      }
    }

    if (!base || !secrets || typeof secrets.get !== 'function' || typeof secrets.set !== 'function') {
      return Promise.resolve(create(options));
    }

    var lasting = lastingKeys(options);
    var memory = {};

    // What this client stored in an earlier run, held in memory too in case the web view clears it.
    try {
      for (var i = 0; typeof base.key === 'function' && i < base.length; i++) {
        var name = base.key(i);

        if (isString(name) && /^opa(-dev)?\./.test(name)) {
          memory[name] = base.getItem(name);
        }
      }
    } catch (e) {
      memory = {};
    }

    function lastingKey(key) {
      return lasting.indexOf(key) >= 0;
    }

    function keep(key, value) {
      if (!lastingKey(key)) {
        return;
      }

      try {
        var done = value === null || value === '' ? (typeof secrets.delete === 'function' ? secrets.delete(key) : null) : secrets.set(key, value);
        if (done && typeof done.then === 'function') { done.then(noop, noop); }
      } catch (e) {
        // A store that refuses leaves the page's own storage in charge.
      }
    }

    var store = {
      getItem: function (key) {
        var value = null;

        try { value = base.getItem(key); } catch (e) { value = null; }

        if (value === null && Object.prototype.hasOwnProperty.call(memory, key)) {
          value = memory[key];
          try { base.setItem(key, value); } catch (e) { /* the page's storage is full or gone */ }
        }

        return value;
      },
      setItem: function (key, value) {
        value = String(value);
        memory[key] = value;
        base.setItem(key, value);
        keep(key, value);
      },
      removeItem: function (key) {
        delete memory[key];
        try { base.removeItem(key); } catch (e) { /* nothing to remove */ }
        keep(key, null);
      }
    };

    var reads = lasting.map(function (key) {
      try {
        return Promise.resolve(secrets.get(key)).then(function (value) { return value; }, function () { return null; });
      } catch (e) {
        return Promise.resolve(null);
      }
    });

    return Promise.all(reads).then(function (values) {
      lasting.forEach(function (key, i) {
        var kept = values[i];
        var here = null;

        try { here = base.getItem(key); } catch (e) { here = null; }

        if (isString(kept) && kept !== '' && (here === null || here === '')) {
          try { base.setItem(key, kept); } catch (e) { /* the page's storage is full or gone */ }
          memory[key] = kept;
        } else if (isString(here) && here !== '' && kept !== here) {
          keep(key, here);   // stored before this helper was used: copy it across now
        }
      });

      return create(Object.assign({}, options, { storage: store }));
    });
  }

  function hosted(projectKey) {
    return /^[A-Za-z0-9_-]{1,128}$/.test(String(projectKey || '')) ? HOSTED_BASE + projectKey : '';
  }

  function remote(url) {
    return String(url || '').trim();
  }

  function create(options) {
    options = options || {};

    var product = String(options.product || '');
    var developer = String(options.developer || '');
    var model = options.consentModel === 'notice' ? 'notice' : 'opt_in';
    var shared = options.sharing === 'developer';
    var queueCap = Math.max(25, options.queueCap > 0 ? Math.floor(options.queueCap) : 500);
    var timing = Object.assign({}, DEFAULT_TIMING, options.timing || {});
    var onSend = typeof options.onSend === 'function' ? options.onSend : null;

    // Dev mode, for your own machines: `debug: true`, or OPA_DEBUG=1 where OPA_REMOTE is read. It writes a
    // line for each event recorded or refused and for each send attempt (to `onLog`, or to the console),
    // sends `channel` as `dev` whatever `channel` is set to, and keeps its storage keys under `opa-dev.`,
    // so it has an Install ID, a consent choice and a queue of its own. Leave it off in a build you ship.
    var debug = options.debug === true || (options.allowEnvironmentOverride !== false && environment('OPA_DEBUG') === '1');
    var onLog = typeof options.onLog === 'function' ? options.onLog : null;
    var fetchImpl = typeof options.fetch === 'function' ? options.fetch
      : (typeof root.fetch === 'function' ? function (u, i) { return root.fetch(u, i); } : null);

    var version = VERSION.test(String(options.version || '')) ? String(options.version) : '';
    var kind = KINDS.indexOf(options.kind) >= 0 ? options.kind : 'addon';
    var format = FORMATS.indexOf(options.format) >= 0 ? options.format : 'addon';
    var os = OSES.indexOf(options.os) >= 0 ? options.os : detectOs();
    var osVersion = isString(options.osVersion) ? options.osVersion.trim().slice(0, 64) : '';
    var language = options.sendLanguage === false ? '' : (isString(options.language) && /^[a-z]{2}$/.test(options.language) ? options.language : detectLanguage());
    var host = slugify(options.host);
    var hostVersion = isString(options.hostVersion) ? options.hostVersion.trim().slice(0, 64) : '';
    var channel = debug ? 'dev' : (SLUG.test(String(options.channel || '')) ? options.channel : '');

    var labels = {};
    var hostConsent = null;
    var dnt = doNotTrack();
    var problem = '';
    var usable = false;

    var override = options.allowEnvironmentOverride === false ? '' : environment('OPA_REMOTE');
    var where = checkRemote(override !== '' ? override : options.remote);

    var store = options.storage || null;

    if (!store) {
      try {
        store = root.localStorage || null;
      } catch (e) {
        store = null;
      }
    }

    var space = debug ? 'opa-dev.' : 'opa.';
    var installPrefix = space + developer + '.' + (shared ? '' : product + '.');
    var prefix = space + developer + '.' + product + '.';

    var pending = [];
    var pendingTimer = null;
    var held = [];
    var waitForInteraction = options.waitForInteraction !== false;
    var waiting = false;   // true until the person has used the page, when the developer asked to wait
    var lastSeen = {};
    var sending = false;
    var sendAgain = false;
    var holdUntil = 0;
    var timers = [];
    var disposed = false;
    var installId = '';
    var runId = makeInstallId().slice(0, 8);
    var beganAt = nowSeconds();
    var stage = '';
    var markerOn = false;
    var openedAt = 0;
    var panels = {};

    function say(line) {
      if (!debug) {
        return;
      }

      try {
        if (onLog) {
          onLog('opa: ' + line);
        } else if (typeof console !== 'undefined' && console && typeof console.log === 'function') {
          console.log('opa: ' + line);
        }
      } catch (e) {
        // a listener that throws is the listener's problem
      }
    }

    // -------------------------------------------------------------------------------------------
    // Storage. Every read and write is guarded: a store that throws must never break the page.

    function read(key) {
      try {
        var value = store.getItem(key);
        return isString(value) ? value : '';
      } catch (e) {
        return '';
      }
    }

    function write(key, value) {
      try {
        if (value === '' || value === null) {
          store.removeItem(key);
        } else {
          store.setItem(key, value);
        }

        return true;
      } catch (e) {
        return false;
      }
    }

    function readJson(key, fallback) {
      var text = read(key);

      if (text === '') {
        return fallback;
      }

      try {
        var value = JSON.parse(text);
        return value === null || typeof value !== 'object' ? fallback : value;
      } catch (e) {
        return fallback;
      }
    }

    function readState() {
      var state = readJson(prefix + 'state', {});
      return Array.isArray(state) ? {} : state;
    }

    function setState(key, value) {
      var state = readState();

      if (value === '' || value === null) {
        delete state[key];
      } else {
        state[key] = value;
      }

      write(prefix + 'state', JSON.stringify(state));
    }

    function readQueue() {
      var queue = readJson(prefix + 'queue', []);
      return Array.isArray(queue) ? queue.filter(function (item) {
        return item && typeof item === 'object' && item.e && NAME.test(String(item.e.event)) && Number.isInteger(item.e.ts);
      }) : [];
    }

    function writeQueue(queue) {
      write(prefix + 'queue', queue.length === 0 ? '' : JSON.stringify(queue));
    }

    // -------------------------------------------------------------------------------------------
    // Consent (SPEC.md section 4).

    function storedConsent() {
      var value = read(installPrefix + 'consent');
      return value === 'granted' || value === 'denied' ? value : 'unset';
    }

    function effective() {
      if (hostConsent === 'denied') {
        return 'denied';
      }

      var stored = storedConsent();
      return stored === 'unset' && hostConsent === 'granted' ? 'granted' : stored;
    }

    function retired() {
      return readState().retired_remote === where.url;
    }

    function recordingAllowed() {
      if (!usable || disposed || waiting || dnt || retired()) {
        return false;
      }

      var now = effective();
      return now === 'granted' || (now === 'unset' && model === 'notice');
    }

    function whyNot() {
      if (!usable) { return 'the client is not usable'; }
      if (disposed) { return 'the client was disposed'; }
      if (waiting) { return 'the person has not clicked or typed in the page yet'; }
      if (dnt) { return 'do not track is set'; }
      if (retired()) { return 'the remote is retired'; }

      return effective() === 'denied' ? 'consent is denied' : 'consent is not given yet';
    }

    function optOutOnly(queue) {
      return queue.filter(function (item) { return item.e.event === 'opt_out'; });
    }

    /** Promise P4: delete everything queued, leave one `opt_out`, send it now. */
    function purge() {
      pending = [];
      held = [];
      lastSeen = {};

      if (waiting) {
        writeQueue([]);   // no Install ID was made, so nothing was sent and there is nothing to take back
        return;
      }

      writeQueue([{ i: makeInstallId(), e: makeEvent('opt_out', nowSeconds(), null) }]);
      holdUntil = 0;
      say('the queue is cleared and one opt_out is left to send');
      send();
    }

    function consentChanged(before, after) {
      if (before === after) {
        return;
      }

      setState('last_consent', after);
      say('consent is now ' + after);

      if (after === 'denied') {
        purge();
      } else if (after === 'granted') {
        if (before === 'denied' && recordingAllowed()) {
          push(makeEvent('opt_in', nowSeconds(), null));
        }

        if (recordingAllowed()) {
          held.forEach(function (h) { push(makeEvent(h.name, nowSeconds(), h.props)); });
        }

        if (!waiting) {
          held = [];
        }
      }
    }

    function setConsent(choice) {
      if (!usable || (choice !== 'granted' && choice !== 'denied')) {
        return;
      }

      var before = effective();
      write(installPrefix + 'consent', choice);
      consentChanged(before, effective());
    }

    function setHostConsent(choice) {
      if (!usable) {
        return;
      }

      var before = effective();
      hostConsent = choice === 'granted' || choice === 'denied' || choice === 'unset' ? choice : null;
      consentChanged(before, effective());
    }

    /** Brings the queue in line with a choice that changed while this page was not looking. */
    function reconcile() {
      var now = effective();
      var state = readState();
      var known = isString(state.last_consent);

      if (now === 'denied' && known && state.last_consent !== 'denied') {
        setState('last_consent', now);
        purge();
        return;
      }

      if (now === 'denied') {
        var queue = readQueue();
        var kept = optOutOnly(queue);

        if (kept.length !== queue.length) {
          writeQueue(kept);
        }
      } else if (now === 'granted' && known && state.last_consent === 'denied' && recordingAllowed()) {
        push(makeEvent('opt_in', nowSeconds(), null));
      }

      setState('last_consent', now);
    }

    // -------------------------------------------------------------------------------------------
    // Events.

    /** A text value travels when it is on the list for its key, or wrapped in OPA.own. Anything else
        becomes `other`, so a name the person typed cannot leave by accident (promise P2). */
    function textFor(key, value, placeholder) {
      if (value instanceof Own) {
        return value.text.slice(0, 256);
      }

      var list = labels[key];
      return list && list.indexOf(value) >= 0 ? value.slice(0, 256) : (placeholder || 'other');
    }

    function cleanProps(name, props, trusted) {
      var out = {};
      var limit = name === 'config_snapshot' ? 120 : 20;
      var count = 0;

      Object.keys(props || {}).forEach(function (key) {
        var value = props[key];

        if (!NAME.test(key) || count >= limit) {
          return;
        }

        if (typeof value === 'number' && isFinite(value)) {
          out[key] = value;
        } else if (typeof value === 'boolean') {
          out[key] = value;
        } else if (isString(value) || value instanceof Own) {
          out[key] = trusted && isString(value) ? value.slice(0, 256) : textFor(key, value);
        } else {
          return;
        }

        count++;
      });

      return count > 0 ? out : null;
    }

    /** One event as it is queued. It carries the context it happened under, so an event queued before
        an update is still reported with the version it belongs to (SPEC.md 5.1). */
    function makeEvent(name, ts, props) {
      var event = { event: name, ts: ts };

      if (props) { event.props = props; }
      if (version) { event.version = version; }
      if (osVersion) { event.os_version = osVersion; }
      if (host) { event.host = host; }
      if (host && hostVersion) { event.host_version = hostVersion; }
      if (format) { event.format = format; }
      if (channel) { event.channel = channel; }

      return event;
    }

    function makeContext() {
      var context = { product: product, kind: kind };

      if (version) { context.version = version; }
      context.install_id = installId;
      if (os) { context.os = os; }
      if (osVersion) { context.os_version = osVersion; }
      if (language) { context.language = language; }
      if (host) { context.host = host; }
      if (host && hostVersion) { context.host_version = hostVersion; }
      if (format) { context.format = format; }
      if (channel) { context.channel = channel; }

      return context;
    }

    function later(fn, ms) {
      var handle = setTimeout(fn, ms);

      if (handle && typeof handle.unref === 'function') {
        handle.unref();
      }

      timers.push(handle);
      return handle;
    }

    function push(event) {
      if (debug) {
        say('recorded ' + event.event + (event.props ? ' ' + JSON.stringify(event.props) : ''));
      }

      pending.push({ i: makeInstallId(), e: event });

      if (pending.length > queueCap) {
        say('dropped the oldest ' + (pending.length - queueCap) + ': the queue holds at most ' + queueCap);
        pending.splice(0, pending.length - queueCap);
      }

      // Written after a short pause, so a burst is one write to storage and not fifty.
      if (pendingTimer === null) {
        pendingTimer = later(function () {
          pendingTimer = null;
          writePending();

          if (readQueue().length >= timing.sendWhenQueued && Date.now() >= holdUntil) {
            send();
          }
        }, timing.writeDelayMs);
      }
    }

    /** Moves what is waiting in memory into storage (rule C2), dropping the oldest past the cap (C4). */
    function writePending() {
      if (pending.length === 0) {
        return;
      }

      var queue = readQueue().concat(pending);
      pending = [];

      if (queue.length > queueCap) {
        say('dropped the oldest ' + (queue.length - queueCap) + ': the queue holds at most ' + queueCap);
        queue.splice(0, queue.length - queueCap);
      }

      writeQueue(queue);
    }

    function record(name, props, throttleKey, throttleSeconds, trusted) {
      if (!isString(name) || !NAME.test(name)) {
        say('not recorded: "' + String(name).slice(0, 80) + '" is not a valid event name');
        return;
      }

      if (!recordingAllowed()) {
        say('not recorded ' + name + ': ' + whyNot());
        return;
      }

      var now = nowSeconds();

      if (throttleSeconds > 0) {
        var key = name + ':' + throttleKey;

        if (lastSeen[key] !== undefined && now - lastSeen[key] < throttleSeconds) {
          say('not recorded ' + name + ': at most one every ' + throttleSeconds + ' seconds' + (throttleKey ? ' for ' + throttleKey : ''));
          return;
        }

        lastSeen[key] = now;
      }

      push(makeEvent(name, now, cleanProps(name, props, trusted)));
    }

    // -------------------------------------------------------------------------------------------
    // Sending (rule C3, SPEC.md 5.6 and 5.7).

    function buildBatch(queue) {
      var context = makeContext();
      var events = [];
      var ids = [];
      var bytes = 0;

      for (var n = 0; n < queue.length && events.length < 25; n++) {
        var event = Object.assign({}, queue[n].e);

        // A field that matches the batch context says nothing new, so it stays out of the event.
        for (var f = 0; f < CONTEXT_FIELDS.length; f++) {
          if (event[CONTEXT_FIELDS[f]] !== undefined && event[CONTEXT_FIELDS[f]] === context[CONTEXT_FIELDS[f]]) {
            delete event[CONTEXT_FIELDS[f]];
          }
        }

        var size = JSON.stringify(event).length * 3;   // an upper bound on its bytes as UTF-8

        if (size > MAX_BODY) {
          ids.push(queue[n].i);   // too large for any request: dropped, not sent
          continue;
        }

        if (bytes + size > MAX_BODY && events.length > 0) {
          break;
        }

        bytes += size;
        events.push(event);
        ids.push(queue[n].i);
      }

      return { ids: ids, count: events.length, body: JSON.stringify({ spec: SPEC, context: context, events: events }) };
    }

    function removeFromQueue(ids) {
      writeQueue(readQueue().filter(function (item) { return ids.indexOf(item.i) < 0; }));
    }

    /** One POST. Resolves with the HTTP status, or 0 when there was no answer. Never rejects. */
    function post(body) {
      return new Promise(function (resolve) {
        var done = false;
        var controller = typeof AbortController === 'function' ? new AbortController() : null;

        function finish(status) {
          if (!done) {
            done = true;
            clearTimeout(timer);
            resolve(status);
          }
        }

        var timer = setTimeout(function () {
          if (controller) { controller.abort(); }
          finish(0);
        }, timing.connectTimeoutMs);

        var init = {
          method: 'POST',
          // Accept-Language is fixed on purpose: left alone, the browser sends the person's language settings.
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'Accept-Language': 'en' },
          body: body,
          mode: 'cors',
          credentials: 'omit',          // no cookies: nothing but the batch identifies anything
          redirect: 'error',            // SPEC.md 6.1: one address and no other
          cache: 'no-store',
          referrerPolicy: 'no-referrer'
        };

        if (controller) {
          init.signal = controller.signal;
        }

        try {
          fetchImpl(where.url, init).then(function (response) {
            finish(response && typeof response.status === 'number' ? response.status : 0);
          }, function () {
            finish(0);
          });
        } catch (e) {
          finish(0);
        }
      });
    }

    function report(status, events, removed) {
      if (debug) {
        say('sent ' + events + (events === 1 ? ' event to ' : ' events to ') + where.host + ': '
          + (status === 0 ? 'no answer' : 'status ' + status)
          + (status === 410 ? '. The remote is retired: the queue is cleared and nothing more is sent'
            : removed ? ', removed from the queue' : ', kept for the next send'));
      }

      if (onSend) {
        try {
          onSend({ status: status, events: events, removed: removed });
        } catch (e) {
          // a listener that throws is the listener's problem
        }
      }
    }

    /** Two pages of one add-on may be open at once. A short lease in storage keeps them from sending
        the same events twice. It lapses by itself if a page goes away while holding it. */
    function takeLease() {
      var lease = readJson(prefix + 'lease', null);

      if (lease && lease.id !== runId && Date.now() - lease.at < 30000) {
        return false;
      }

      write(prefix + 'lease', JSON.stringify({ id: runId, at: Date.now() }));
      lease = readJson(prefix + 'lease', null);
      return !!lease && lease.id === runId;
    }

    function sendStep(requestsLeft) {
      if (requestsLeft <= 0 || disposed || !usable || dnt || retired()) {
        return Promise.resolve();
      }

      var denied = effective() === 'denied';

      // A choice made in another page since this one last looked.
      if (denied && readState().last_consent !== 'denied') {
        reconcile();
        return Promise.resolve();
      }

      var queue = readQueue();

      // While denied, the single `opt_out` is the only thing that may travel (SPEC.md 4.3).
      if (denied) {
        var kept = optOutOnly(queue);

        if (kept.length !== queue.length) {
          writeQueue(kept);
        }

        queue = kept;
      }

      if (queue.length === 0) {
        return Promise.resolve();
      }

      var batch = buildBatch(queue);

      if (batch.count === 0) {
        removeFromQueue(batch.ids);
        return sendStep(requestsLeft - 1);
      }

      write(prefix + 'lease', JSON.stringify({ id: runId, at: Date.now() }));

      return post(batch.body).then(function (status) {
        if (disposed) {
          return undefined;
        }

        if (status === 410) {
          // Retired: stop for good and clear the queue.
          writeQueue([]);
          pending = [];
          held = [];
          setState('retired_remote', where.url);
          report(status, batch.count, true);
          return undefined;
        }

        if (status === 202 || status === 400 || status === 422) {
          // Stored, or malformed and never to be retried: either way those events leave the queue.
          removeFromQueue(batch.ids);
          report(status, batch.count, true);
          return sendStep(requestsLeft - 1);
        }

        // 429, anything else, or no answer: keep the batch for the next scheduled send.
        holdUntil = Date.now() + timing.intervalSeconds * 1000;
        report(status, batch.count, false);
        return undefined;
      });
    }

    function send() {
      if (!usable || disposed || waiting || !fetchImpl) {
        return Promise.resolve();
      }

      if (sending) {
        sendAgain = true;
        return Promise.resolve();
      }

      writePending();

      if (dnt || retired() || !takeLease()) {
        return Promise.resolve();
      }

      sending = true;
      holdUntil = Math.max(holdUntil, Date.now() + 30000);   // a floor between sends the queue size asks for

      return sendStep(40).then(function () {
        sending = false;
        write(prefix + 'lease', '');

        if (sendAgain) {
          sendAgain = false;
          return send();
        }

        return undefined;
      }, function () {
        sending = false;
        write(prefix + 'lease', '');
      });
    }

    // -------------------------------------------------------------------------------------------
    // Rule C9. No handler is installed for errors or rejections. A marker is kept in storage while the
    // page is on screen, refreshed now and then, and removed when the page is hidden or leaves. A marker
    // that has gone stale means that run ended without a clean exit.

    function readRuns() {
      var runs = readJson(prefix + 'runs', {});
      return Array.isArray(runs) ? {} : runs;
    }

    function setMarker(on) {
      if (options.reportCrashes === false || !usable || (on && waiting)) {
        return;
      }

      var runs = readRuns();

      if (on) {
        runs[runId] = { start: beganAt, beat: nowSeconds(), version: version, stage: stage };
      } else {
        delete runs[runId];
      }

      markerOn = on;
      write(prefix + 'runs', Object.keys(runs).length === 0 ? '' : JSON.stringify(runs));
    }

    function reportDeadRuns() {
      if (options.reportCrashes === false || waiting) {
        return;
      }

      var runs = readRuns();
      var staleAfter = Math.max(90, timing.heartbeatSeconds * 4);
      var changed = false;

      Object.keys(runs).forEach(function (id) {
        var run = runs[id] || {};

        if (id === runId || nowSeconds() - run.beat < staleAfter) {
          return;   // this run, or one still going in another page
        }

        delete runs[id];
        changed = true;

        if (!(run.start > 0) || !(run.beat >= run.start) || !recordingAllowed()) {
          return;
        }

        var props = { seconds: run.beat - run.start, reason: 'unknown' };

        if (isString(run.stage) && run.stage !== '') {
          props.stage = run.stage.slice(0, 256);   // written by setStage, which checked it against the list
        }

        var event = makeEvent('crashed', run.beat, props);

        // The crash belongs to the version that was running, which may not be this one.
        if (isString(run.version) && VERSION.test(run.version)) {
          event.version = run.version;
        }

        push(event);
      });

      if (changed) {
        write(prefix + 'runs', Object.keys(runs).length === 0 ? '' : JSON.stringify(runs));
      }
    }

    // A page can load while nobody can see it: its window is covered, or the screen is locked. Such a
    // page gets no marker, because a host may close it later without telling it.
    function isHidden() {
      return typeof document !== 'undefined' && !!document && document.visibilityState === 'hidden';
    }

    function onHidden() {
      writePending();
      setMarker(false);
    }

    function onVisibility() {
      if (isHidden()) {
        onHidden();
      } else if (!disposed) {
        setMarker(true);
      }
    }

    function onShown() {
      if (!disposed && !isHidden()) {
        setMarker(true);
      }
    }

    // -------------------------------------------------------------------------------------------
    // `waitForInteraction`. Some web views delete what a page stores until the person has used the page
    // once (seen in LUNA on macOS). An Install ID made before that would be a new one at every start. The
    // client waits, unless `waitForInteraction: false`: no Install ID, no event and no request until the
    // first click, tap or key press, and from then on it behaves as usual.

    var INTERACTIONS = ['pointerdown', 'mousedown', 'touchstart', 'keydown'];

    function canHearInteractions() {
      return typeof document !== 'undefined' && !!document && typeof document.addEventListener === 'function';
    }

    function stopHearingInteractions() {
      if (typeof document !== 'undefined' && document && typeof document.removeEventListener === 'function') {
        INTERACTIONS.forEach(function (name) { document.removeEventListener(name, onInteraction, true); });
      }
    }

    function onInteraction() {
      if (!waiting || disposed) {
        return;
      }

      waiting = false;
      stopHearingInteractions();

      installId = read(installPrefix + 'install_id');

      if (INSTALL_ID.test(installId)) {
        // Another page of this product made it first, and has reported the first run.
        held = held.filter(function (h) { return h.name !== 'first_run'; });
      } else {
        installId = makeInstallId();
        write(installPrefix + 'install_id', installId);
      }

      setState('last_version', version);
      say('the person used the page. Install ' + installId);

      if (!isHidden()) {
        setMarker(true);
      }

      if (recordingAllowed()) {
        held.forEach(function (h) { push(makeEvent(h.name, nowSeconds(), h.props)); });
        held = [];
      } else if (dnt || retired() || effective() === 'denied') {
        held = [];
      }

      // The first send may have come and gone with nothing to carry, and the next is a long way off.
      later(function () {
        holdUntil = 0;
        send();
      }, timing.firstSendSeconds * 1000);
    }

    // -------------------------------------------------------------------------------------------
    // Start.

    if (!SLUG.test(product)) {
      problem = 'The product must be a slug: lowercase letters, digits and dashes.';
    } else if (!SLUG.test(developer)) {
      problem = 'The developer must be a slug: lowercase letters, digits and dashes.';
    } else if (where.url === '') {
      problem = where.problem;
    } else if (!store || !write(prefix + 'probe', '1') || read(prefix + 'probe') !== '1') {
      // Without storage there is nowhere to keep the choice or the Install ID, so the client stays silent.
      problem = 'Storage is not available.';
    }

    if (problem !== '') {
      say('not usable. ' + problem);
    }

    if (problem === '') {
      write(prefix + 'probe', '');
      usable = true;

      Object.keys(options.labels || {}).forEach(function (key) {
        allow(key, options.labels[key]);
      });

      installId = read(installPrefix + 'install_id');

      if (INSTALL_ID.test(String(options.installIdFromHost || ''))) {
        installId = options.installIdFromHost;   // SPEC.md 9, H2: used as it is, never stored
      } else if (!INSTALL_ID.test(installId) && waitForInteraction && canHearInteractions()) {
        installId = '';
        waiting = true;
      } else if (!INSTALL_ID.test(installId)) {
        installId = makeInstallId();
        write(installPrefix + 'install_id', installId);
      }

      say('dev mode. Product ' + product + ', install ' + (waiting ? 'not made until the person uses the page' : installId) + ', consent ' + storedConsent() + ' under ' + model
        + ', remote ' + where.host + ', channel dev, storage keys under ' + prefix
        + (dnt ? '. Do not track is set, so nothing is recorded' : '')
        + (retired() ? '. This remote is retired, so nothing is recorded' : ''));

      var startState = readState();
      var firstRun = waiting || !isString(startState.last_version);
      var upgradedFrom = !firstRun && startState.last_version !== version && VERSION.test(startState.last_version) ? startState.last_version : '';

      if (!waiting) {
        setState('last_version', version);
      }

      reconcile();
      reportDeadRuns();

      if (!isHidden()) {
        setMarker(true);
      }

      if (options.lifecycleEvents !== false) {
        var lifecycle = [];

        if (firstRun) {
          lifecycle.push({ name: 'first_run', props: null });
        } else if (upgradedFrom !== '') {
          lifecycle.push({ name: 'upgraded', props: { from: upgradedFrom } });
        }

        lifecycle.push({ name: 'launched', props: null });

        if (recordingAllowed()) {
          lifecycle.forEach(function (l) { push(makeEvent(l.name, nowSeconds(), l.props)); });
        } else if (!dnt && !retired() && (effective() === 'unset' || (waiting && effective() !== 'denied'))) {
          // Under opt_in nothing is recorded before the person agrees. If they agree while this page is
          // open, these are recorded then, stamped with that moment. The same goes for a page that is
          // waiting for the person to use it.
          held = lifecycle;
          say('held until ' + (waiting ? 'the person uses the page' : 'consent is given') + ': '
            + lifecycle.map(function (l) { return l.name; }).join(', '));
        }
      }

      later(function first() {
        send();

        var every = setInterval(function () {
          holdUntil = 0;
          reportDeadRuns();
          send();
        }, timing.intervalSeconds * 1000);

        if (every && typeof every.unref === 'function') { every.unref(); }
        timers.push(every);
      }, timing.firstSendSeconds * 1000);

      var beat = setInterval(function () {
        if (markerOn) { setMarker(true); }
      }, timing.heartbeatSeconds * 1000);

      if (beat && typeof beat.unref === 'function') { beat.unref(); }
      timers.push(beat);

      if (typeof root.addEventListener === 'function') {
        root.addEventListener('pagehide', onHidden);
        root.addEventListener('pageshow', onShown);
      }

      if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibility);
      }

      if (waiting) {
        INTERACTIONS.forEach(function (name) { document.addEventListener(name, onInteraction, true); });
      }
    }

    // -------------------------------------------------------------------------------------------
    // The public face.

    /** Adds your own strings for one prop key: factory preset names, control IDs, panel names. */
    function allow(key, values) {
      if (!NAME.test(String(key)) || !Array.isArray(values)) {
        return;
      }

      labels[key] = (labels[key] || []).concat(values.filter(isString));
    }

    function secondsSince(startMs) {
      return Math.max(0, Math.floor((Date.now() - startMs) / 1000));
    }

    function versionOrNothing(text) {
      return isString(text) && VERSION.test(text) ? text : '';
    }

    var client = {
      /** False when the product, the developer, the remote or the storage was refused. */
      isUsable: function () { return usable; },
      problem: function () { return problem; },

      /** What the person chose: 'unset', 'granted' or 'denied'. */
      consent: function () { return usable ? storedConsent() : 'unset'; },

      /** True until the person has chosen. Under opt_in, ask. Under notice, show the notice. */
      needsConsentPrompt: function () { return usable && storedConsent() === 'unset'; },

      /** The switch of promise P4. 'denied' stops everything at once, deletes what is queued and sends
          one last `opt_out`. 'granted' after 'denied' sends one `opt_in` and resumes. */
      setConsent: setConsent,

      /** For a host that asks the person once for every product (SPEC.md 9, H1). 'denied' wins. */
      setHostConsent: setHostConsent,

      isRecording: recordingAllowed,
      isDoNotTrack: function () { return dnt; },

      /** True in dev mode: `debug: true`, or OPA_DEBUG=1 where OPA_REMOTE is read. */
      isDebug: function () { return debug; },
      consentModel: function () { return model; },

      /** What promise P5 asks the product to show beside the switch. Empty while `waitForInteraction`
          is still waiting, because no Install ID exists yet. */
      installId: function () { return installId; },

      /** True while the client waits for the person to click or type in the page (`waitForInteraction`, on unless
          switched off). */
      isWaitingForInteraction: function () { return waiting; },
      remoteHost: function () { return where.host; },

      /** How many events are waiting. For a debug readout. */
      queued: function () { return usable ? readQueue().length + pending.length : 0; },

      allow: allow,

      setHost: function (name, itsVersion) {
        host = slugify(name);
        hostVersion = isString(itsVersion) ? itsVersion.trim().slice(0, 64) : '';
      },

      /** A label for what the product is doing, reported as `stage` if this run dies. */
      setStage: function (label) {
        stage = textFor('stage', label, 'other');
        if (markerOn) { setMarker(true); }
      },

      /** Sends now instead of at the next scheduled time. Resolves when the attempt is over. */
      sendNow: function () { holdUntil = 0; return send(); },

      /** Any event of your own. Text values travel when they are on the list for their key (see
          `labels` and `allow`) or wrapped in OPA.own. Any other text becomes 'other'. */
      track: function (name, props) { record(name, props, '', 0, false); },

      // The reserved events of SPEC.md 5.5. `launched`, `first_run`, `upgraded` and `crashed` send themselves.

      opened: function () {
        openedAt = Date.now();
        record('opened', null, '', 0, false);
      },

      /** Sends `closed` with the seconds since `opened`. Does nothing when `opened` was not called first. */
      closed: function () {
        if (openedAt > 0) {
          record('closed', { seconds: secondsSince(openedAt) }, '', 0, false);
          openedAt = 0;
        }
      },

      panelOpened: function (panel) {
        var name = textFor('panel', panel);
        panels[name] = Date.now();
        record('panel_opened', { panel: name }, '', 0, true);
      },

      /** Sends `panel_closed` with the dwell time. Does nothing when that panel was not opened first. */
      panelClosed: function (panel) {
        var name = textFor('panel', panel);

        if (panels[name] !== undefined) {
          record('panel_closed', { panel: name, seconds: secondsSince(panels[name]) }, '', 0, true);
          delete panels[name];
        }
      },

      /** The person moved a control by hand. Not automation, not a preset recall. One for each control a minute.
          `value`, when you pass it, is where the person left the control, in its own units: a switch as 0 or 1,
          a choice as its position. Anything that is not a finite number is left out. */
      controlChanged: function (control, value) {
        var name = textFor('control', control);
        var props = { control: name };
        if (typeof value === 'number' && isFinite(value)) { props.value = value; }
        record('control_changed', props, name, 60, true);
      },

      /** A preset loaded, and the load succeeded (rule C6). A name on the `preset` list is a factory
          preset and travels. Any other name is the person's own and does not. */
      presetLoaded: function (name) {
        if (name instanceof Own || (isString(name) && (labels.preset || []).indexOf(name) >= 0)) {
          record('preset_loaded', { source: 'factory', preset: textFor('preset', name) }, '', 0, true);
        } else {
          record('preset_loaded', { source: 'user' }, '', 0, true);
        }
      },

      presetLoadedUser: function () {
        record('preset_loaded', { source: 'user' }, '', 0, true);
      },

      /** Sends the reason when it is on the `reason` list, and 'other' when it is not. */
      errorShown: function (reason) {
        record('error_shown', { reason: textFor('reason', reason) }, '', 0, true);
      },

      /** The person opened a link the product shows. Sends the label when it is on the `link` list, and
          'other' when it is not. Pass your own label, such as 'manual' or 'store', never the address. */
      linkOpened: function (link) {
        record('link_opened', { link: textFor('link', link) }, '', 0, true);
      },

      /** How the product is set right now, in your own keys. At most one an hour, up to 120 keys. */
      configSnapshot: function (settings) {
        record('config_snapshot', settings, 'all', 3600, false);
      },

      audioContext: function (sampleRate, blockSize, channels) {
        record('audio_context', { sample_rate: sampleRate, block_size: blockSize, channels: channels }, '', 0, true);
      },

      hangDetected: function (seconds) {
        record('hang_detected', { seconds: seconds }, '', 0, true);
      },

      /** A reading of the product's own load. At most one an hour. */
      perfSample: function (cpuPercent, xruns) {
        var props = { cpu_pct: cpuPercent };
        if (typeof xruns === 'number') { props.xruns = xruns; }
        record('perf_sample', props, 'all', 3600, true);
      },

      // Licences and trials. No key, account, order, email or machine identifier goes in any of these.

      trialStarted: function (days) {
        record('trial_started', typeof days === 'number' ? { days: days } : null, '', 0, true);
      },

      /** 'expired', 'activated' or anything else, which is sent as 'other'. */
      trialEnded: function (reason) {
        record('trial_ended', { reason: reason === 'expired' || reason === 'activated' ? reason : 'other' }, '', 0, true);
      },

      /** `provider` is your slug for the licensing system. Both values go through the lists. */
      licenseActivated: function (provider, edition) {
        var props = { provider: textFor('provider', provider) };
        if (edition !== undefined && edition !== null) { props.edition = textFor('edition', edition); }
        record('license_activated', props, '', 0, true);
      },

      licenseDeactivated: function () {
        record('license_deactivated', null, '', 0, true);
      },

      licenseFailed: function (reason) {
        record('license_failed', { reason: textFor('reason', reason) }, '', 0, true);
      },

      // Updates. Anything that does not look like a version is not sent.

      updateOffered: function (toVersion) {
        if (versionOrNothing(toVersion)) { record('update_offered', { to: toVersion }, '', 0, true); }
      },

      updateAccepted: function (toVersion) {
        if (versionOrNothing(toVersion)) { record('update_accepted', { to: toVersion }, '', 0, true); }
      },

      /** Stops the timers and marks a clean exit. For a page that tears itself down, and for tests. */
      dispose: function () {
        if (disposed) {
          return;
        }

        writePending();
        setMarker(false);
        disposed = true;

        timers.forEach(function (t) {
          clearTimeout(t);
          clearInterval(t);
        });

        if (typeof root.removeEventListener === 'function') {
          root.removeEventListener('pagehide', onHidden);
          root.removeEventListener('pageshow', onShown);
        }

        if (typeof document !== 'undefined' && document && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibility);
        }

        stopHearingInteractions();
      }
    };

    return client;
  }

  return {
    specVersion: SPEC,
    create: create,
    createInLuna: createInLuna,
    hosted: hosted,
    remote: remote,
    own: own,
    checkRemote: checkRemote
  };
}));
