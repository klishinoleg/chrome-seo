/* Page-world observation only. Never forwards arguments, URLs or page payloads. */
(() => {
  'use strict';
  if (window !== window.top || !/^https?:$/.test(location.protocol) || window.__chromeSeoAnalyticsV1) return;
  const startedAt = Date.now(), counters = [], events = [];
  const startedLate = document.readyState !== 'loading';
  let dropped = 0, updatedAt = startedAt, callDepth = 0;
  const seenCommands = new WeakSet(), wrapped = new WeakMap(), watchedArrays = new WeakMap();
  const gaIds = new Set();
  const safeName = value => typeof value === 'string' && /^[\p{L}\p{N}_ .:/-]{1,100}$/u.test(value) ? value : '';
  const safeId = (kind, value) => {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    const id = String(value);
    return (kind === 'yandex' ? /^\d{1,20}$/ : /^(?:G-[A-Z0-9]+|GT-[A-Z0-9]+|GTM-[A-Z0-9]+|UA-\d+-\d+)$/).test(id) ? id : '';
  };
  function counter(kind, value, source) {
    const id = safeId(kind, value);
    if (!id) return;
    if (counters.some(item => item.kind === kind && item.id === id)) return;
    if (counters.length >= 100) { dropped++; return; }
    if (kind === 'ga4' || kind === 'ga') gaIds.add(id);
    counters.push({ kind, id, source }); updatedAt = Date.now();
  }
  function event(kind, id, value, source) {
    const eventName = safeName(value);
    if (!eventName) return;
    if (events.length >= 200) { events.shift(); dropped++; }
    events.push({ kind, id, eventName, timestamp: Date.now(), source }); updatedAt = Date.now();
  }
  function command(name, args, source = 'command') {
    if (!args || typeof args !== 'object') return;
    if (seenCommands.has(args)) return;
    seenCommands.add(args);
    if (name === 'ym') {
      counter('yandex', args[0], source);
      if (args[1] === 'reachGoal') event('yandex', safeId('yandex', args[0]), args[2], source);
    } else if (name === 'gtag') {
      if (args[0] === 'config') counter(String(args[1]).startsWith('UA-') ? 'ga' : 'ga4', args[1], source);
      if (args[0] === 'event') {
        const sendTo = args[2] && typeof args[2] === 'object' ? args[2].send_to : null;
        const targets = typeof sendTo === 'string' ? [sendTo] : Array.isArray(sendTo) ? sendTo.slice(0, 20) : [...gaIds];
        if (!targets.length) event('ga4', '', args[1], source);
        for (const target of targets) {
          const kind = typeof target === 'string' && target.startsWith('UA-') ? 'ga' : 'ga4';
          const id = safeId(kind, target); if (id) { counter(kind, id, source); event(kind, id, args[1], source); }
        }
      }
    } else if (name === 'ga') {
      const action = typeof args[0] === 'string' ? args[0].split('.').pop() : '';
      if (action === 'create') counter('ga', args[1], source);
      if (action === 'send' && args[1] === 'event') {
        const label = typeof args[3] === 'string' ? args[3] : '';
        if (!gaIds.size) event('ga', '', label, source);
        for (const id of gaIds) if (id.startsWith('UA-')) event('ga', id, label, source);
      }
    }
  }
  function layerItem(item) {
    if (!item || typeof item !== 'object') return;
    if (typeof item[0] === 'string') {
      if (!callDepth) command('gtag', item, 'dataLayer');
      else seenCommands.add(item);
    }
    else if (!seenCommands.has(item)) {
      seenCommands.add(item);
      if (typeof item.event === 'string') event('dataLayer', '', item.event, 'dataLayer');
    }
  }
  // Observation failures must never prevent a page's analytics call.
  const observe = fn => { try { fn(); } catch (_) { /* Page-owned accessors may throw. */ } };
  function arrayWatch(array, reader, skipNested = true) {
    if (!Array.isArray(array)) return;
    for (const item of array.slice(-200)) observe(() => reader(item));
    const original = array.push;
    if (typeof original !== 'function' || watchedArrays.get(array) === original) return;
    const proxy = new Proxy(original, {
      apply(target, thisArg, args) {
        if (!callDepth || !skipNested) for (const item of args) observe(() => reader(item));
        else for (const item of args) if (item && typeof item === 'object') seenCommands.add(item);
        return Reflect.apply(target, thisArg, args);
      }
    });
    observe(() => { array.push = proxy; if (array.push === proxy) watchedArrays.set(array, proxy); });
  }
  function functionWatch(name, value) {
    if (typeof value !== 'function') return value;
    if (wrapped.has(value)) return wrapped.get(value);
    const proxy = new Proxy(value, {
      apply(target, thisArg, args) {
        observe(() => command(name, args));
        const queueKey = name === 'ym' ? 'a' : name === 'ga' ? 'q' : null;
        let previousQueue, previousLength = 0;
        observe(() => {
          previousQueue = queueKey && target[queueKey];
          if (Array.isArray(previousQueue)) previousLength = previousQueue.length;
        });
        callDepth++;
        try { return Reflect.apply(target, thisArg, args); } finally {
          observe(() => {
            const queue = queueKey && target[queueKey];
            if (!Array.isArray(queue)) return;
            // Snippets often create .a/.q inside their first call. Their own
            // arguments object differs from the Proxy's args array.
            const start = queue === previousQueue ? previousLength : 0;
            for (const item of queue.slice(Math.max(start, queue.length - 200))) {
              if (item && typeof item === 'object' && item.length === args.length && args.every((value, index) => item[index] === value)) seenCommands.add(item);
            }
            arrayWatch(queue, item => command(name, item));
          });
          callDepth--;
        }
      }
    });
    wrapped.set(value, proxy); wrapped.set(proxy, proxy);
    return proxy;
  }
  function inspect(name, value) {
    if (name === 'dataLayer') { arrayWatch(value, layerItem, false); return value; }
    if (typeof value === 'function') {
      if (name === 'ym') arrayWatch(value.a, item => command('ym', item));
      if (name === 'ga') arrayWatch(value.q, item => command('ga', item));
      return functionWatch(name, value);
    }
    return value;
  }
  function watch(name) {
    observe(() => {
      const descriptor = Object.getOwnPropertyDescriptor(window, name);
      // Existing accessors and read-only globals belong to the page.
      if (descriptor && (!descriptor.configurable || !('value' in descriptor) || !descriptor.writable)) {
        inspect(name, window[name]); return;
      }
      let value = inspect(name, descriptor && descriptor.value);
      Object.defineProperty(window, name, {
        configurable: true, enumerable: descriptor ? descriptor.enumerable : true,
        get: () => value,
        set(next) { value = next; observe(() => { value = inspect(name, next); }); }
      });
    });
  }
  function scripts() {
    for (const node of document.querySelectorAll('script[src]')) observe(() => {
      const url = new URL(node.src, location.href);
      if (/(^|\.)googletagmanager\.com$/.test(url.hostname)) {
        const id = url.searchParams.get('id');
        counter(id && id.startsWith('GTM-') ? 'gtm' : id && id.startsWith('UA-') ? 'ga' : 'ga4', id, 'script');
      }
      if (/(^|\.)mc\.yandex\.(ru|com)$/.test(url.hostname)) {
        const match = url.pathname.match(/\/(?:watch|tag)\/(\d+)/); if (match) counter('yandex', match[1], 'script');
      }
    });
    // Parse only counter declarations/known provider URLs. Never execute page text
    // or infer historical events from source code.
    let remaining = 262144;
    for (const node of Array.from(document.querySelectorAll('script:not([src]),noscript')).slice(0, 200)) {
      if (remaining <= 0) break;
      const text = String(node.textContent || '').slice(0, Math.min(32768, remaining));
      remaining -= text.length;
      for (const match of text.matchAll(/\bym\s*\(\s*['"]?(\d{1,20})['"]?\s*,\s*['"]init['"]/g)) counter('yandex', match[1], 'script');
      for (const match of text.matchAll(/\(\s*window\s*,\s*document\s*,\s*['"]script['"]\s*,\s*['"][\w-]+['"]\s*,\s*['"](GTM-[A-Z0-9]+)['"]/g)) counter('gtm', match[1], 'script');
      for (const match of text.matchAll(/https?:\/\/(?:www\.)?googletagmanager\.com\/(?:ns\.html|gtm\.js)\?id=(GTM-[A-Z0-9]+)(?=[&'"\s<>]|$)/g)) counter('gtm', match[1], 'script');
      for (const match of text.matchAll(/https?:\/\/mc\.yandex\.(?:ru|com)\/watch\/(\d{1,20})(?=[?/'"\s<>]|$)/g)) counter('yandex', match[1], 'script');
    }
    observe(() => {
      const registry = window.Ya && window.Ya.Metrika2;
      if (registry && typeof registry.counters === 'function') {
        for (const entry of registry.counters().slice(0, 100)) counter('yandex', entry.id, 'global');
      }
      if (typeof window.ga === 'function' && typeof window.ga.getAll === 'function') {
        for (const tracker of window.ga.getAll().slice(0, 100)) counter('ga', tracker.get('trackingId'), 'global');
      }
      for (const key of Object.keys(window)) {
        const match = key.match(/^yaCounter(\d+)$/); if (match) counter('yandex', match[1], 'global');
      }
    });
  }
  Object.defineProperty(window, '__chromeSeoAnalyticsV1', { configurable: true, value: Object.freeze({
    snapshot() {
      observe(scripts);
      return { version: 1, startedAt, startedLate, updatedAt, counters: counters.map(item => ({ ...item })), events: events.map(item => ({ ...item })), dropped };
    }
  }) });
  for (const name of ['ym', 'gtag', 'ga', 'dataLayer']) watch(name);
  observe(scripts);
  new MutationObserver(() => observe(scripts)).observe(document, { childList: true, subtree: true });
  setInterval(() => {
    for (const name of ['ym', 'gtag', 'ga', 'dataLayer']) observe(() => {
      const value = window[name], next = inspect(name, value);
      if (next !== value) window[name] = next;
    });
  }, 1000);
})();
