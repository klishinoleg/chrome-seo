'use strict';
// SETTINGS → "Дашборд SEO": dashboard address, API token, daily collection and a manual run.
(() => {
 const $ = id => document.getElementById(id);
 if (!$('dash-url')) return;
 const call = (action, extra = {}) => chrome.runtime.sendMessage({type: 'seoDashboard', action, ...extra}).then(response => {
  if (!response?.ok) throw new Error(response?.error || 'Расширение не ответило.');
  return response.result;
 });
 let timer = null;
 function render(state) {
  $('dash-url').value = state.url;
  $('dash-token').placeholder = state.hasToken ? 'Токен сохранён (пустое поле оставляет его)' : 'Токен из `python -m seo_dashboard token`';
  $('dash-auto').checked = state.autoDaily;
  $('dash-time').value = state.dailyTime || '00:15';
  $('dash-zone').value = state.dailyZone || 'Europe/Berlin';
  $('dash-time').disabled = $('dash-zone').disabled = !state.autoDaily;
  $('dash-next').textContent = state.autoDaily && state.nextDaily
   ? `Следующий запуск: ${new Date(state.nextDaily).toLocaleString('ru-RU', {dateStyle: 'short', timeStyle: 'short'})} по времени этого компьютера. Chrome должен быть открыт; если он был закрыт, сбор начнётся в течение 5 минут после запуска.`
   : 'Автосбор выключен. По умолчанию 00:15 по Берлину — через 15 минут после ночного сбора дашборда из API.';
  $('dash-last').textContent = state.lastRun ? `Последний сбор: ${new Date(state.lastRun.at).toLocaleString('ru-RU')} · ${state.lastRun.summary}` : 'Сбора ещё не было.';
  progress(state.status);
 }
 function progress(status) {
  const running = !!status?.running;
  $('dash-collect').textContent = running ? 'Остановить сбор' : 'Собрать данные сейчас';
  if (running) $('dash-status').textContent = `Сбор: ${status.done} из ${status.total || '…'}${status.current ? ` · ${status.current}` : ''}`;
  if (running && !timer) timer = setInterval(async () => {
   const s = await call('status').catch(() => null);
   progress(s);
   if (!s?.running) { clearInterval(timer); timer = null; if (s?.summary) $('dash-status').textContent = s.summary; call('get').then(render).catch(() => {}); }
  }, 1500);
 }
 $('dash-save').addEventListener('click', async () => {
  try {
   render(await call('save', {url: $('dash-url').value, token: $('dash-token').value, autoDaily: $('dash-auto').checked,
    dailyTime: $('dash-time').value, dailyZone: $('dash-zone').value}));
   $('dash-token').value = '';
   $('dash-status').textContent = 'Сохранено.';
  } catch (error) { $('dash-status').textContent = error.message; }
 });
 $('dash-auto').addEventListener('change', () => { $('dash-time').disabled = $('dash-zone').disabled = !$('dash-auto').checked; });
 $('dash-test').addEventListener('click', async () => {
  $('dash-status').textContent = 'Проверяем…';
  try { await call('test'); $('dash-status').textContent = 'Связь с дашбордом есть, токен принят.'; }
  catch (error) { $('dash-status').textContent = error.message; }
 });
 $('dash-collect').addEventListener('click', async () => {
  try {
   const status = await call('status');
   if (status.running) { await call('cancel'); $('dash-status').textContent = 'Останавливаем после текущего ресурса…'; return; }
   progress(await call('collect'));
   $('dash-status').textContent = 'Сбор запущен: расширение откроет Search Console в фоновой вкладке.';
   progress({running: true, done: 0, total: 0});
  } catch (error) { $('dash-status').textContent = error.message; }
 });
 $('dash-import').addEventListener('click', async () => {
  $('dash-import').disabled = true;
  $('dash-status').textContent = 'Переносим историю ссылок из расширения в дашборд…';
  try { $('dash-status').textContent = (await call('importHistory')).summary; }
  catch (error) { $('dash-status').textContent = error.message; }
  finally { $('dash-import').disabled = false; }
 });
 $('dash-open').addEventListener('click', async () => {
  const state = await call('get').catch(() => null);
  chrome.tabs.create({url: state?.url || 'https://gsc.klishinoleg.work'});
 });
 call('get').then(render).catch(error => { $('dash-status').textContent = error.message; });
})();
