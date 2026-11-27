/* Synthetic VM storage checks; native Chrome separately covers worker termination. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto').webcrypto;

const resourceId = 'https://example.com/';
const url = `https://search.google.com/search-console/links/drilldown?resource_id=${encodeURIComponent(resourceId)}&type=DOMAIN`;
const snapshot = {
  url, resourceId, rows: [{ domain: 'source.example', links: 3, targetPages: 1 }],
  coverage: { start: 1, end: 1, total: 1, complete: true },
  filters: { clear: true, evidence: 'known-toolbar' }
};
const sender = { id: 'test-extension', url: 'chrome-extension://test-extension/popup.html' };
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
let checks = 0;
function check(condition, label) { assert.ok(condition, label); checks++; console.log(`PASS ${label}`); }

function harness(stalledStage = 'create', initialMirror = 'valid') {
  const databases = new Map(), files = new Map();
  let releaseWriter, stallNextWriter = true, aborted = 0, writes = 0, resourceOpens = 0;
  function boundary(stage, complete) {
    if (!stallNextWriter || stage !== stalledStage) return Promise.resolve().then(complete);
    stallNextWriter = false;
    return new Promise(resolve => { releaseWriter = () => resolve(complete()); });
  }
  const directory = {
    async queryPermission() { return 'granted'; },
    async isSameEntry(other) { return other === directory; },
    async getFileHandle(name, options) {
      if (!files.has(name)) {
        if (!options?.create) throw Object.assign(new Error('Not found'), { name: 'NotFoundError' });
        files.set(name, '');
      }
      return {
        async getFile() { const text = files.get(name); return { size: Buffer.byteLength(text), async text() { return boundary('read', () => text.replace(/^\uFEFF/, '')); } }; },
        async createWritable() {
          let staged = files.get(name);
          const writer = {
            async write(text) { writes++; return boundary('write', () => { staged = text; }); },
            async close() { return boundary('close', () => { files.set(name, staged); }); },
            async abort() { aborted++; }
          };
          return boundary('create', () => writer);
        }
      };
    }
  };
  databases.set('seoListsFS', new Map([['handles', new Map([['directory', directory]])]]));
  function copy(value) { return value === directory ? value : value === undefined ? undefined : structuredClone(value); }
  const indexedDB = {
    async databases() { return [...databases.keys()].map(name => ({ name })); },
    open(name) {
      const request = {};
      const complete = () => {
        const created = !databases.has(name);
        if (created) databases.set(name, new Map());
        const stores = databases.get(name);
        const db = {
          objectStoreNames: { contains: store => stores.has(store) },
          createObjectStore(store) { stores.set(store, new Map()); },
          close() {},
          transaction(store) {
            const tx = {};
            tx.objectStore = () => ({
              get(key) { return operation(() => copy(stores.get(store).get(key))); },
              put(value, key) { return operation(() => { stores.get(store).set(key, copy(value)); return key; }); }
            });
            function operation(run) {
              const action = {};
              queueMicrotask(() => {
                try { action.result = run(); action.onsuccess?.(); tx.oncomplete?.(); }
                catch (error) { tx.error = error; tx.onerror?.(); }
              });
              return action;
            }
            return tx;
          }
        };
        request.result = db;
        request.transaction = { abort() { request.error = Object.assign(new Error('Aborted'), { name: 'AbortError' }); } };
        if (created) request.onupgradeneeded?.();
        if (request.error) request.onerror?.(); else request.onsuccess?.();
      };
      if (name === 'seoGscHistory1' && ++resourceOpens === 3 && stalledStage === 'record-open') {
        void boundary('record-open', () => { queueMicrotask(complete); });
      } else queueMicrotask(complete);
      return request;
    }
  };
  function worker() {
    const context = {
      indexedDB, URL, Date, Intl, TextEncoder, crypto,
      // Accelerate only long production deadlines; short test waits use native timers.
      setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds >= 1000 ? 100 : milliseconds),
      clearTimeout,
      chrome: {
        runtime: { id: sender.id, getURL: value => `chrome-extension://${sender.id}/${value}` },
        storage: { local: { async get() { return { seoListsSync: { connected: true } }; } } },
        tabs: { async get(id) { return { id, url }; } }
      }
    };
    vm.createContext(context);
    for (const file of ['gsc-history-model.js', 'gsc-history-store.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
    if (!files.size && initialMirror !== 'missing') {
      const name = `gsc-history-${require('node:crypto').createHash('sha256').update(resourceId).digest('hex')}.json`;
      files.set(name, JSON.stringify(context.SeoGscHistoryModel.empty(resourceId)));
    }
    return context.SeoGscHistoryStore;
  }
  return {
    worker, databases, files,
    release() { releaseWriter?.(); },
    ready() { return !!releaseWriter; },
    get aborted() { return aborted; }, get writes() { return writes; }
  };
}

(async () => {
  const state = harness(), store = state.worker();
  const message = (action, extra = {}) => ({ action, tabId: 7, resourceId, ...extra });
  const first = store.dispatch(message('capture', { captureId: 'intent-one', snapshot }), sender);
  for (let index = 0; index < 50 && !state.ready(); index++) await sleep(2);
  assert.ok(state.ready(), 'synthetic writer reached stalled boundary');
  const read = await Promise.race([
    store.dispatch(message('get'), sender).then(value => ({ value })),
    sleep(30).then(() => ({ timedOut: true }))
  ]);
  check(!read.timedOut && read.value.summary.domains.length === 1, 'committed history remains readable while folder writer is stalled');
  const captured = await first;
  check(captured.capture?.id === 'intent-one' && captured.capture.status === 'committed' && captured.sync.pending, 'bounded mirror returns committed capture with pending folder state');
  check(state.writes === 0, 'expired writer never writes before late handle resolves');
  state.release(); await sleep(20);
  check(state.aborted === 1 && state.writes === 0, 'late writable is aborted after total deadline');
  const restarted = state.worker();
  const recovered = await restarted.dispatch(message('captureStatus', { captureId: 'intent-one' }), sender);
  check(recovered.capture.status === 'committed', 'read-only status identifies durable intent after worker restart');
  const missing = await restarted.dispatch(message('captureStatus', { captureId: 'intent-missing' }), sender);
  check(missing.capture.status === 'not_found', 'read-only status distinguishes missing intent');
  const repeat = await restarted.dispatch(message('capture', { captureId: 'intent-one', snapshot }), sender);
  check(repeat.capture.status === 'committed', 'explicit repeated intent returns its existing durable outcome');
  const local = state.databases.get('seoGscHistory1').get('resources').get(resourceId);
  check(local.history.events.length === 1, 'same capture identity never appends duplicate event');
  const conflicting = structuredClone(snapshot); conflicting.rows[0].links = 99;
  await assert.rejects(restarted.dispatch(message('capture', { captureId: 'intent-one', snapshot: conflicting }), sender), /conflict/i);
  check(true, 'conflicting payload for immutable capture identity rejects');
  await assert.rejects(restarted.dispatch(message('captureStatus', { captureId: 'intent-one' }), { id: sender.id, url, tab: { id: 7, url } }), /own page|content|action/i);
  check(true, 'content sender cannot inspect capture intent status');
  const next = await restarted.dispatch(message('capture', { captureId: 'intent-two', snapshot }), sender);
  check(next.capture.status === 'committed' && !next.sync.pending, 'next explicit capture safely mirrors after timed-out operation');
  const mirrored = [...state.files.values()].filter(Boolean).map(text => JSON.parse(text));
  check(mirrored.length === 1 && mirrored[0].events.length === 2, 'late cancelled operation cannot overwrite newer folder history');
  for (const stage of ['read', 'write', 'close', 'record-open']) {
    const staged = harness(stage), worker = staged.worker();
    const pending = worker.dispatch(message('capture', { captureId: `${stage}-one`, snapshot }), sender);
    for (let index = 0; index < 50 && !staged.ready(); index++) await sleep(2);
    assert.ok(staged.ready(), `${stage} boundary reached`);
    const committed = await pending;
    check(committed.capture.status === 'committed' && committed.sync.pending, `${stage} stall returns truthful local committed outcome`);
    const newer = await worker.dispatch(message('capture', { captureId: `${stage}-two`, snapshot }), sender);
    check(newer.capture.status === 'committed' && newer.sync.pending, `${stage} cancellation barrier permits newer local capture but no concurrent mirror`);
    staged.release(); await sleep(20);
    const durable = staged.databases.get('seoGscHistory1').get('resources').get(resourceId);
    check(durable.history.events.length === 2 && durable.sync.pending, `${stage} late completion cannot overwrite newer local history or clear pending`);
    const synchronized = await worker.dispatch(message('sync'), sender);
    const file = [...staged.files.values()].find(Boolean);
    check(!synchronized.sync.pending && JSON.parse(file).events.length === 2, `${stage} mirror recovers after late operation settles`);
  }
  const initial = harness('create', 'missing'), initialWorker = initial.worker();
  const initialCapture = initialWorker.dispatch(message('capture', { captureId: 'first-file', snapshot }), sender);
  for (let index = 0; index < 50 && !initial.ready(); index++) await sleep(2);
  assert.ok(initial.ready(), 'first-file creation reached stalled writable');
  const initialOutcome = await initialCapture;
  check(initialOutcome.capture.status === 'committed' && initialOutcome.sync.pending, 'first mirror timeout preserves committed local capture');
  initial.release(); await sleep(20);
  check([...initial.files.values()][0] === '', 'timed-out first writer leaves only the zero-text file');
  const retried = await initialWorker.dispatch(message('sync'), sender);
  check(!retried.sync.pending && JSON.parse([...initial.files.values()][0]).events.length === 1, 'explicit sync recovers zero-text first mirror without duplicate capture');
  for (const malformed of ['{broken', '   ', '\uFEFF']) {
    const protectedState = harness('none'), protectedWorker = protectedState.worker();
    const name = [...protectedState.files.keys()][0];
    protectedState.files.set(name, malformed);
    const outcome = await protectedWorker.dispatch(message('capture', { captureId: `invalid-${malformed.length}`, snapshot }), sender);
    check(outcome.capture.status === 'committed' && outcome.sync.pending && protectedState.files.get(name) === malformed && protectedState.writes === 0, 'nonempty malformed mirror stays unchanged while local capture persists');
  }
  console.log(`PASS ${checks} GSC store reliability checks (synthetic VM, accelerated long deadline)`);
})().catch(error => { console.error(error); process.exitCode = 1; });
