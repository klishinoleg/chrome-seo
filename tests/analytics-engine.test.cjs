const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../analytics-page.js'), 'utf8');
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks++; }
function fixture(initial = {}) {
  const intervals = [], window = { ...initial }; window.top = window;
  const context = { window, location: { protocol: 'https:', href: 'https://example.test/' },
    document: { querySelectorAll: () => [] }, URL, Date, setInterval: fn => intervals.push(fn),
    MutationObserver: class { observe() {} } };
  vm.createContext(context); vm.runInContext(source, context);
  return { window, read: () => window.__chromeSeoAnalyticsV1.snapshot(), tick: () => intervals.forEach(fn => fn()) };
}
const queued = ['123', 'reachGoal', 'early_goal', { secret: 'hidden' }];
const ym = function (...args) { ym.a.push(args); return this; }; ym.a = [queued];
const f = fixture({ ym, dataLayer: [{ event: 'early_layer', token: 'hidden' }, ['config', 'G-TEST']] });
ok(f.read().counters.some(x => x.id === '123'), 'preexisting ym ID');
ok(f.read().events.some(x => x.eventName === 'early_goal'), 'preexisting ym queue');
ok(f.read().events.some(x => x.kind === 'dataLayer'), 'distinct dataLayer event');
const owner = {};
ok(f.window.ym.call(owner, 123, 'reachGoal', 'later_goal') === owner, 'preserves this/return');
ok(f.window.ym.a === ym.a && ym.a.length === 2, 'preserves queue');
const sentinel = new Error('original');
f.window.ym = function () { throw sentinel; };
assert.throws(() => f.window.ym(123, 'reachGoal', 'throws'), error => error === sentinel); checks++;
let callback = 0;
f.window.ym = function (id, command, name, params, fn) { fn(); return 47; };
ok(f.window.ym(123, 'reachGoal', 'callback', { password: 'hidden' }, () => callback++) === 47 && callback === 1, 'callback exactly once and return');
f.window.gtag = function () { f.window.dataLayer.push(arguments); return 12; };
ok(f.window.gtag('event', 'purchase', { send_to: 'G-TEST', email: 'hidden' }) === 12, 'gtag return preserved');
ok(f.read().events.filter(x => x.eventName === 'purchase').length === 1, 'nested dataLayer no duplicate');
f.tick();
ok(f.read().events.filter(x => x.eventName === 'purchase').length === 1, 'queue rescans do not replay nested gtag commands');
const before = f.window.dataLayer.length;
ok(f.window.dataLayer.push({ event: 'layer_after' }) === before + 1, 'array push return');
f.window.ga = function () {}; f.window.ga('create', 'UA-123-1'); f.window.ga('send', 'event', 'category', 'action');
ok(f.read().counters.some(x => x.id === 'UA-123-1'), 'legacy ga ID');
ok(f.read().events.some(x => x.kind === 'ga' && x.eventName === 'action'), 'legacy ga event action');
f.window.ym = function () { f.window.dataLayer.push({ event: 'callback_layer' }); };
f.window.ym(123, 'reachGoal', 'callback_outer');
ok(f.read().events.some(x => x.eventName === 'callback_layer'), 'nested callback dataLayer retained');
for (let i = 0; i < 240; i++) f.window.dataLayer.push({ event: `bounded_${i}`, query: 'secret' });
ok(f.read().events.length === 200 && f.read().dropped > 0, 'bounded ring');
const result = JSON.stringify(f.read());
ok(!result.includes('hidden') && !result.includes('password') && !result.includes('email') && !result.includes('query'), 'payload absent');
ok(f.read().events.every(x => Object.keys(x).sort().join(',') === 'eventName,id,kind,source,timestamp'), 'strict event fields');
const oldObserver = f.window.__chromeSeoAnalyticsV1;
vm.runInNewContext(source, { window: f.window, location: { protocol: 'https:' } });
ok(oldObserver === f.window.__chromeSeoAnalyticsV1, 'idempotent reinjection');
const r = fixture(); Object.defineProperty(r.window, 'ym', { value: ym, writable: false }); r.tick();
ok(r.window.ym === ym, 'read-only fallback leaves page global');
const capped = fixture({ gtag() {} });
const dynamic = fixture();
dynamic.window.ym = function () {
  (dynamic.window.ym.a = dynamic.window.ym.a || []).push(arguments);
  return 19;
};
ok(dynamic.window.ym(123, 'reachGoal', 'dynamic_early') === 19, 'dynamic queue return');
dynamic.tick();
ok(dynamic.read().events.filter(x => x.eventName === 'dynamic_early').length === 1, 'first-call-created ym queue is not replayed');
dynamic.window.ym(123, 'reachGoal', 'dynamic_repeated');
dynamic.window.ym(123, 'reachGoal', 'dynamic_repeated');
dynamic.tick();
ok(dynamic.read().events.filter(x => x.eventName === 'dynamic_repeated').length === 2, 'legitimate identical ym calls stay distinct');
const dynamicGa = fixture();
dynamicGa.window.ga = function () {
  (dynamicGa.window.ga.q = dynamicGa.window.ga.q || []).push(arguments);
  throw sentinel;
};
assert.throws(() => dynamicGa.window.ga('send', 'event', 'category', 'first_ga'), error => error === sentinel); checks++;
dynamicGa.tick();
ok(dynamicGa.read().events.filter(x => x.eventName === 'first_ga').length === 1, 'first-call-created ga queue deduped even after original throw');
for (let i = 0; i < 150; i++) capped.window.gtag('config', `G-ID${i}`);
capped.window.gtag('event', 'fanout');
ok(capped.read().events.length <= 100, 'counter target set capped before insertion');
const takeover = fixture({ dataLayer: [] });
const initialPush = takeover.window.dataLayer.push;
let takeoverCalls = 0, takeoverReceiver;
takeover.window.dataLayer.push = function (...args) {
  takeoverCalls++; takeoverReceiver = this;
  return Reflect.apply(initialPush, this, args);
};
takeover.tick();
ok(takeover.window.dataLayer.push !== initialPush, 'takeover method retained through observation');
ok(takeover.window.dataLayer.push({ event: 'after_takeover' }) === 1 && takeoverCalls === 1 && takeoverReceiver === takeover.window.dataLayer, 'takeover receiver return and call count preserved');
ok(takeover.read().events.filter(x => x.eventName === 'after_takeover').length === 1, 'takeover observed exactly once');
takeover.window.dataLayer.push = Array.prototype.push;
takeover.window.dataLayer.push({ event: 'between_polls' });
takeover.tick(); takeover.tick();
ok(takeover.read().events.filter(x => x.eventName === 'between_polls').length === 1, 'queued takeover gap recovered without duplicates');
takeover.window.dataLayer.push({ event: 'fresh_takeover' });
ok(takeover.read().events.filter(x => x.eventName === 'fresh_takeover').length === 1, 'standalone replacement observed after poll');
takeover.window.dataLayer.push = function () { throw sentinel; };
takeover.tick();
assert.throws(() => takeover.window.dataLayer.push({ event: 'takeover_throw' }), error => error === sentinel); checks++;
ok(takeover.read().events.some(x => x.eventName === 'takeover_throw'), 'replacement throwing push still observed');
const bridgeContext = { chrome: { scripting: { executeScript: async () => [{ result: f.read() }] } } };
vm.createContext(bridgeContext);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../analytics-bridge.js'), 'utf8'), bridgeContext);
(async () => {
 const snapshot = await bridgeContext.ChromeSeoAnalytics.readSnapshot(9);
 ok(snapshot.events.length === 200, 'trusted bridge bounded snapshot');
 ok(await bridgeContext.ChromeSeoAnalytics.readSnapshot(-1) === null, 'invalid tab refused');
 let message;
 bridgeContext.chrome.scripting.executeScript = async () => [{ result: f.read(), documentId: 'document-new' }];
 bridgeContext.chrome.runtime = { sendMessage: async request => {
   message = request;
   return { ok: true, snapshot: { version: 1, startedAt: 1, updatedAt: Date.now(), dropped: 0,
     counters: [{ kind: 'ga4', id: 'G-NETWORK', source: 'network', payload: 'hidden' }],
     events: [{ kind: 'ga4', id: 'G-NETWORK', eventName: 'attempted', timestamp: Date.now() + 1, source: 'network', query: 'hidden' }] } };
 } };
 const merged = await bridgeContext.ChromeSeoAnalytics.readSnapshot(9);
 ok(message.tabId === 9 && message.documentId === 'document-new' && message.action === 'get', 'document-scoped trusted request');
 ok(merged.counters.some(x => x.id === 'G-NETWORK') && merged.events.length === 200 && merged.events.at(-1).source === 'network', 'bounded merged evidence');
 ok(!JSON.stringify(merged).includes('hidden'), 'network unknown fields stripped');
 let injections = 0;
 bridgeContext.chrome.scripting.executeScript = async () => [{
   result: injections++ === 0 ? f.read() : null,
   documentId: injections === 1 ? 'document-before' : 'document-after'
 }];
 ok(await bridgeContext.ChromeSeoAnalytics.readSnapshot(9) === null, 'same-URL document replacement during network merge refused');
 bridgeContext.chrome.scripting.executeScript = async () => [{ result: f.read(), documentId: 'document-new' }];
 bridgeContext.chrome.runtime.sendMessage = async () => { throw new Error('no receiver'); };
 ok((await bridgeContext.ChromeSeoAnalytics.readSnapshot(9)).events.length === 200, 'older worker fallback');
 console.log(`Analytics engine: ${checks} assertions passed`);
})().catch(error => { console.error(error); process.exitCode = 1; });
