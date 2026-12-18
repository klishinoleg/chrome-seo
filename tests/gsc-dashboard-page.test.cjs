/* Readers of Search Console pages used by the dashboard collector, on static fixtures shaped like the real DOM. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const source = fs.readFileSync(path.join(__dirname, '..', 'gsc-dashboard-page.js'), 'utf8');
let checks = 0;
const check = (value, label) => { assert.ok(value, label); checks++; console.log(`PASS ${label}`); };

const linksOverview = `<main><h1>Ссылки</h1><div>Внешние ссылки</div><div>Всего: 191 776</div>
 <div>Страницы, на которые чаще всего ссылаются</div><div>Сайты, ссылающиеся чаще всего</div></main>`;

// Drilldown: 5 domains, the page keeps only 2 rows in the DOM and the pager loads the next 2.
const allRows = [['ruvuz.ru', 185161, 900], ['casemethod.ru', 6239, 40], ['kneu.edu.ua', 158, 3], ['msn.com', 35, 2], ['gosuslugi.ru', 25, 1]];
const drilldown = `<main><div jsname="jyrRxf" jscontroller="uk9a3"><table class="i3WFpf"><thead><tr>
 <th data-name="Сайт" data-type="string">Сайт</th><th data-name="Страницы со ссылками на ресурс" data-type="number">a</th><th data-name="Страницы назначения" data-type="number">b</th></tr></thead><tbody></tbody></table>
 <div class="utnMJd"><div role="listbox" jsname="S4nex"><div role="option" data-value="25" aria-selected="true">25</div><div role="option" data-value="500" aria-selected="false">500</div></div>
 <span class="UwdJ1c"></span><span data-paginate="previous" aria-disabled="true"></span><span data-paginate="next" aria-disabled="false"></span></div></div></main>
 <script>
  const rows = ${JSON.stringify(allRows)}; let start = 0; const size = 2;
  function draw() {
   document.querySelector('tbody').innerHTML = rows.slice(start, start + size).map(r => '<tr><td data-string-value="' + r[0] + '">' + r[0] + '</td><td data-numeric-value="' + r[1] + '"></td><td data-numeric-value="' + r[2] + '"></td></tr>').join('');
   document.querySelector('.UwdJ1c').textContent = (start + 1) + '–' + Math.min(start + size, rows.length) + ' из ' + rows.length;
   document.querySelector('[data-paginate=next]').setAttribute('aria-disabled', String(start + size >= rows.length));
  }
  document.querySelector('[data-paginate=next]').addEventListener('click', () => setTimeout(() => { start += size; draw(); }, 200));
  draw();
 </script>`;

const allInDom = drilldown.replace('const size = 2;', 'const size = 2; const hidden = true;')
 .replace("rows.slice(start, start + size).map(r => '<tr>", "rows.map((r, i) => '<tr' + (i >= size ? ' style=\"display: none\"' : '') + '>");

const index = `<main><div>Последнее обновление: 07.12.2026</div>
 <div><div><div class="V3oFR" title="Не проиндексировано"><span>Не проиндексировано</span></div><div class="nnLLaf vtZz6e" title="208">208</div></div></div>
 <div><div><div class="V3oFR" title="Проиндексированные"><span>Проиндексированные</span></div><div class="nnLLaf vtZz6e" title="1 104">1,1 тыс.</div></div></div>
 <table class="i3WFpf"><thead><tr><th data-name="Причина" data-type="string"></th><th data-name="Источник" data-type="string"></th><th data-name="Проверка" data-type="string"></th><th data-type="string"></th><th data-name="Страницы" data-type="number"></th></tr></thead>
 <tbody><tr><td data-string-value="Страница с переадресацией"></td><td data-string-value="Сайт">Сайт</td><td></td><td></td><td data-numeric-value="37"></td></tr>
 <tr><td data-string-value="Обнаружена, не проиндексирована"></td><td data-string-value="Системы google">Системы google</td><td></td><td></td><td data-numeric-value="36"></td></tr></tbody></table></main>`;

(async () => {
 const browser = await chromium.launch(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {});
 let page = await browser.newPage();
 const run = async (html, method) => {
  await page.close(); page = await browser.newPage(); // a fresh window: fixture scripts declare globals
  await page.setContent(html);
  await page.addScriptTag({content: source});
  return page.evaluate(name => globalThis.SeoGscDashboardPage[name](), method);
 };
 const total = await run(linksOverview, 'linksTotal');
 check(total.total === 191776, 'links total is read with a non-breaking thousands separator');

 const zero = await run(linksOverview.replace(/191.776/, '0'), 'linksTotal');
 check(zero.total === 0 && zero.empty, 'zero external links mark the report empty');

 const started = Date.now();
 const none = await run('<main><div>Сайты, ссылающиеся чаще всего</div><div>Нет данных</div></main>', 'domains');
 check(none.empty && none.rows.length === 0 && Date.now() - started < 5000, 'empty domain report returns at once instead of waiting 30 s');

 const paged = await run(drilldown, 'domains');
 check(paged.total === 5 && paged.complete && paged.rows.length === 5, 'paged domain table is walked to the end');
 check(paged.rows.find(r => r.domain === 'gosuslugi.ru').links === 25 && paged.rows[0].target_pages === 900, 'domain rows keep links and target pages');

 const dom = await run(allInDom, 'domains');
 check(dom.complete && dom.rows.length === 5, 'rows hidden by the pager but present in the DOM are read without paging');

 const idx = await run(index, 'indexing');
 check(idx.indexed === 1104 && idx.not_indexed === 208, 'exact counts come from title attributes, not the abbreviated text');
 check(idx.reasons.length === 2 && idx.reasons[1].source === 'Системы google' && idx.reasons[0].pages === 37, 'reasons keep source and page count');
 check(idx.report_date === '07.12.2026', 'report date is read');

 await page.close(); page = await browser.newPage();
 await page.setContent('<main><table class="i3WFpf"><thead><tr><th data-name="Другое"></th></tr></thead></table></main>');
 await page.addScriptTag({content: source});
 const failed = await page.evaluate(() => Promise.race([
  globalThis.SeoGscDashboardPage.indexing().then(() => 'resolved', e => e.message),
  new Promise(r => setTimeout(() => r('pending'), 1500))]));
 check(failed === 'pending' || /Не найдены/.test(failed), 'unknown page never yields made-up counts');
 await browser.close();
 console.log(`${checks} checks passed`);
})().catch(error => { console.error(error); process.exit(1); });
