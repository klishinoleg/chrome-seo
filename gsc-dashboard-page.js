'use strict';
// Readers for Search Console report pages, injected by the dashboard collector (gsc-dashboard.js).
// They only read the page (and press the table's own pager); nothing is sent from here.
(() => {
 const revision = 2;
 if (globalThis.SeoGscDashboardPage?.revision === revision) return;
 const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
 const digits = text => {
  const clean = String(text || '').replace(/[^\d]/g, '');
  return clean && Number.isSafeInteger(Number(clean)) ? Number(clean) : null;
 };
 const domainColumns = [['Сайт', 'Site'], ['Страницы со ссылками на ресурс', 'Linking pages'], ['Страницы назначения', 'Target pages']];
 const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/i;
 function fire(node) {
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
   node.dispatchEvent(new MouseEvent(type, {bubbles: true, cancelable: true, view: window}));
 }
 async function until(read, timeout = 30000, step = 400) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
   try { last = read(); if (last) return last; } catch { /* page still rendering */ }
   await sleep(step);
  }
  return null;
 }
 function noData() {
  return /(?:Нет данных|No data|Нет ссылок|No links)/i.test(document.querySelector('main, [role="main"]')?.innerText || document.body.innerText);
 }

 // ---- Links overview: "External links · Total: 191 776" ----
 async function linksTotal() {
  const found = await until(() => {
   const text = document.body.innerText;
   const match = text.match(/(?:Внешние ссылки|External links)\s*(?:Всего|Total)\s*:?[ \u00a0]*(\d[\d \u00a0\u202f.,]*)/i);
   if (match) { const total = digits(match[1]); return total === 0 ? {total, empty: true} : {total}; }
   if (/(?:Сайты, ссылающиеся чаще всего|Top linking sites)/i.test(text) && noData()) return {total: 0, empty: true};
   return null;
  });
  if (!found) throw new Error('Не найден итог «Внешние ссылки · Всего» на странице ссылок.');
  return found;
 }

 // ---- Links drilldown: every row of "Top linking sites" ----
 function domainTable() {
  return [...document.querySelectorAll('table.i3WFpf')].find(table => {
   const headers = [...table.querySelectorAll('thead th')];
   return headers.length === 3 && headers.every((h, i) => domainColumns[i].includes(h.getAttribute('data-name')));
  }) || null;
 }
 function pager(table) {
  const report = table.closest('div[jsname="jyrRxf"]') || document;
  const label = [...report.querySelectorAll('.UwdJ1c')].map(n => n.textContent.replace(/\s+/g, ' ').trim()).find(Boolean) || '';
  const match = label.match(/([\d\s\u00a0\u202f.,]+?)\s*[–—-]\s*([\d\s\u00a0\u202f.,]+?)\s*(?:из|of)\s*([\d\s\u00a0\u202f.,]+)$/i);
  if (!match) return null;
  const next = report.querySelector('[data-paginate="next"]');
  return {start: digits(match[1]), end: digits(match[2]), total: digits(match[3]), label, next,
   nextDisabled: !next || next.getAttribute('aria-disabled') === 'true'};
 }
 function readRows(table, into) {
  for (const row of table.querySelectorAll('tbody tr')) {
   const cells = row.querySelectorAll('td');
   if (cells.length !== 3) throw new Error('Неизвестная строка таблицы доменов.');
   const domain = (cells[0].getAttribute('data-string-value') || '').toLowerCase();
   const links = digits(cells[1].getAttribute('data-numeric-value'));
   const targetPages = digits(cells[2].getAttribute('data-numeric-value'));
   if (!DOMAIN.test(domain) || links === null || targetPages === null) throw new Error(`Неизвестное значение в строке ${domain}.`);
   into.set(domain, {domain, links, target_pages: targetPages});
  }
 }
 async function setRowsPerPage(value) {
  const box = document.querySelector('[role="listbox"][jsname="S4nex"], div.utnMJd [role="listbox"]');
  const option = box?.querySelector(`[role="option"][data-value="${value}"]`);
  if (!box || !option || option.getAttribute('aria-selected') === 'true') return false;
  fire(box); await sleep(300); fire(option); await sleep(1200);
  return true;
 }
 async function domains() {
  // An empty report never draws the table: stop as soon as the page says "No data".
  const first = await until(() => {
   const table = domainTable(), info = table && pager(table);
   if (table && info) return {table, info};
   if (/(?:Сайты, ссылающиеся чаще всего|Top linking sites)/i.test(document.body.innerText) && noData()) return {empty: true};
   return null;
  });
  if (first?.empty) return {rows: [], total: 0, complete: true, empty: true};
  if (!first) {
   if (noData()) return {rows: [], total: 0, complete: true, empty: true};
   throw new Error('Таблица «Сайты, ссылающиеся чаще всего» не загрузилась.');
  }
  // Let the table settle: the row count must hold still for a moment.
  let count = -1;
  for (let i = 0; i < 10; i++) {
   const now = first.table.querySelectorAll('tbody tr').length;
   if (now === count) break;
   count = now; await sleep(500);
  }
  const rows = new Map();
  let table = domainTable(), info = pager(table);
  readRows(table, rows);
  const total = info.total;
  if (rows.size < total) {
   // The table keeps only part of the list in the page: walk it with the pager, 500 rows a page.
   await setRowsPerPage('500');
   for (let guard = 0; guard < 400; guard++) {
    table = domainTable(); info = table && pager(table);
    if (!info) throw new Error('Пагинация таблицы доменов не найдена.');
    readRows(table, rows);
    if (rows.size >= total || info.nextDisabled) break;
    const before = info.label;
    fire(info.next);
    const moved = await until(() => { const t = domainTable(), p = t && pager(t); return p && p.label !== before ? p : null; }, 20000, 300);
    if (!moved) throw new Error('Следующая страница таблицы доменов не открылась.');
    await sleep(400);
   }
  }
  return {rows: [...rows.values()], total, complete: rows.size === total};
 }

 // ---- Page indexing: Indexed / Not indexed and reasons ----
 function summaryCount(labels) {
  for (const label of document.querySelectorAll('div.V3oFR[title]')) {
   if (!labels.includes(label.getAttribute('title').trim())) continue;
   for (let node = label.parentElement, depth = 0; node && depth < 4; node = node.parentElement, depth++) {
    const value = node.querySelector('.nnLLaf[title]');
    if (value) return digits(value.getAttribute('title'));
   }
  }
  return null;
 }
 async function indexing() {
  const ready = await until(() => {
   const indexed = summaryCount(['Проиндексированные', 'Indexed']);
   const notIndexed = summaryCount(['Не проиндексировано', 'Not indexed']);
   return indexed !== null && notIndexed !== null ? {indexed, notIndexed} : null;
  });
  if (!ready) throw new Error('Не найдены счётчики «Проиндексированные / Не проиндексировано».');
  const table = [...document.querySelectorAll('table.i3WFpf')].find(t =>
   ['Причина', 'Reason'].includes(t.querySelector('thead th')?.getAttribute('data-name')));
  const reasons = [];
  if (table) {
   const headers = [...table.querySelectorAll('thead th')];
   const pagesAt = headers.findIndex(h => h.getAttribute('data-type') === 'number');
   const sourceAt = headers.findIndex(h => ['Источник', 'Source'].includes(h.getAttribute('data-name')));
   for (const row of table.querySelectorAll('tbody tr')) {
    const cells = [...row.querySelectorAll('td')];
    const reason = (cells[0]?.getAttribute('data-string-value') || cells[0]?.textContent || '').trim();
    const pages = digits(cells[pagesAt]?.getAttribute('data-numeric-value'));
    if (!reason || pages === null) continue;
    reasons.push({reason, source: sourceAt >= 0 ? (cells[sourceAt].getAttribute('data-string-value') || cells[sourceAt].textContent).trim() : null, pages});
   }
  }
  const date = document.body.innerText.match(/(?:Последнее обновление|Last update[d]?)\s*:?\s*(\d{1,2}\.\d{1,2}\.\d{4}|\d{4}-\d{2}-\d{2})/i);
  return {indexed: ready.indexed, not_indexed: ready.notIndexed, reasons, report_date: date ? date[1] : null};
 }

 globalThis.SeoGscDashboardPage = {revision, linksTotal, domains, indexing};
})();
