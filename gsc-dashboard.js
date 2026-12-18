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
  return {url: DEFAULT_URL, token: '', autoDaily: false, lastRunDay: null, lastRun: null, lastDailyAt: null, dailyTime: '00:15', dailyZone: 'Europe/Berlin', ...stored};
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
   // No external links: the domain table never renders, so don't open it (that used to cost a 30 s wait per site).
   const empty = overview.empty || overview.total === 0;
   if (!empty) await open(tabId, pageUrl('links/drilldown', resourceId, {type: 'DOMAIN'}));
   const table = empty ? {rows: [], total: 0, complete: true} : await read(tabId, 'domains');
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

 // ---- history import: the extension's own Top linking sites history (IndexedDB) ----
 function storedHistories() {
  return new Promise((resolve, reject) => {
   const request = indexedDB.open('seoGscHistory1', 1);
   // Never create the history database as a side effect of a read.
   request.onupgradeneeded = () => request.transaction.abort();
   request.onerror = () => request.error?.name === 'AbortError' ? resolve([]) : reject(request.error);
   request.onsuccess = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains('resources')) { db.close(); resolve([]); return; }
    const tx = db.transaction('resources', 'readonly');
    const action = tx.objectStore('resources').getAll();
    let result = [];
    action.onsuccess = () => { result = action.result || []; };
    tx.oncomplete = () => { db.close(); resolve(result.map(item => item?.history).filter(h => h?.resourceId)); };
    tx.onerror = tx.onabort = () => { db.close(); reject(tx.error || new Error('Чтение истории прервано.')); };
   };
  });
 }
 function historyPayload(history) {
  const days = (history.days || []).filter(d => d.complete && Array.isArray(d.rows)).map(d => ({
   captured_at: d.lastCheckedAt || d.capturedAt, complete: true,
   total_links: d.rows.reduce((sum, r) => sum + (r.links || 0), 0),
   domains: d.rows.map(r => ({domain: r.domain, links: r.links, target_pages: r.targetPages || 0})),
  }));
  return {resource_id: history.resourceId, days, first_seen: history.firstSeen || {}};
 }
 async function importHistory() {
  const histories = await storedHistories();
  const results = [];
  for (const history of histories) {
   const payload = historyPayload(history);
   if (!payload.days.length && !Object.keys(payload.first_seen).length) continue;
   try {
    const out = await api('/api/ingest/links/history', {method: 'POST', body: JSON.stringify(payload)});
    results.push({resource: history.resourceId, days: payload.days.length, imported: out.imported_days, updates: out.updates});
   } catch (error) { results.push({resource: history.resourceId, days: payload.days.length, error: error.message}); }
  }
  const ok = results.filter(r => !r.error);
  return {resources: histories.length, results,
   summary: histories.length ? `История ссылок: ${ok.length} из ${results.length} ресурсов перенесено, новых дней ${ok.reduce((s, r) => s + r.imported, 0)}, апдейтов найдено ${ok.reduce((s, r) => s + r.updates, 0)}.${results.length > ok.length ? ` Ошибки: ${results.filter(r => r.error).map(r => `${r.resource}: ${r.error}`).join('; ').slice(0, 300)}` : ''}`
    : 'В расширении нет сохранённой истории ссылок.'};
 }

 function view(s) {
  return {url: s.url, hasToken: !!s.token, autoDaily: s.autoDaily, dailyTime: s.dailyTime, dailyZone: s.dailyZone,
   nextDaily: s.autoDaily ? new Date(nextDailyDue(Date.now(), s.dailyTime, s.dailyZone)).toISOString() : null,
   lastRun: s.lastRun, status};
 }
 async function dispatch(message) {
  switch (message.action) {
   case 'get': {
    const s = await settings();
    return view(s);
   }
   case 'save': {
    const patch = {url: normalizeUrl(message.url), autoDaily: !!message.autoDaily};
    if (message.dailyTime !== undefined) patch.dailyTime = normalizeTime(message.dailyTime);
    if (message.dailyZone !== undefined) {
     if (!ZONES.includes(message.dailyZone)) throw new Error('Неизвестный часовой пояс.');
     patch.dailyZone = message.dailyZone;
    }
    if (typeof message.token === 'string' && message.token.trim()) patch.token = message.token.trim();
    const s = await saveSettings(patch);
    return view(s);
   }
   case 'test': return api('/api/ingest/ping');
   case 'collect': void collect('manual'); return status;
   case 'cancel': cancelled = true; return status;
   case 'status': return status;
   case 'importHistory': return importHistory();
   default: throw new Error('Неизвестное действие дашборда.');
  }
 }

 // Daily run, by default 00:15 Europe/Berlin: 15 minutes after the dashboard's own nightly sync.
 const ZONES = ['Europe/Berlin', 'Europe/Moscow', 'UTC'];
 function normalizeTime(value) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim());
  if (!match) throw new Error('Время запуска: ЧЧ:ММ, например 00:15.');
  return `${match[1].padStart(2, '0')}:${match[2]}`;
 }
 function zoneOffsetMs(instant, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'})
   .formatToParts(new Date(instant)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(instant / 1000) * 1000;
 }
 // The most recent 00:15 Berlin time at or before `now` (ms since epoch).
 function dailyAt(dayShift, now, time, zone) {
  const [hours, minutes] = time.split(':').map(Number);
  const local = new Date(now + zoneOffsetMs(now, zone) + dayShift * 86400000);
  const guess = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hours, minutes);
  return guess - zoneOffsetMs(guess, zone);
 }
 // The most recent scheduled moment at or before `now` (ms since epoch).
 function lastDailyDue(now = Date.now(), time = '00:15', zone = 'Europe/Berlin') {
  for (const shift of [0, -1]) { const due = dailyAt(shift, now, time, zone); if (due <= now) return due; }
  return dailyAt(-2, now, time, zone);
 }
 function nextDailyDue(now = Date.now(), time = '00:15', zone = 'Europe/Berlin') {
  for (const shift of [0, 1, 2]) { const due = dailyAt(shift, now, time, zone); if (due > now) return due; }
  return now;
 }
 async function maybeDaily(now = Date.now()) {
  const s = await settings();
  if (!s.autoDaily || !s.token || status.running) return;
  const due = lastDailyDue(now, s.dailyTime, s.dailyZone);
  // One attempt per night; if Chrome was closed at 00:15, the run happens as soon as it is open.
  if (s.lastDailyAt && Date.parse(s.lastDailyAt) >= due) return;
  await saveSettings({lastDailyAt: new Date(now).toISOString()});
  await collect('daily');
 }
 chrome.alarms?.create(ALARM, {periodInMinutes: 5, delayInMinutes: 1});
 chrome.alarms?.onAlarm.addListener(alarm => { if (alarm.name === ALARM) void maybeDaily(); });

 chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'seoDashboard') return false;
  if (message.action === 'importHistory' && !(sender?.id === chrome.runtime.id && sender.url?.startsWith(chrome.runtime.getURL('')))) {
   sendResponse({ok: false, error: 'Перенос истории запускается только из настроек расширения.'});
   return false;
  }
  dispatch(message).then(result => sendResponse({ok: true, result}), error => sendResponse({ok: false, error: error.message || String(error)}));
  return true;
 });
 globalThis.SeoDashboard = {dispatch, collect, normalizeUrl, historyPayload, lastDailyDue, nextDailyDue, normalizeTime};
})();
