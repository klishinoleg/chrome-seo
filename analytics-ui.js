/* Local top-frame analytics observations; provider delivery is not inferred. */
'use strict';
(() => {
 const counters=document.getElementById('analytics-counters');
 const dialog=document.getElementById('analytics-dialog');
 const body=document.getElementById('analytics-observations');
 let revision=0,context=null,selected=null;
 const sources={network:'Попытка запроса',command:'Вызов',dataLayer:'dataLayer',script:'Скрипт',global:'Глобальный объект','network-initiation':'Начало запроса'};
 const names={yandex:'YM',ga4:'GA4',ga:'GA',gtm:'GTM',dataLayer:'dataLayer'};
 function node(tag,text){const value=document.createElement(tag);value.textContent=text;return value;}
 function show(data,counter){
  body.replaceChildren();
  body.append(node('h2',`${names[counter.kind]||counter.kind} · ${counter.id}`));
  const events=(data.events||[]).filter(event=>counter.kind==='gtm'&&event.kind==='dataLayer'||event.kind===counter.kind&&(!event.id||event.id===counter.id));
  if(counter.kind==='gtm')body.append(node('p','dataLayer — общий слой страницы; событие не привязано к отдельному контейнеру GTM.'));
  if(!events.length)body.append(node('p','События пока не наблюдались.'));
  for(const event of events){const time=new Date(event.timestamp);body.append(node('p',`${Number.isNaN(time.getTime())?'—':time.toLocaleTimeString('ru-RU')} · ${names[event.kind]||event.kind} · ${event.eventName||'—'} · ${sources[event.source]||event.source||'—'}`));}
  if(data.dropped)body.append(node('p','Часть ранних событий вышла за ограничение журнала.'));
  if(!dialog.open)dialog.showModal();
 }
 async function refresh(){
  const token=++revision;counters.replaceChildren();
  try{
   const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
   if(!tab?.id||!/^https?:\/\//i.test(tab.url||'')){selected=null;context=null;if(dialog.open)dialog.close();return;}
   if(context&&(context.id!==tab.id||context.url!==tab.url)){selected=null;if(dialog.open)dialog.close();}
   context={id:tab.id,url:tab.url};
   const data=await globalThis.ChromeSeoAnalytics.readSnapshot(tab.id);
   const [active]=await chrome.tabs.query({active:true,currentWindow:true});
   if(token!==revision||active?.id!==tab.id||active.url!==tab.url||!data)return;
   for(const counter of data.counters||[]){const button=node('button',counter.id);button.type='button';button.className=counter.kind==='yandex'?'analytics-ym':'analytics-google';button.title=`Наблюдаемые события ${names[counter.kind]||counter.kind} ${counter.id}`;button.setAttribute('aria-label',button.title);button.addEventListener('click',()=>{selected=counter;void refresh();});counters.append(button);}
   if(selected){const current=(data.counters||[]).find(item=>item.kind===selected.kind&&item.id===selected.id);if(current)show(data,current);else{selected=null;if(dialog.open)dialog.close();}}
  }catch{/* Unsupported or unavailable page: leave header empty. */}
 }
 dialog.addEventListener('close',()=>{selected=null;});
 document.getElementById('analytics-close').addEventListener('click',()=>dialog.close());
 chrome.tabs.onActivated?.addListener(()=>{selected=null;if(dialog.open)dialog.close();void refresh();});
 chrome.tabs.onUpdated?.addListener((id,change)=>{if(id!==context?.id)return;if(change.url||change.status==='loading'){selected=null;if(dialog.open)dialog.close();}void refresh();});
 document.getElementById('refresh').addEventListener('click',()=>void refresh());
 setInterval(()=>void refresh(),2000);
 void refresh();
})();
