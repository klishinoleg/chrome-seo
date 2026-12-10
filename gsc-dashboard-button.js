'use strict';
// "Собрать данные" button on Search Console pages: walks every property and uploads to the dashboard.
(() => {
 if (window.top !== window || document.getElementById('seo-dashboard-collect')) return;
 const box = document.createElement('div');
 box.id = 'seo-dashboard-collect';
 box.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:2147483000;display:flex;gap:8px;align-items:center;font:13px/1.3 Arial,sans-serif;max-width:min(520px,calc(100vw - 32px))';
 const button = document.createElement('button');
 button.type = 'button';
 button.textContent = 'Собрать данные → дашборд';
 button.title = 'Пройти по всем ресурсам Search Console и отправить ссылки и индексирование в SEO-дашборд';
 button.style.cssText = 'padding:8px 14px;border:0;border-radius:18px;background:#1a73e8;color:#fff;font:600 13px Arial,sans-serif;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25)';
 const note = document.createElement('span');
 note.style.cssText = 'padding:6px 10px;border-radius:12px;background:#fff;color:#3c4043;box-shadow:0 1px 6px rgba(0,0,0,.2);display:none';
 box.append(button, note);
 (document.body || document.documentElement).append(box);

 const send = action => new Promise(resolve => {
  try { chrome.runtime.sendMessage({type: 'seoDashboard', action}, response => resolve(chrome.runtime.lastError ? {ok: false, error: 'Расширение перезагружено: обновите страницу.'} : response)); }
  catch { resolve({ok: false, error: 'Расширение перезагружено: обновите страницу.'}); }
 });
 let timer = null;
 function show(text) { note.textContent = text; note.style.display = text ? 'inline-block' : 'none'; }
 function render(status) {
  if (status?.running) {
   button.textContent = 'Остановить сбор';
   show(`Сбор: ${status.done} из ${status.total || '…'}${status.current ? ` · ${status.current}` : ''}`);
  } else {
   button.textContent = 'Собрать данные → дашборд';
   if (status?.summary) show(status.summary);
  }
 }
 async function poll() {
  const response = await send('status');
  if (!response?.ok) { show(response?.error || ''); clearInterval(timer); timer = null; return; }
  render(response.result);
  if (!response.result.running) { clearInterval(timer); timer = null; }
 }
 button.addEventListener('click', async () => {
  const current = await send('status');
  if (current?.result?.running) { await send('cancel'); show('Останавливаем после текущего ресурса…'); return; }
  const settings = await send('get');
  if (!settings?.ok) { show(settings?.error || 'Расширение недоступно.'); return; }
  if (!settings.result.hasToken) { show('Укажите адрес и токен дашборда: значок расширения → SETTINGS → Дашборд SEO.'); return; }
  const started = await send('collect');
  if (!started?.ok) { show(started.error); return; }
  show('Запуск…');
  if (!timer) timer = setInterval(poll, 1500);
 });
 // A run started elsewhere (popup, daily alarm) is shown here as well.
 send('status').then(response => { if (response?.ok && response.result.running) { render(response.result); timer = setInterval(poll, 1500); } });
})();
