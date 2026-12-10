'use strict';
// Collects Links and Page indexing data for every Search Console property and uploads it to the
// local SEO dashboard (klishinoleg/seo). Runs in the service worker; reads pages in one background tab.
(() => {
 const KEY = 'seoDashboard';
 const ALARM = 'seoDashboardDaily';
 const DEFAULT_URL = 'https://gsc.klishinoleg.work';
 const REMOTE_HOSTS = ['gsc.klishinoleg.work']; // must match https host_permissions in manifest.json
 const GSC = 'https://search.google.com/search-console';
 let status = {running: false};
 let cancelled = false;

 async function settings() {
  const stored = (await chrome.storage.local.get(KEY))[KEY] || {};
  return {url: DEFAULT_URL, token: '', autoDaily: false, lastRunDay: null, lastRun: null, ...stored};
 }
 async function saveSettings(patch) {
  const next = {...await settings(), ...patch};
  await chrome.storage.local.set({[KEY]: next});
  return next;
 }
 function normalizeUrl(value) {
  const url = new URL(String(value || DEFAULT_URL).trim());
  const local = ['127.0.0.1', 'localhost'].includes(url.hostname) && url.protocol === 'http:';
  const remote = REMOTE_HOSTS.includes(url.hostname) && url.protocol === 'https:';
  if (!local && !remote)
   throw new Error('Адрес дашборда: https://gsc.klishinoleg.work или локальный http://127.0.0.1:порт / http://localhost:порт.');
  return url.origin;
 }
 function localDay(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
 }
 async function api(path, options = {}) {
  const {url, token} = await settings();
  if (!token) throw new Error('Не задан токен API дашборда (SETTINGS → Дашборд SEO).');
  let response;
  try {
   response = await fetch(`${url}${path}`, {...options, headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(options.headers || {})}});
  } catch {
   throw new Error(`Дашборд недоступен по адресу ${url}. Проверьте адрес и что сервис запущен.`);
  }
  if (response.status === 401) throw new Error('Дашборд отклонил токен. Скопируйте токен заново: python -m seo_dashboard token');
  if (!response.ok) throw new Error(`Дашборд ответил ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return response.json();
 }

 // ---- worker tab ----
 function waitComplete(tabId, timeout = 60000) {
  return new Promise((resolve, reject) => {
   const timer = setTimeout(() => { done(); reject(new Error('Страница Search Console не загрузилась за минуту.')); }, timeout);
   const listener = (id, info, tab) => { if (id === tabId && info.status === 'complete' && tab.url?.startsWith(GSC)) { done(); resolve(tab); } };
   const removed = id => { if (id === tabId) { done(); reject(new Error('Вкладка сбора закрыта.')); } };
   function done() { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(listener); chrome.tabs.onRemoved.removeListener(removed); }
   chrome.tabs.onUpdated.addListener(listener); chrome.tabs.onRemoved.addListener(removed);
  });
 }
 async function open(tabId, url) {
  const loaded = waitComplete(tabId);
  await chrome.tabs.update(tabId, {url});
  const tab = await loaded;
  if (/accounts\.google\.com/.test(tab.url)) throw new Error('Search Console просит войти в аккаунт Google.');
 }
 async function read(tabId, method) {
  await chrome.scripting.executeScript({target: {tabId}, files: ['gsc-dashboard-page.js']});
  const [entry] = await chrome.scripting.executeScript({target: {tabId}, args: [method], func: async name => {
   try { return {data: await globalThis.SeoGscDashboardPage[name]()}; } catch (error) { return {error: error.message || String(error)}; }
  }});
  if (!entry?.result) throw new Error('Страница не ответила.');
  if (entry.result.error) throw new Error(entry.result.error);
  return entry.result.data;
 }
 const pageUrl = (path, resourceId, extra = {}) => `${GSC}/${path}?${new URLSearchParams({resource_id: resourceId, ...extra})}`;

 async function collectProperty(tabId, resourceId) {
  const result = {resourceId, links: null, index: null, errors: []};
  try {
   await open(tabId, pageUrl('links', resourceId));
   const overview = await read(tabId, 'linksTotal');
   await open(tabId, pageUrl('links/drilldown', resourceId, {type: 'DOMAIN'}));
   const table = overview.empty ? {rows: [], total: 0, complete: true} : await read(tabId, 'domains');
   const upload = await api('/api/ingest/links', {method: 'POST', body: JSON.stringify({
    resource_id: resourceId, captured_at: new Date().toISOString(), total_links: overview.total,
    domains: table.rows, complete: table.complete, source: 'extension'})});
   result.links = {domains: table.rows.length, total: table.total, complete: table.complete, update: upload.update};
  } catch (error) { result.errors.push(`ссылки: ${error.message}`); }
  if (cancelled) return result;
  try {
   await open(tabId, pageUrl('index', resourceId));
   const index = await read(tabId, 'indexing');
   await api('/api/ingest/index', {method: 'POST', body: JSON.stringify({resource_id: resourceId, captured_at: new Date().toISOString(), ...index})});
   result.index = {indexed: index.indexed, not_indexed: index.not_indexed};
  } catch (error) { result.errors.push(`индексирование: ${error.message}`); }
  return result;
 }

 async function keepAlive() {
  // MV3 workers sleep after ~30 s without events; a cheap API call keeps a long run going.
  while (status.running) { await chrome.runtime.getPlatformInfo(); await new Promise(r => setTimeout(r, 20000)); }
 }
 async function publish() {
  await chrome.storage.session?.set({[`${KEY}Status`]: status}).catch(() => {});
 }

 async function collect(trigger = 'manual') {
  if (status.running) return status;
  cancelled = false;
  status = {running: true, trigger, startedAt: new Date().toISOString(), done: 0, total: 0, current: null, results: [], error: null};
  void keepAlive(); await publish();
  let tabId = null;
  try {
   const {properties} = await api('/api/ingest/properties');
   const list = properties.map(p => p.site_url);
   if (!list.length) throw new Error('В дашборде нет ресурсов. Подключите Google и нажмите «Обновить из API» в дашборде.');
   status.total = list.length; await publish();
   const tab = await chrome.tabs.create({url: 'about:blank', active: false});
   tabId = tab.id;
   for (const resourceId of list) {
    if (cancelled) break;
    status.current = resourceId; await publish();
    status.results.push(await collectProperty(tabId, resourceId));
    status.done++; await publish();
   }
  } catch (error) {
   status.error = error.message || String(error);
  } finally {
   if (tabId !== null) await chrome.tabs.remove(tabId).catch(() => {});
   status.running = false; status.current = null; status.finishedAt = new Date().toISOString(); status.cancelled = cancelled;
   const failed = status.results.filter(r => r.errors.length).length;
   const updates = status.results.filter(r => r.links?.update).length;
   status.summary = status.error ? status.error :
    `Готово: ${status.done} из ${status.total} ресурсов${failed ? `, с ошибками ${failed}` : ''}${updates ? `, ссылочных апдейтов: ${updates}` : ''}.`;
   await saveSettings({lastRun: {at: status.finishedAt, summary: status.summary, trigger},
    ...(status.error || cancelled ? {} : {lastRunDay: localDay()})});
   await publish();
  }
  return status;
 }

 async function dispatch(message) {
  switch (message.action) {
   case 'get': {
    const s = await settings();
    return {url: s.url, hasToken: !!s.token, autoDaily: s.autoDaily, lastRun: s.lastRun, status};
   }
   case 'save': {
    const patch = {url: normalizeUrl(message.url), autoDaily: !!message.autoDaily};
    if (typeof message.token === 'string' && message.token.trim()) patch.token = message.token.trim();
    const s = await saveSettings(patch);
    return {url: s.url, hasToken: !!s.token, autoDaily: s.autoDaily, lastRun: s.lastRun, status};
   }
   case 'test': return api('/api/ingest/ping');
   case 'collect': void collect('manual'); return status;
   case 'cancel': cancelled = true; return status;
   case 'status': return status;
   default: throw new Error('Неизвестное действие дашборда.');
  }
 }

 async function maybeDaily() {
  const s = await settings();
  if (!s.autoDaily || !s.token || status.running || s.lastRunDay === localDay() || new Date().getHours() < 8) return;
  await collect('daily');
 }
 chrome.alarms?.create(ALARM, {periodInMinutes: 60, delayInMinutes: 2});
 chrome.alarms?.onAlarm.addListener(alarm => { if (alarm.name === ALARM) void maybeDaily(); });

 chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'seoDashboard') return false;
  dispatch(message).then(result => sendResponse({ok: true, result}), error => sendResponse({ok: false, error: error.message || String(error)}));
  return true;
 });
 globalThis.SeoDashboard = {dispatch, collect, normalizeUrl};
})();
