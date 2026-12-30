/* Trusted extension UI reader. Page messages never enter extension storage/workers. */
(() => {
  'use strict';
  const kinds = new Set(['yandex', 'ga4', 'ga', 'gtm', 'dataLayer']);
  const sources = new Set(['script', 'global', 'command', 'dataLayer', 'network']);
  const scalar = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
  function sanitize(value) {
    if (!value || value.version !== 1 || !Array.isArray(value.counters) || !Array.isArray(value.events)) return null;
    const rows = (items, isEvent) => items.slice(isEvent ? -200 : 0, isEvent ? undefined : 100).flatMap(item => {
      if (!item || !kinds.has(item.kind) || !sources.has(item.source)) return [];
      const row = { kind: item.kind, id: scalar(item.id, 100), source: item.source };
      if (isEvent) {
        row.eventName = scalar(item.eventName, 100);
        row.timestamp = Number.isFinite(item.timestamp) ? item.timestamp : 0;
        if (!row.eventName) return [];
      }
      return [row];
    });
    return { version: 1, startedAt: Number.isFinite(value.startedAt) ? value.startedAt : 0, startedLate: value.startedLate === true,
      updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
      counters: rows(value.counters, false), events: rows(value.events, true),
      dropped: Number.isSafeInteger(value.dropped) && value.dropped >= 0 ? value.dropped : 0 };
  }
  async function readSnapshot(tabId) {
    if (!Number.isInteger(tabId) || tabId < 0) return null;
    const read = target => chrome.scripting.executeScript({
      target, world: 'MAIN',
      func: () => {
        const observer = window.__chromeSeoAnalyticsV1;
        return observer && typeof observer.snapshot === 'function' ? observer.snapshot() : null;
      }
    });
    const results = await read({ tabId, frameIds: [0] });
    let result = results && results[0], page = sanitize(result && result.result);
    if (!page && result && typeof result.documentId === 'string' && result.documentId) {
      const documentId = result.documentId;
      const target = { tabId, documentIds: [documentId] };
      await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['analytics-page.js'] });
      const fresh = await read(target);
      result = fresh && fresh[0];
      if (!result || result.documentId !== documentId) return null;
      page = sanitize(result.result);
    }
    if (!page) return null;
    if (typeof result.documentId !== 'string' || !result.documentId) return page;
    let network = null;
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'seoAnalyticsNetwork', action: 'get', tabId, documentId: result.documentId });
      if (reply && reply.ok) network = sanitize(reply.snapshot);
    } catch (_) { /* Older workers do not provide passive network observations. */ }
    // URL equality cannot detect a same-URL reload while the worker read is pending.
    const current = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] }, world: 'MAIN', func: () => null
    });
    if (!current || !current[0] || current[0].documentId !== result.documentId) return null;
    if (!network) return page;
    const counters = [...page.counters];
    for (const item of network.counters) {
      if (!counters.some(known => known.kind === item.kind && known.id === item.id)) counters.push(item);
    }
    const combinedEvents = [...page.events, ...network.events].sort((a, b) => a.timestamp - b.timestamp);
    return { version: 1, startedAt: Math.min(page.startedAt, network.startedAt), startedLate: page.startedLate,
      updatedAt: Math.max(page.updatedAt, network.updatedAt), counters: counters.slice(0, 100),
      events: combinedEvents.slice(-200),
      dropped: page.dropped + network.dropped + Math.max(0, combinedEvents.length - 200) + Math.max(0, counters.length - 100) };
  }
  globalThis.ChromeSeoAnalytics = Object.freeze({ readSnapshot });
})();
