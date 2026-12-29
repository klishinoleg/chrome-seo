/* Analytics request metadata only: no request is blocked, modified or sent. */
(function (root) {
 'use strict';
 const KEY = 'seoAnalyticsNetworkV1', EVENT_LIMIT = 200, COUNTER_LIMIT = 100;
 const kinds = {yandex: /^\d{1,16}$/, ga4: /^G-[A-Z0-9]{3,32}$/, ga: /^UA-\d+-\d+$/, gtm: /^GTM-[A-Z0-9]{3,24}$/};
 let queue = Promise.resolve();
 const clean = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 160) : '';
 function counter(id) {
  if (typeof id !== 'string') return null;
  for (const [kind, pattern] of Object.entries(kinds)) if (pattern.test(id)) return {kind, id, source: 'network'};
  return null;
 }
 function bodyParameters(body) {
  const result = [];
  if (body?.formData) {
   const params = new URLSearchParams();
   for (const key of ['tid', 'en', 't', 'ea', 'ec', 'page-url']) {
    const value = body.formData[key]?.[0];
    if (typeof value === 'string' && value.length <= 8192) params.set(key, value);
   }
   result.push(params);
  }
  if (Array.isArray(body?.raw)) {
   let size = 0; const chunks = [];
   for (const part of body.raw) {
    if (!part.bytes) continue;
    size += part.bytes.byteLength;
    if (size > 65536) return result;
    chunks.push(new Uint8Array(part.bytes));
   }
   if (size) {
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.length;}
    for (const line of new TextDecoder().decode(bytes).split('\n').slice(0, EVENT_LIMIT)) result.push(new URLSearchParams(line));
   }
  }
  return result;
 }
 function parse(details) {
  let url; try {url = new URL(details.url);} catch {return null;}
  const host = url.hostname, path = url.pathname;
  const google = /(^|\.)google-analytics\.com$/.test(host) || host === 'stats.g.doubleclick.net';
  const metrica = /^mc\.yandex\.(ru|com|by|kz|com\.tr)$/.test(host);
  const tag = /(^|\.)googletagmanager\.com$/.test(host);
  const counters = [], events = [], timestamp = Number.isFinite(details.timeStamp) ? details.timeStamp : Date.now();
  const add = id => {const found = counter(id); if (found && !counters.some(item => item.id === id)) counters.push(found); return found;};
  if (tag && /^\/(?:gtm\.js|gtag\/js)$/.test(path)) add(url.searchParams.get('id'));
  if (!(google && /^\/(?:g\/|j\/|r\/)?collect\/?$/.test(path)) && !(metrica && /^\/watch\/\d+\/?$/.test(path))) return counters.length ? {counters, events} : null;
  const payloads = bodyParameters(details.requestBody);
  if (!payloads.length) payloads.push(new URLSearchParams());
  for (const body of payloads) {
   const get = key => body.get(key) ?? url.searchParams.get(key);
   let found, eventName = '';
   if (google) {
    found = add(get('tid'));
    eventName = clean(found?.kind === 'ga4' ? get('en') : get('t') === 'event' ? get('ea') || get('ec') : '');
   } else {
    found = add(path.split('/')[2]); const target = get('page-url');
    if (typeof target === 'string' && target.startsWith('goal://')) try {eventName = clean(decodeURIComponent(new URL(target).pathname.slice(1)));} catch {}
   }
   if (found && eventName) events.push({kind: found.kind, id: found.id, eventName, timestamp, source: 'network'});
  }
  return counters.length ? {counters, events} : null;
 }
 root.SeoAnalyticsNetwork = Object.freeze({parse});
 if (!root.chrome?.webRequest?.onBeforeRequest || !root.chrome?.storage?.session) return;
 function serialize(task) {const result = queue.then(task); queue = result.catch(() => {}); return result;}
 async function load() {return (await chrome.storage.session.get(KEY))[KEY] || {};}
 async function capture(details) {
  if (details.tabId < 0 || details.frameId !== 0 || typeof details.documentId !== 'string') return;
  const observation = parse(details);
  if (!observation) return;
  const state = await load(), tab = state[details.tabId] || {documents: {}, updatedAt: 0};
  const document = tab.documents[details.documentId] || {version: 1, startedAt: details.timeStamp, updatedAt: 0, counters: [], events: [], dropped: 0};
  for (const value of observation.counters) if (!document.counters.some(item => item.kind === value.kind && item.id === value.id) && document.counters.length < COUNTER_LIMIT) document.counters.push(value);
  document.events.push(...observation.events);
  if (document.events.length > EVENT_LIMIT) document.dropped += document.events.splice(0, document.events.length - EVENT_LIMIT).length;
  document.updatedAt = Date.now(); tab.updatedAt = Date.now(); tab.documents[details.documentId] = document;
  const documents = Object.keys(tab.documents).sort((a, b) => tab.documents[b].updatedAt - tab.documents[a].updatedAt);
  for (const key of documents.slice(2)) delete tab.documents[key];
  state[details.tabId] = tab;
  const tabs = Object.keys(state).sort((a, b) => state[b].updatedAt - state[a].updatedAt);
  for (const key of tabs.slice(30)) delete state[key];
  await chrome.storage.session.set({[KEY]: state});
 }
 chrome.webRequest.onBeforeRequest.addListener(details => {void serialize(() => capture(details));}, {
  urls: ['*://*.google-analytics.com/*', '*://stats.g.doubleclick.net/*', '*://*.googletagmanager.com/*',
   '*://mc.yandex.ru/watch/*', '*://mc.yandex.com/watch/*', '*://mc.yandex.by/watch/*', '*://mc.yandex.kz/watch/*', '*://mc.yandex.com.tr/watch/*']
 }, ['requestBody']);
 chrome.tabs.onRemoved.addListener(tabId => {void serialize(async () => {const state = await load(); delete state[tabId]; await chrome.storage.session.set({[KEY]: state});});});
 chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== 'seoAnalyticsNetwork') return false;
  void serialize(async () => {
   const base = chrome.runtime.getURL('');
   if (sender?.id !== chrome.runtime.id || typeof sender.url !== 'string' || !sender.url.startsWith(base) ||
       sender.tab && !sender.tab.url?.startsWith(base) || message.action !== 'get' || !Number.isInteger(message.tabId) ||
       typeof message.documentId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(message.documentId)) throw new Error('Недоступный запрос событий.');
   const tab = await chrome.tabs.get(message.tabId);
   if (!/^https?:\/\//.test(tab.url || '')) throw new Error('Откройте HTTP(S)-страницу.');
   const state = await load();
   return state[message.tabId]?.documents[message.documentId] || {version: 1, startedAt: Date.now(), updatedAt: 0, counters: [], events: [], dropped: 0};
  }).then(snapshot => respond({ok: true, snapshot}), () => respond({ok: false, error: 'Не удалось прочитать журнал запросов.'}));
  return true;
 });
})(globalThis);
