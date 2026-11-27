/* Private local GSC history, with an optional independent connected-folder mirror. */
(function (root) {
  'use strict';
  const model = root.SeoGscHistoryModel;
  const DATABASE = 'seoGscHistory1';
  const MIRROR_TIMEOUT_MS = 8000;
  const activeMirrors = new Map();
  let queue = Promise.resolve();
  const fail = message => { throw new Error(message); };
  const clone = value => JSON.parse(JSON.stringify(value));
  const freshSync = () => ({ pending: false, error: null, lastSyncedAt: null });
  function database() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('resources');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
  }
  async function record(resource, value, operation) {
    const db = await database();
    try { operation?.check(); } catch (error) { db.close(); throw error; }
    return new Promise((resolve, reject) => {
      const tx = db.transaction('resources', value === undefined ? 'readonly' : 'readwrite');
      const store = tx.objectStore('resources');
      const request = value === undefined ? store.get(resource) : store.put(value, resource);
      let result;
      request.onsuccess = () => { result = request.result; };
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error || new Error('GSC history storage aborted')); };
    });
  }
  async function load(resource) {
    const saved = await record(resource);
    if (!saved) return { history: model.empty(resource), sync: freshSync() };
    const history = model.validateHistory(saved.history, resource);
    const sync = saved.sync;
    if (!sync || typeof sync.pending !== 'boolean' || sync.error !== null && typeof sync.error !== 'string' || sync.lastSyncedAt !== null && (typeof sync.lastSyncedAt !== 'string' || !Number.isFinite(Date.parse(sync.lastSyncedAt)))) fail('Invalid local GSC synchronization state');
    return { history, sync: { pending: sync.pending, error: sync.error, lastSyncedAt: sync.lastSyncedAt } };
  }
  async function directoryHandle() {
    if (typeof indexedDB.databases === 'function' && !(await indexedDB.databases()).some(item => item.name === 'seoListsFS')) return null;
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('seoListsFS', 1);
      // Never create or upgrade the lists database as a side effect of a read.
      request.onupgradeneeded = () => request.transaction.abort();
      request.onerror = () => request.error?.name === 'AbortError' ? resolve(null) : reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('handles')) { db.close(); resolve(null); return; }
        const tx = db.transaction('handles', 'readonly');
        const action = tx.objectStore('handles').get('directory');
        let result;
        action.onsuccess = () => { result = action.result; };
        tx.oncomplete = () => { db.close(); resolve(result || null); };
        tx.onerror = tx.onabort = () => { db.close(); reject(tx.error || new Error('Folder handle read aborted')); };
      };
    });
  }
  async function fingerprint(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  async function externalFile(directory, name, resource, operation) {
    let handle;
    try { handle = await operation.wait(() => directory.getFileHandle(name)); }
    catch (error) { if (error.name === 'NotFoundError') return null; throw error; }
    const file = await operation.wait(() => handle.getFile());
    if (file.size > model.LIMIT.bytes) fail('GSC folder history is too large; file unchanged');
    const text = await operation.wait(() => file.text());
    if (file.size === 0 && text === '') return { history: model.empty(resource), fingerprint: await operation.wait(() => fingerprint(text)), handle };
    let parsed;
    try { parsed = JSON.parse(text); } catch { fail('GSC folder history is not valid JSON; file unchanged'); }
    return { history: model.validateHistory(parsed, resource), fingerprint: await operation.wait(() => fingerprint(text)), handle };
  }
  async function connected() {
    const saved = await chrome.storage.local.get('seoListsSync');
    return saved.seoListsSync?.connected === true;
  }
  async function verifyDirectory(directory, operation) {
    if (!await operation.wait(connected)) fail('Folder was disconnected; local history retained');
    const current = await operation.wait(directoryHandle);
    if (!current || typeof directory.isSameEntry !== 'function' || !await operation.wait(() => directory.isSameEntry(current))) fail('Connected folder changed; local history retained, retry synchronization');
    if (await operation.wait(() => current.queryPermission({ mode: 'readwrite' })) !== 'granted') fail('Folder access changed; local history retained');
    if (!await operation.wait(connected)) fail('Folder was disconnected; local history retained');
  }
  async function mirror(state) {
    const resource = state.history.resourceId;
    if (activeMirrors.has(resource)) {
      state.sync = { ...state.sync, pending: true, error: 'Previous folder operation is still cancelling; local history retained' };
      await record(resource, state); return state;
    }
    let cancelled = false, timer, writer;
    const timeoutError = () => new Error('Folder synchronization timed out; local history retained, retry synchronization');
    const operation = {
      check() { if (cancelled) throw timeoutError(); },
      async wait(start, late) {
        this.check();
        const promise = Promise.resolve().then(() => { this.check(); return start(); });
        if (late) void promise.then(value => { if (cancelled) return late(value); }).catch(() => {});
        const value = await promise;
        this.check(); return value;
      }
    };
    const work = (async () => {
      if (!await operation.wait(connected)) {
        state.sync = { ...state.sync, pending: state.history.events.length > 0, error: null };
        return;
      }
      const directory = await operation.wait(directoryHandle);
      if (!directory) fail('Connected folder handle is unavailable; local history retained');
      if (await operation.wait(() => directory.queryPermission({ mode: 'readwrite' })) !== 'granted') fail('Folder access is unavailable; grant access in the library');
      const name = await operation.wait(() => model.fileName(resource));
      const external = await externalFile(directory, name, resource, operation);
      const merged = external ? model.merge(state.history, external.history) : state.history;
      state = { history: merged, sync: { ...state.sync, pending: true, error: null } };
      await operation.wait(() => record(resource, state, operation));
      if (!await operation.wait(connected)) fail('Folder was disconnected; local history retained');
      const current = await externalFile(directory, name, resource, operation);
      if ((current?.fingerprint ?? null) !== (external?.fingerprint ?? null)) fail('GSC folder history changed during synchronization; retry to merge safely');
      await verifyDirectory(directory, operation);
      const file = current?.handle || await operation.wait(() => directory.getFileHandle(name, { create: true }));
      writer = await operation.wait(() => file.createWritable({ mode: 'exclusive' }), lateWriter => lateWriter.abort());
      try {
        const before = await operation.wait(() => file.getFile());
        const beforeText = await operation.wait(() => before.text());
        if (current ? await operation.wait(() => fingerprint(beforeText)) !== current.fingerprint : beforeText !== '') fail('GSC folder history changed before writing; retry to merge safely');
        await verifyDirectory(directory, operation);
        await operation.wait(() => writer.write(JSON.stringify(merged, null, 2)));
        await verifyDirectory(directory, operation);
        await operation.wait(() => writer.close());
      } catch (error) { try { await writer.abort(); } catch {} throw error; }
      operation.check();
      state.sync = { pending: false, error: null, lastSyncedAt: new Date().toISOString() };
    })();
    activeMirrors.set(resource, work);
    void work.finally(() => { if (activeMirrors.get(resource) === work) activeMirrors.delete(resource); }).catch(() => {});
    try {
      await Promise.race([work, new Promise((resolve, reject) => { timer = setTimeout(() => { cancelled = true; reject(timeoutError()); }, MIRROR_TIMEOUT_MS); })]);
    } catch (error) {
      cancelled = true;
      if (writer) void Promise.resolve().then(() => writer.abort()).catch(() => {});
      // A timeout may interrupt a validated local union; reread durable state first.
      state = await load(resource);
      state.sync = { ...state.sync, pending: true, error: error.message || 'GSC folder synchronization failed' };
    } finally { clearTimeout(timer); cancelled = true; }
    await record(resource, state);
    return state;
  }
  function extension(sender) {
    const base = chrome.runtime.getURL('');
    return !!sender && sender.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(base) && (!sender.tab || typeof sender.tab.url === 'string' && sender.tab.url.startsWith(base));
  }
  async function matchingTab(tabId, resource, expectedUrl) {
    if (!Number.isInteger(tabId)) fail('A supported Search Console tab is required');
    const tab = await chrome.tabs.get(tabId);
    const source = model.page(tab.url);
    if (source.resourceId !== resource || expectedUrl !== undefined && source.url !== expectedUrl) fail('Search Console tab or resource changed; capture again');
    return source;
  }
  async function result(state) {
    return clone({ resourceId: state.history.resourceId, history: state.history.days, workingDay: state.history.workingDay, summary: model.summarize(state.history), sync: { ...state.sync, connected: await connected(), fileName: await model.fileName(state.history.resourceId) } });
  }
  function captureId(value) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) fail('Invalid capture ID');
    return value;
  }
  async function captureResult(state, id) {
    const response = await result(state);
    return { ...response, capture: { id, status: state.history.events.some(event => event.id === id) ? 'committed' : 'not_found' } };
  }
  async function execute(message, sender) {
    if (!message || typeof message !== 'object' || sender?.id !== chrome.runtime.id) fail('Untrusted GSC history sender');
    const resource = model.resourceId(message.resourceId);
    const trusted = extension(sender);
    if (!trusted) {
      if (message.action !== 'pageState' || !sender.tab || !Number.isInteger(sender.tab.id) || typeof sender.url !== 'string' || typeof sender.tab.url !== 'string' || sender.url !== sender.tab.url || message.tabId !== undefined && message.tabId !== sender.tab.id) fail('Search Console content may only read its own page state');
      await matchingTab(sender.tab.id, resource, sender.url);
      const state = await load(resource);
      return clone({ resourceId: resource, summary: model.summarize(state.history) });
    }
    if (!['get', 'capture', 'sync', 'captureStatus'].includes(message.action)) fail('Unknown GSC history action');
    await matchingTab(message.tabId, resource);
    let state = await load(resource);
    if (message.action === 'captureStatus') return captureResult(state, captureId(message.captureId));
    if (message.action === 'capture') {
      const observation = model.snapshot(message.snapshot);
      if (observation.resourceId !== resource) fail('Capture belongs to another resource');
      const id = message.captureId === undefined ? crypto.randomUUID() : captureId(message.captureId);
      const existing = state.history.events.find(event => event.id === id);
      if (existing) {
        if (JSON.stringify(existing.rows) !== JSON.stringify(observation.rows) || JSON.stringify(existing.coverage) !== JSON.stringify(observation.coverage)) fail('Conflicting immutable capture ID');
        await matchingTab(message.tabId, resource, observation.url);
        return captureResult(state, id);
      }
      const capturedAt = new Date().toISOString();
      // Recheck the actual tab after asynchronous reads, immediately before commit.
      await matchingTab(message.tabId, resource, observation.url);
      state.history = model.append(state.history, observation, { id, capturedAt });
      state.sync = { ...state.sync, pending: true, error: null };
      await record(resource, state);
      state = await mirror(state);
      return captureResult(state, id);
    } else if (message.action === 'sync') state = await mirror(state);
    return result(state);
  }
  function dispatch(message, sender) {
    if (['get', 'pageState', 'captureStatus'].includes(message?.action)) return execute(message, sender);
    const response = queue.then(() => execute(message, sender));
    queue = response.catch(() => {});
    return response;
  }
  root.SeoGscHistoryStore = Object.freeze({ dispatch });
})(globalThis);
