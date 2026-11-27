/* Inject transport failures into the actual popup controller; no external requests. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '..', 'gsc-popup.js'), 'utf8');
const resource = 'https://channel.example/';
const url = 'https://search.google.com/search-console/links/drilldown?resource_id=' + encodeURIComponent(resource) + '&type=DOMAIN';
const snapshot = {url, resourceId: resource, rows: [{domain: 'source.example', links: 3, targetPages: 1}]};
const channelError = 'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received';
let checks = 0;
function element() {
  return {textContent: '', hidden: false, disabled: false, children: [], listeners: {},
    classList: {contains: () => false}, append(...items) {this.children.push(...items);},
    replaceChildren(...items) {this.children = items;}, addEventListener(event, fn) {this.listeners[event] = fn;}};
}
async function scenario(mode, committed = true) {
  const elements = new Map();
  const get = id => {if (!elements.has(id)) elements.set(id, element()); return elements.get(id);};
  const calls = [];
  let switched = false;
  const state = {resourceId: resource, history: [], summary: {lastCheckedAt: '2026-11-27T08:00:00.000Z', domains: []}, sync: {pending: true, connected: false}};
  const sandbox = {document: {getElementById: get, querySelector: () => get('tab'), createElement: element},
    console, setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 20)), clearTimeout,
    crypto: {randomUUID: () => 'capture-test-id'}, selectInspectorTab() {},
    SeoGscPage: {page: value => value === url, resource: value => value === url ? resource : ''},
    chrome: {tabs: {query: async () => [{id: switched ? 8 : 7, url}], onActivated: {addListener() {}}, onUpdated: {addListener() {}}},
      scripting: {executeScript: async options => options.files ? [] : [{result: {snapshot}}]},
      runtime: {sendMessage: async message => {
        calls.push(message);
        if (message.action === 'capture') {
          if (mode === 'timeout') return new Promise(() => {});
          if (mode === 'switch') switched = true;
          if (mode === 'validation') return {ok: false, error: 'Invalid GSC page coverage'};
          throw new Error(channelError);
        }
        if (message.action === 'captureStatus') {
          if (mode === 'recovery-fails') throw new Error(channelError);
          return {ok: true, result: {...state, capture: {id: message.captureId, status: committed ? 'committed' : 'not_found'}}};
        }
        return {ok: true, result: state};
      }}}};
  vm.runInNewContext(source, sandbox);
  await new Promise(resolve => setImmediate(resolve));
  await Promise.race([get('gsc-capture').listeners.click(), new Promise((_, reject) => setTimeout(() => reject(new Error('Save remained pending')), 200))]);
  return {get, calls};
}
(async () => {
  let result = await scenario('closed');
  assert.equal(result.calls.filter(x => x.action === 'capture').length, 1);
  assert.equal(result.calls.find(x => x.action === 'capture')?.captureId, 'capture-test-id');
  assert.equal(result.calls.filter(x => x.action === 'captureStatus').length, 1);
  assert.match(result.get('gsc-status').textContent, /сохранена локально/i);
  assert.equal(result.get('gsc-capture').disabled, false);
  console.log('PASS lost acknowledgement reconciles the durable capture by ID without replay'); checks++;
  result = await scenario('closed', false);
  assert.doesNotMatch(result.get('gsc-status').textContent, /страница сохранена/i);
  assert.match(result.get('gsc-status').textContent, /не подтвержден/i);
  console.log('PASS missing durable receipt never claims a successful capture'); checks++;
  result = await scenario('timeout');
  assert.equal(result.calls.filter(x => x.action === 'capture').length, 1);
  assert.match(result.get('gsc-status').textContent, /сохранена локально/i);
  assert.equal(result.get('gsc-capture').disabled, false);
  console.log('PASS unresponsive transport has a deadline and recovers the committed receipt'); checks++;
  result = await scenario('recovery-fails');
  assert.match(result.get('gsc-status').textContent, /не подтвержден/i);
  assert.doesNotMatch(result.get('gsc-status').textContent, /A listener/);
  assert.equal(result.get('gsc-capture').disabled, false);
  console.log('PASS failed recovery gives an actionable Russian uncertainty message and unlocks Save'); checks++;
  result = await scenario('validation');
  assert.equal(result.calls.filter(x => x.action === 'captureStatus').length, 0);
  assert.match(result.get('gsc-status').textContent, /Invalid GSC page coverage/);
  console.log('PASS validation errors retain their meaning without transport recovery'); checks++;
  result = await scenario('switch');
  assert.equal(result.calls.filter(x => x.action === 'captureStatus').length, 0);
  assert.match(result.get('gsc-status').textContent, /не подтвержден/i);
  console.log('PASS switched active tab cannot reconcile or display another capture context'); checks++;
  console.log(`PASS ${checks} popup channel recovery checks`);
})().catch(error => {console.error(error); process.exitCode = 1;});
