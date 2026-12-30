/* Local top-frame analytics observations; provider delivery is not inferred. */
'use strict';
(() => {
 const counters=document.getElementById('analytics-counters');
 const dialog=document.getElementById('analytics-dialog');
 const body=document.getElementById('analytics-observations');
 let revision=0,context=null,selected=null,latest=null,busy=false,queued=false,dialogSignature=null;
 const buttons=new Map();
 const sources={network:'Попытка запроса',command:'Вызов',dataLayer:'dataLayer',script:'Скрипт',global:'Глобальный объект','network-initiation':'Начало запроса'};
 const names={yandex:'YM',ga4:'GA4',ga:'GA',gtm:'GTM',dataLayer:'dataLayer'};
 const lateText='Наблюдение подключено сейчас; прежние события недоступны';
 const key=counter=>`${counter.kind}:${counter.id}`;
 function node(tag,text){const value=document.createElement(tag);value.textContent=text;return value;}
 function close(){selected=null;dialogSignature=null;if(dialog.open)dialog.close();}
 function hint(text,title=''){
  const value=node('span',text);value.className='analytics-hint';value.setAttribute('role','status');
  if(title)value.title=title;
  return value;
 }
 function reconcile(nodes){
  nodes.forEach((value,index)=>{if(counters.children[index]!==value)counters.insertBefore(value,counters.children[index]||null);});
  while(counters.children.length>nodes.length)counters.lastElementChild.remove();
 }
 function status(text){
  buttons.clear();
  if(counters.children.length===1&&counters.firstElementChild.className==='analytics-hint'&&counters.firstElementChild.textContent===text)return;
  reconcile([hint(text)]);
 }
 function invalidate(){revision++;latest=null;close();}
 function show(data,counter){
  const events=(data.events||[]).filter(event=>counter.kind==='gtm'&&event.kind==='dataLayer'||event.kind===counter.kind&&(!event.id||event.id===counter.id));
  const signature=JSON.stringify([key(counter),!!data.startedLate,data.dropped||0,events.map(event=>[event.timestamp,event.kind,event.eventName,event.source])]);
  if(signature!==dialogSignature){
   const scrollTop=dialog.scrollTop,scrollLeft=dialog.scrollLeft,bodyTop=body.scrollTop,bodyLeft=body.scrollLeft,focused=document.activeElement;
   body.replaceChildren();
   if(data.startedLate)body.append(node('p',lateText));
   body.append(node('h2',`${names[counter.kind]||counter.kind} · ${counter.id}`));
   if(counter.kind==='gtm')body.append(node('p','dataLayer — общий слой страницы; событие не привязано к отдельному контейнеру GTM.'));
   if(!events.length)body.append(node('p','События пока не наблюдались.'));
   for(const event of events){const time=new Date(event.timestamp);body.append(node('p',`${Number.isNaN(time.getTime())?'—':time.toLocaleTimeString('ru-RU')} · ${names[event.kind]||event.kind} · ${event.eventName||'—'} · ${sources[event.source]||event.source||'—'}`));}
   if(data.dropped)body.append(node('p','Часть ранних событий вышла за ограничение журнала.'));
   dialogSignature=signature;
   if(focused?.isConnected&&document.activeElement!==focused)focused.focus({preventScroll:true});
   dialog.scrollTop=scrollTop;dialog.scrollLeft=scrollLeft;body.scrollTop=bodyTop;body.scrollLeft=bodyLeft;
  }
  if(!dialog.open)dialog.showModal();
 }
 function render(data){
  const nodes=[],activeKeys=new Set();
  for(const counter of data.counters||[]){
   const id=key(counter);if(activeKeys.has(id))continue;activeKeys.add(id);
   let button=buttons.get(id);
   if(!button){
    button=node('button',counter.id);button.type='button';button.className=counter.kind==='yandex'?'analytics-ym':'analytics-google';
    button.title=`Наблюдаемые события ${names[counter.kind]||counter.kind} ${counter.id}`;button.setAttribute('aria-label',button.title);
    button.addEventListener('click',()=>{if(!latest)return;selected={kind:counter.kind,id:counter.id};show(latest,selected);});buttons.set(id,button);
   }
   nodes.push(button);
  }
  for(const id of buttons.keys())if(!activeKeys.has(id))buttons.delete(id);
  if(!nodes.length){
   const text='Счётчики не обнаружены';
   nodes.push(counters.querySelector('.analytics-hint')?.textContent===text?counters.querySelector('.analytics-hint'):hint(text));
  }
  if(data.startedLate){
   const previous=counters.querySelector('.analytics-late');
   const value=previous||hint('Подключено сейчас',lateText);value.classList.add('analytics-late');nodes.push(value);
  }
  reconcile(nodes);
  if(selected){const current=(data.counters||[]).find(item=>key(item)===key(selected));if(current)show(data,current);else close();}
 }
 async function refresh(){
  if(busy){queued=true;return;}
  busy=true;let token=revision;
  try{
   const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
   if(token!==revision)return;
   if(!tab?.id||!/^https?:\/\//i.test(tab.url||'')){invalidate();context=null;status('Аналитика доступна на HTTP(S)-страницах');return;}
   if(context&&(context.id!==tab.id||context.url!==tab.url)){invalidate();status('Проверяем счётчики…');token=revision;}
   context={id:tab.id,url:tab.url};
   const data=await globalThis.ChromeSeoAnalytics.readSnapshot(tab.id);
   const [active]=await chrome.tabs.query({active:true,currentWindow:true});
   if(token!==revision||active?.id!==tab.id||active.url!==tab.url)return;
   if(!data){latest=null;close();status('Нет доступа к аналитике страницы. Повторите обновление.');return;}
   latest=data;render(data);
  }catch{if(token===revision){latest=null;close();status('Не удалось прочитать аналитику. Повторите обновление.');}}
  finally{busy=false;if(queued){queued=false;void refresh();}}
 }
 dialog.addEventListener('close',()=>{selected=null;dialogSignature=null;});
 document.getElementById('analytics-close').addEventListener('click',()=>dialog.close());
 chrome.tabs.onActivated?.addListener(()=>{invalidate();context=null;status('Проверяем счётчики…');void refresh();});
 chrome.tabs.onUpdated?.addListener((id,change)=>{if(id!==context?.id)return;if(change.url||change.status==='loading'){invalidate();status('Проверяем счётчики…');}void refresh();});
 document.getElementById('refresh').addEventListener('click',()=>void refresh());
 setInterval(()=>void refresh(),2000);
 status('Проверяем счётчики…');
 void refresh();
})();
