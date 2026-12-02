import {icon as I} from './icons.js';
import {instrumentUI} from './instruments.js';
import {bindServerVoice} from './server-voice.js';
import {bindVoice} from './voice.js';
import {renderComparison} from './finance-comparison.js';
import {financeText} from './finance-format.js';
import {createSubmission,displayCell,workspaceCsv} from './workspace-cells.js';
import {evidenceLines,paymentForm,paymentTranscript} from './payment-ui.js';
import {attachmentError,calendarDay,datasetImportedCard,datasetPreviewCard,documentImportCard,isDatasetFile} from './dataset-import.js';
const $=q=>document.querySelector(q);
const e=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=v=>new Intl.NumberFormat('ru-RU',{minimumFractionDigits:2,maximumFractionDigits:2}).format(v);
const date=v=>v?new Date(v+'T12:00:00').toLocaleDateString('ru-RU',{day:'numeric',month:'short',year:'numeric'}):'—';
const financeDate=v=>v?new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long',timeZone:'UTC'}).format(new Date(v+'T00:00:00Z')):'—';
const cleanName=s=>s.replace('Индивидуальный предприниматель ','ИП ');
const button=(action,label,icon='',cls='btn',value='')=>`<button type="button" class="${cls}" data-action="${action}" data-value="${e(value)}">${icon?I(icon,18):''}${e(label)}</button>`;
const iconBtn=(action,label,icon,value='')=>`<button type="button" class="iconBtn" aria-label="${e(label)}" title="${e(label)}" data-action="${action}" data-value="${e(value)}">${I(icon)}</button>`;
const badge=(icon,tone='rose')=>`<span class="badge ${tone}">${I(icon,20)}</span>`;
const titleNames={home:'Ассистент',chat:'Ассистент',views:'Представления',view:'Представления',integrations:'Интеграции',audit:'Журнал действий',sessions:'Чаты'};
let ws,session=null,page='home',activeView='',busy=false,client=localStorage.getItem('saldo-client')||'2000000020',filter='',draftInput='',failedSend=null;
let outgoing=null,workspaceRefresh=null;
let manualSelection=null,rowSubmission=null,manualPending=false;
let menuOpen=false,lastFocus=null,menuReturnFocus=null,menuFocusAfterRoute=false;
let voice=null;
let fieldVoices=[];
const analysisPrompts=['Сводка бизнеса','Дневной прогноз на неделю','Покажи регулярные платежи','Сравни сценарии','Покажи анализ расходов','Оцени безопасный лимит до конца месяца'];
const phoneLayout=matchMedia('(max-width:800px), (pointer:coarse) and (max-width:950px)');
const drafts=new Map();
const viewThreads=new Map();
const attachmentDrafts=new Map();
const datasetRequests=new Map();
const paymentRequests=new WeakMap();
let lastChat='',routeVersion=0;
const draftKey=()=>client+'/'+(page==='chat'?session?.id:'new');
const uuid=()=>globalThis.crypto?.randomUUID?.()||Date.now().toString(36)+Math.random().toString(36).slice(2);
async function api(path,body,signal){
  const res=await fetch('/api/'+path,{method:body===undefined?'GET':'POST',headers:{'X-Client-Id':client,...(body===undefined?{}:{'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body),signal});
  const result=await res.json();if(!res.ok)throw Error(result.error||'Не удалось загрузить данные.');return result;
}
const toolsUI=instrumentUI({api,e,button,badge,modal,closeModal,nav,send});
const reload=async()=>{workspaceRefresh=null;const workspace=await api('workspace');const instruments=await api('instruments/list',{});ws={...workspace,screens:instruments.views};};
function toast(text){const t=$('#toast');t.textContent=text;t.classList.add('show');clearTimeout(toast.timer);toast.timer=setTimeout(()=>t.classList.remove('show'),3500);}
function modal(title,body){if(!$('#modal').open)lastFocus=document.activeElement;$('#modal').innerHTML=`<div class="modalHead"><h2 id="modalHeading">${e(title)}</h2>${iconBtn('close','Закрыть','x')}</div>${body}`;if(!$('#modal').open)$('#modal').showModal();}
function closeModal(){if($('#modal').open)$('#modal').close();}
$('#modal').addEventListener('close',()=>lastFocus?.isConnected&&lastFocus.focus());
function switchMenu(open,{focus=true}={}){
  const changed=menuOpen!==open;
  menuOpen=open;
  document.body.classList.toggle('nav-open',open);
  const toggle=$('#topContext [data-action="menu"]');
  if(toggle){
    const label=open?'Закрыть меню':'Открыть меню';
    toggle.setAttribute('aria-expanded',String(open));
    toggle.setAttribute('aria-label',label);
    toggle.title=label;
  }
  if(!changed)return;
  if(open){
    menuReturnFocus=document.activeElement;
    requestAnimationFrame(()=>document.querySelector('#sidebar [data-action="closeMenu"]')?.focus({preventScroll:true}));
  }else{
    const active=document.activeElement;
    const fromMenu=document.querySelector('#sidebar')?.contains(active)||active===document.querySelector('#shade');
    const target=menuReturnFocus?.isConnected?menuReturnFocus:toggle;
    menuReturnFocus=null;
    if(focus&&fromMenu)target?.focus({preventScroll:true});
  }
}
function nav(next,value=''){
  const fromMenu=menuOpen;
  closeModal();switchMenu(false,{focus:!fromMenu});filter='';manualSelection=null;
  if(fromMenu)menuFocusAfterRoute=true;
  const route=next==='home'?'':next+(value?'/'+encodeURIComponent(value):'');
  if(location.hash.slice(1)===route)loadRoute();else location.hash=route;
}
async function loadRoute(){
  if(!ws)return;
  let [route,value]=(location.hash.slice(1)||'home').split('/');
  if(route==='instruments'||route==='instrument'){
    route=route==='instrument'?'view':'views';
    history.replaceState(history.state,'','#'+route+(value?'/'+value:''));
  }
  const version=++routeVersion;
  const next=Object.hasOwn(titleNames,route)?route:'home';
  try{
    const nextSession=next==='chat'?await api('sessions/'+encodeURIComponent(value)):null;
    const applyTools=['views','view','integrations'].includes(next)?await toolsUI.load(next,value):null;
    if(next==='view'&&workspaceRefresh)await workspaceRefresh;
    if(version!==routeVersion)return;
    if(applyTools){applyTools();ws.screens=toolsUI.savedViews();}
    page=next;session=nextSession;
    if(session)lastChat=session.id;
    if(page==='home')lastChat='';
    activeView=page==='view'?decodeURIComponent(value||''):'';
    if(page==='view'&&!allViews().some(v=>v.id===activeView)){nav('views');return;}
    draftInput=drafts.get(draftKey())||'';filter='';render();$('#content').scrollTop=0;window.scrollTo(0,0);
    if(menuFocusAfterRoute){
      menuFocusAfterRoute=false;
      requestAnimationFrame(()=>document.querySelector('#topContext [data-action="menu"]')?.focus({preventScroll:true}));
    }
    if(page==='chat')scrollChat();
  }catch(err){if(version===routeVersion){toast(err.message);nav('home');}}
}
window.addEventListener('hashchange',loadRoute);
function prompts(){
  const p=ws.parties[0]?.name||'контрагенту';
  return [
    {icon:'repeat',tone:'rose',title:'Повторить платёж',desc:'По реквизитам из истории',text:'Повтори последний платёж '+p},
    {icon:'trend',tone:'mint',title:'Проверить прогноз',desc:'Хватит ли денег на месяц',text:'Хватит ли денег до конца декабря?'},
    {icon:'layers',tone:'peach',title:'Создать представление',desc:'Расписание салона по мастерам',text:'Создай представление YCLIENTS на сегодня по мастерам с переносом записи. Назови «Смена салона»'}
  ];
}
function totals(){
  const known=ws.accounts.filter(a=>a.balance!==null);
  return {sum:known.reduce((n,a)=>n+Math.round(a.balance*100),0)/100,known:known.length,count:ws.accounts.length,executed:ws.documents.filter(d=>d.status==='Исполнен')};
}
function allViews(){
  return [{id:'accounts',title:'Счета и остатки',icon:'wallet',tone:'rose',sub:'Доступные средства по счетам'},
    {id:'documents',title:'Операции',icon:'activity',tone:'mint',sub:'История платёжных документов'},
    {id:'parties',title:'Контрагенты',icon:'users',tone:'peach',sub:'Справочник получателей'},
    ...ws.views.map(v=>({...v,icon:ws.templates.find(t=>t.key===v.template)?.icon??(['custom','dataset'].includes(v.source)?'grid':v.source==='linked'?'layers':'plug'),tone:'blue',sub:v.columns.join(' · ')})),
    ...(ws.screens??[]).map(v=>({id:v.id,title:v.title,generated:true,icon:'layers',tone:'mint',sub:v.providerName+(v.mode==='demo'?' · демо':' · API')}))];
}
function sidebar(){
 const links=[['home','sparkle','Ассистент'],['views','grid','Представления'],['integrations','plug','Интеграции']];
 const active=page==='chat'?'home':page==='view'?'views':page;
 const short=cleanName(ws.client.name),initials=short.startsWith('ИП')?short.split(' ').slice(1,3).map(s=>s[0]).join(''):short.slice(0,2);
 $('#sidebar').innerHTML=`<div class="brandRow"><button class="brand" data-action="home"><img src="/icon.svg" alt=""><b>saldo<span>.</span></b></button>${iconBtn('closeMenu','Закрыть меню','x')}</div>
 <button class="newChat" data-action="new">${I('plus',18)} Новый чат</button>
 <div class="navLabel">Рабочее пространство</div><nav>${links.map(([p,i,t])=>button(p,t,i,'navItem '+(active===p?'on':''))).join('')}</nav>
 <div class="historyLabel"><span class="navLabel">История чатов</span>${ws.sessions.length?iconBtn('history','Все чаты','list'):''}</div>
 <div class="historyList">${ws.sessions.length?ws.sessions.slice(0,15).map(s=>button('chat',s.title,'chat','historyItem '+(session?.id===s.id?'on':''),s.id)).join(''):'<p>Здесь появятся ваши диалоги</p>'}</div>
 <div class="sideBottom">${button('audit','Журнал действий','clock','navItem '+(active==='audit'?'on':''))}
 <button class="accountButton" data-action="company"><span class="avatar">${e(initials)}</span><span><b>${e(short.startsWith('ИП ')?short.split(' ').slice(0,3).join(' '):short)}</b><small>Демо-компания</small></span>${I('down',15)}</button></div>`;
}
function top(){
 $('#topContext').innerHTML=`<div class="crumb"><button type="button" class="iconBtn" data-action="menu" aria-label="Открыть меню" aria-controls="sidebar" aria-expanded="${menuOpen}" title="Открыть меню">${I('menu')}</button><span class="crumbBase">${I('layers',17)} Рабочее пространство</span><i>/</i><span class="mobileBrand"><img src="/icon.svg" alt=""><strong>saldo<span>.</span></strong></span><b>${titleNames[page]}</b></div><button class="demo" data-action="demo"><i></i>Демо-среда</button>`;
}
function composer(home=false){
  const failed=!busy&&failedSend?.sessionId===(page==='chat'?session?.id:null);
  const attachment=attachmentDrafts.get(draftKey());
  const files=attachment?.files??[],file=files[0]?.file,dataset=attachment?.dataset??isDatasetFile(file);
  const names=files.map(item=>item.file.name).join(', ');
  return `<form class="composer ${home?'homeComposer':''}" id="composer">
    <label class="sr" for="ask">Сообщение ассистенту</label><textarea rows="2" maxlength="2000" id="ask" placeholder="Спросите о финансах или поручите задачу…" ${busy?'readonly':''}>${e(draftInput)}</textarea>
    ${file?`<div class="attachmentChip" title="${e(names)}">${I('doc',17)}<span>${e(names)}</span>${iconBtn('removeAttachment',files.length>1?'Убрать документы':'Убрать файл','x')}</div>
      <p class="formNote">${dataset?'Инструкция будет отправлена после загрузки таблицы.':'Можно добавить инструкцию: она будет отправлена один раз после последовательной загрузки всех документов.'}</p>
      <p class="formIssue" id="attachmentStatus" role="${attachment.error?'alert':'status'}" aria-live="polite">${e(attachment.error||'')}</p>`:''}
    <div class="composeFoot"><button type="button" class="scope" data-action="context">${I('bank',16)} Бизнес-банк ${I('down',13)}</button>
      <div class="sendGroup"><span id="composeHint">Enter для отправки</span>
        <label class="sr" for="attachmentFile">До 3 документов PDF, DOCX, TXT, MD или одна таблица CSV, XLSX</label>
        <input id="attachmentFile" type="file" class="sr" tabindex="-1" accept=".pdf,.docx,.txt,.md,.csv,.xlsx" multiple>
        <button id="attachButton" class="iconBtn" type="button" data-action="attach" aria-label="Прикрепить документы или таблицу" title="До 3 документов PDF, DOCX, TXT, MD или одна таблица CSV/XLSX; каждый файл до 5 МБ" ${busy?'disabled':''}>${I('attach',19)}</button>
        <button id="voiceButton" class="iconBtn" type="button" aria-label="Голосовой ввод" aria-pressed="false" ${busy?'disabled':''}>${I('mic',19)}</button>
        <button class="send" type="submit" aria-label="${file?dataset?'Загрузить таблицу':files.length>1?'Загрузить документы':'Загрузить документ':'Отправить сообщение'}" ${busy?'disabled':''}>${I('send',20)}</button></div>
    </div>${failed?`<p class="formNote" role="status">${e(failedSend.error)} ${button('retryChat','Повторить отправку','','textBtn')}</p>`:''}
    <p class="voiceStatus" id="voiceStatus" role="status" hidden></p><button class="textBtn" id="voice-setup" type="button" hidden>Подготовить локальный русский пакет</button>
  </form>`;
}
function home(){
 const {sum,known,count,executed}=totals();
 const name=ws.client.name.startsWith('Индивидуальный')?ws.client.name.split(' ')[3]:null;
 const preview=[{id:'accounts',label:'Доступный остаток',value:known?money(sum):'—',unit:'BYN',icon:'wallet',tone:'rose',note:known+' из '+count+' счетов'},
 {id:'documents',label:'Операции',value:String(ws.documents.length),unit:'',icon:'activity',tone:'mint',note:'Исполнено · '+executed.length},{id:'parties',label:'Контрагенты',value:String(ws.parties.length),unit:'',icon:'users',tone:'peach',note:'В справочнике'}];
 return `<div class="homeWrap"><section class="hero"><div class="heroText"><div class="agentLabel">Бизнес-банк</div><h1><span class="heroIntro">Финансовый ассистент</span><span class="heroWord">Saldo<span class="heroEcho" aria-hidden="true">Saldo</span></span></h1><p>Добрый день${name?', '+e(name):''}! Что сделаем для вашего бизнеса?</p></div></section>
 <div class="composerSlot">${composer(true)}</div>
  <section class="homeSection"><div class="sectionHead"><h2>С чего начнём?</h2>${button('views','Представления','grid','textBtn')}</div><div class="cards">${prompts().map((p,i)=>`<button class="promptCard" data-action="prompt" data-value="${i}">${badge(p.icon,p.tone)}<strong>${p.title}</strong><small>${p.desc}</small></button>`).join('')}</div><div class="analysisPrompts" aria-label="Финансовая аналитика">${analysisPrompts.map(text=>button('analyze',text,'','btn',text)).join('')}</div></section>
 <section class="homeSection overview"><div class="sectionHead"><h2>Обзор бизнеса</h2>${button('views','Все представления','grid','textBtn')}</div><div class="metrics">${preview.map(p=>`<button data-action="view" data-value="${p.id}" class="metric"><span class="metricName">${I(p.icon,16)}${p.label}</span><strong>${e(p.value)} <small>${p.unit}</small></strong><span class="metricNote">${e(p.note)}</span></button>`).join('')}</div></section></div>`;
}
function detailRow(label,value){return `<div><dt>${e(label)}</dt><dd>${e(value)}</dd></div>`;}
function financeRow(label,value){return `<div><dt>${e(label)}</dt><dd>${financeText(value,e)}</dd></div>`;}
const riskLabels={high:'Высокий',medium:'Средний',low:'Низкий',insufficient_data:'Недостаточно данных'};
const minorMoney=value=>value==null?'Нет оценки':money(value/100)+' BYN';
function riskComparisonForm(row,endDate){
  return `<details class="riskCompare"><summary>Проверить свою сумму, дату и резерв</summary>
    <form class="riskCompareForm" data-revision="${e(row.id)}">
      <p>Дата — в пределах 30 дней от даты сценария. Резерв — минимум, который должен остаться на счёте.</p>
      <fieldset class="riskFields">
        <label>Сумма, BYN<input name="amount" inputmode="decimal" maxlength="20" value="${e(row.amount.toFixed(2).replace('.',','))}" required></label>
        <label>Дата<input name="date" type="date" value="${e(row.date)}" min="${e(row.date)}" ${endDate?`max="${e(endDate)}"`:''} required></label>
        <label>Резерв, BYN<input name="reserve" inputmode="decimal" maxlength="20" value="0" required></label>
        <button class="btn" type="submit">Сравнить с черновиком</button>
      </fieldset>
      <div class="riskCompareOutput" role="status"></div>
    </form>
  </details>`;
}
function riskComparisonResult({draft,alternative,reserve}){
  const column=(title,scenario)=>`<section><h4>${title}</h4><dl>
    ${detailRow('Сумма и дата',minorMoney(scenario.amount)+' · '+date(scenario.date))}
    ${detailRow('Риск',riskLabels[scenario.level]||riskLabels.insufficient_data)}
    ${detailRow('Минимальный остаток',minorMoney(scenario.minimum))}
    ${scenario.minimum==null?'':detailRow('Относительно резерва',
      scenario.minimum<reserve?'Ниже на '+minorMoney(reserve-scenario.minimum):
        scenario.minimum>reserve?'Выше на '+minorMoney(scenario.minimum-reserve):'На уровне резерва')}
    ${scenario.firstGap?detailRow('Первый разрыв',date(scenario.firstGap)+' · '+minorMoney(scenario.deficit)):''}
  </dl></section>`;
  return `<p>Резерв для обоих вариантов: ${e(minorMoney(reserve))}.</p>
    <div class="riskCases">${column('Текущий черновик',draft)}${column('Ваш вариант',alternative)}</div>`;
}
function riskSummary(risk,row,pending){
  return `<section class="paymentRisk" data-level="${e(risk?.level)}" aria-label="Оценка риска платежа">
  ${risk?`<h3>Риск платежа: ${e(riskLabels[risk.level]||riskLabels.insufficient_data)}</h3>
  <dl>${detailRow('Доступно сейчас',minorMoney(risk.available))}${detailRow('Минимум после платежа',minorMoney(risk.minimum))}
  ${risk.firstGap?detailRow('Первый разрыв',date(risk.firstGap)+' · '+minorMoney(risk.deficit)):''}
  ${detailRow('Безопасный лимит',minorMoney(risk.limit))}</dl>
  ${risk.alternatives.length?`<details><summary>Сравнить сумму и дату</summary><dl>${risk.alternatives.map(a=>
    detailRow(date(a.date)+' · '+minorMoney(a.amount),riskLabels[a.level]+(a.minimum==null?'':' · минимум '+minorMoney(a.minimum)))).join('')}</dl></details>`:''}`:''}
  ${pending?riskComparisonForm(row,risk?.endDate):''}
  <p>Оценка на 30 дней. Будущие поступления и обязательства не подтверждены. Варианты не меняют черновик.</p>
  </section>`;
}
function latestDatasetPreview(){
  const messages=session?.messages??[];
  const previewIndex=messages.findLastIndex(m=>m.role==='assistant'&&m.card?.kind==='datasetPreview');
  if(previewIndex<0)return null;
  const terminalIndex=messages.findLastIndex(m=>m.role==='assistant'&&['datasetImported','datasetCancelled'].includes(m.card?.kind));
  return terminalIndex>previewIndex?null:messages[previewIndex].card;
}
function card(c){
 if(!c)return '';
 if(c.kind==='datasetPreview')return datasetPreviewCard(c,{escape:e,button,badge,table,active:latestDatasetPreview()===c,busy});
 if(c.kind==='datasetImported')return ws.deletedViewIds?.includes(c.id)?'<small class="muted">Представление недоступно</small>':datasetImportedCard(c,{escape:e,button,badge});
 if(c.kind==='documentImport')return documentImportCard(c,{escape:e,badge});
 if(c.kind==='installedInstrument'&&!ws.screens?.some(v=>v.id===c.id))return '<small class="muted">Представление недоступно</small>';
 if(c.kind==='installedInstrument')return `<div class="result"><div class="resultTitle">${badge('layers','mint')}<b>${e(c.title)}</b></div><p>${e(c.planner)} · ${c.mode==='demo'?'Демо API':'Подключённый API'} · версия ${e(c.revision)}</p>${button('view','Открыть представление','grid','primary',c.id)}<details><summary>Как создано представление</summary>${c.steps.map(s=>'<p>'+e(s)+'</p>').join('')}</details></div>`;
 if(c.kind==='awaitViewBrief')return '';
 if(c.kind==='chooseInstrument')return '<div class="choices">'+c.choices.map(x=>button('analyze',x.label,'plug','choice',x.label)).join('')+'</div>';
 if(c.kind==='instrumentAnswer')return `<div class="instrumentAnswer" data-answer="${e(c.id)}" data-explain="${c.explain===true}">Загружаем результат API…</div>`;
 if(c.kind==='instrumentList')return button('integrations','Открыть подключения','plug','btn');
 if(c.kind==='instrumentSetup')return `<div class="result"><button class="primary" data-action="toolSetup" data-agent="${c.agent===true}" data-value="${e(c.provider)}" data-brief="${e(c.brief)}">Настроить представление</button></div>`;
 if(c.kind==='openView')return ws.deletedViewIds?.includes(c.id)?'':button('view','Открыть представление','grid','btn',c.id);
  const pending=session?.pending?.id===c.id&&session.messages.findLast(message=>message.card?.id===c.id)?.card===c;
  if(c.kind==='paymentForm'){
    return `<section class="result paymentResult"><div class="resultTitle">${badge('doc')}<b>Реквизиты перевода</b></div>
      ${c.attachment?`<p class="formNote">Из документа «${e(c.attachment.name)}»</p>`:''}
      ${pending?renderPaymentForm(c.id,c.fields)+button('cancel','Отменить','','textBtn',c.id):'<small class="muted">Форма закрыта</small>'}
    </section>`;
  }
 if(c.kind==='businessReport'||c.kind==='businessQuery'){
   const report=c.kind==='businessReport';
   const current=!report&&!session.pending&&session.messages.findLast(m=>m.role==='assistant')?.card===c;
   return `<div class="result businessResult"><div class="resultTitle">${badge(report?'layers':'grid','mint')}<b>${e(report?'Банк и реестры':c.title)}</b></div>
     <dl>${c.metrics.map(([label,value])=>detailRow(label,value)).join('')}</dl>
     ${report?(c.sources.length?'<div class="sourceLinks">'+c.sources.map(x=>button('view',x.title+(x.origin==='demo'?' · демо':'')+(x.stamp?' · '+new Date(x.stamp).toLocaleDateString('ru-RU'):''),'link','btn',x.id)).join('')+'</div>':'')+(c.missing.length?button('integrations','Не подключены: '+c.missing.join(', '),'plug','textBtn'):''):
     table(c.columns,c.rows.map(row=>row.map(value=>e(displayCell(value)))))+'<div class="actions">'+(ws.views.some(v=>v.id===c.viewId)?button('view','Открыть источник','grid','btn',c.viewId):'')+(current&&ws.views.some(v=>v.id===c.viewId)?button('saveQuery','Сохранить выборку','plus','btn'):'')+'</div>'}</div>`;
 }
 if(c.kind==='financialRegistry'){
   const fields=Object.entries(c.mapping).map(([field,column])=>detailRow(({amount:'Сумма',currency:'Валюта',dueDate:'Дата оплаты',paymentStatus:'Статус оплаты',direction:'Направление',accountId:'Счёт',externalId:'Внешний ID',counterparty:'Контрагент',bankDocument:'Документ банка'})[field]??field,column)).join('');
   const exclusions=new Map();
   for(const row of c.excluded)exclusions.set(row.reason,(exclusions.get(row.reason)??0)+1);
   return '<div class="result"><b>'+e(c.title)+'</b><dl>'+fields+detailRow('Будут учтены',c.eligible)+detailRow('Без счёта',c.unallocated)+'</dl>'+
     (c.entries.length?table(['Дата оплаты','Сумма','Распределение'],c.entries.map(row=>[e(financeDate(row.date)),e(money(row.amount/100)+' '+row.currency),row.allocated?'Указан счёт':'Без счёта'])):'')+
     (exclusions.size?'<p>'+e([...exclusions].map(([reason,n])=>(({'missing-date':'Нет даты','missing-currency':'Нет валюты','invalid-date':'Некорректная дата','unconfirmed-status':'Неопределённый статус'})[reason]??'Некорректные данные')+': '+n).join(' · '))+'</p>':'')+decision(c,pending)+'</div>';
 }
 if(c.kind==='entry')return `<div class="result"><b>${e(c.title)}</b><dl>${c.columns.map((k,i)=>detailRow(k,displayCell(c.cells[i]))).join('')}</dl>${decision(c,pending)}</div>`;
 if(c.kind==='viewChange')return `<div class="result"><b>${e(c.title)}${c.nextTitle?' → '+e(c.nextTitle):''}</b>
 <dl>${detailRow('Записей',c.matchCount??c.rowCount)}${detailRow('Зависимых представлений',c.dependents.length)}${c.query?detailRow('Условия',c.query.filters.map(f=>f.column+' '+(f.op??'=')+' '+f.values.join(' / ')).join('; ')||'Все строки'):''}</dl>
 ${decision(c,pending)}</div>`;
 if(['view','source','linked','extend'].includes(c.kind))return `<div class="result"><div class="resultTitle">${badge('grid')}<b>${e(c.title)}</b></div><div class="chips">${c.columns.map(x=>'<span>'+e(x)+'</span>').join('')}</div>${c.layout&&c.layout.type!=='table'?'<small>'+e((c.layout.type==='board'?'Доска':'Календарь')+' · '+c.layout.column)+'</small>':''}${decision(c,pending)}</div>`;
  if(c.kind==='forecast')return `<div class="result financeResult"><div class="resultTitle">${badge('trend','mint')}<b>Прогноз на декабрь</b></div><dl>${financeRow('Доступно сейчас',money(c.total)+' BYN')}${financeRow('Расходы по сценарию',money(c.spend)+' BYN')}${financeRow('Расчётный остаток',money(c.left)+' BYN')}</dl><small>Допущение · расходы как в ноябре, без новых поступлений.</small></div>`;
  if(c.kind==='analysis'&&c.comparison)return renderComparison(c,{escape:e,money,formatDate:financeDate,button,
    active:Boolean(session?.financialScenario?.result&&session.messages.findLast(m=>m.card?.comparison)?.card===c)});
  if(c.kind==='analysis')return `<div class="result financeResult"><div class="resultTitle">${badge('trend','mint')}<b>${e(c.title)}</b></div><dl>${c.rows.map(([label,value])=>financeRow(label,value)).join('')}</dl>${c.daily?.length?`<details><summary>Остатки по дням</summary><dl>${c.daily.map(point=>financeRow(date(point.date),money(point.balance)+' '+(c.currency??'BYN'))).join('')}</dl></details>`:''}<p class="analysisNote">${financeText(c.explanation,e)}</p></div>`;
 if(c.kind==='balance')return `<div class="result financeResult"><dl>${c.balances.map(a=>financeRow('Счёт •• '+a.accountNumber.slice(-4),money(a.balance)+' BYN')).join('')}</dl></div>`;
  const r=c.row;
  const risk=c.risk?.revision===c.id?c.risk:null;
   const edit=c.kind==='payment'&&pending?`<details class="paymentEdit"><summary>Изменить реквизиты</summary>${renderPaymentForm(c.id,{
     source:r.from,recipientName:r.name,recipientUnp:r.unp,recipientAccount:r.to,recipientBic:r.bic,amount:r.amount,purpose:r.purpose,
   })}</details>`:'';
   return `<div class="result"><div class="resultTitle">${badge(c.kind==='receipt'?'check':'doc',c.kind==='receipt'?'mint':'rose')}<div><small>${c.kind==='payment'?'Черновик платежа':e(r.status)}</small><b>${e(r.name)}</b></div></div><div class="bigNum">${money(r.amount)} <small>BYN</small></div><dl>${detailRow('Документ','№ '+r.id+' · '+date(r.date))}${detailRow('Назначение',r.purpose)}${detailRow('Счёт получателя',r.to)}${detailRow('БИК / УНП',r.bic+' / '+r.unp)}${detailRow('Счёт списания',r.from)}</dl>${c.kind==='payment'&&(risk||pending)?riskSummary(risk,r,pending):''}${edit}${c.kind==='payment'?decision(c,pending):c.kind==='found'&&(c.canRepeat??['Исполнен','Принят банком'].includes(r.status))?button('repeatFound','Повторить платёж','repeat','btn',r.id):''}</div>`;
}
function renderPaymentForm(revision,fields){
  return paymentForm({revision,fields,accounts:ws.accounts,parties:ws.parties});
}
function decision(c,pending){
 if(!pending)return '<small class="muted">Запрос закрыт</small>';
 const label=({removeRow:'Удалить запись',updateRow:'Сохранить правку'})[c.operation]??
   ({payment:'Подтвердить · получить код',view:'Создать представление',linked:'Сохранить выборку',entry:'Добавить запись',extend:'Добавить поле',source:'Подключить источник',financialRegistry:'Подключить к прогнозу',viewChange:'Подтвердить изменение'})[c.kind]??'Подтвердить';
 return `<div class="actions">${button('approve',label,'check','primary',c.id)}${button('cancel','Отменить','','btn',c.id)}</div>`;
}
function evidence(message){
  if(!message.reason)return '';
  const steps=evidenceLines(message.trace);
  return `<details class="answerEvidence"><summary>${I('layers',15)} Основание ответа</summary><p>${e(message.reason)}</p>
    ${steps.length?`<p><b>Что проверил Saldo</b></p><ul>${steps.map(step=>`<li>${e(step)}</li>`).join('')}</ul>`:''}</details>`;
}
function messageAttachment(attachment){
  const value=Number(attachment.size);
  const size=Number.isFinite(value)&&value>=0?(value<1024?value+' Б':value<1024*1024?Math.ceil(value/1024)+' КБ':(value/(1024*1024)).toFixed(1)+' МБ'):'';
  return `<div class="messageFile">${I('doc',18)}<span>${e(attachment.name)}${size?' · '+e(size):''}</span></div>`;
}
function chat(){
  const list=(session?.messages??[]).map(m=>`<article class="msg ${m.role}">${m.role==='assistant'?'<div class="agentMini"><img src="/icon.svg" alt="">Saldo</div>':''}
    ${m.attachment?messageAttachment(m.attachment):`<p>${e(m.content)}</p>`}
    ${card(m.card)}${evidence(m)}</article>`).join('');
 const transient=outgoing?`<article class="msg user"><p>${e(outgoing)}</p></article><div class="thinking" role="status">Обрабатываю запрос…</div>`:'';
 return `<div class="chatWrap"><div class="sectionHead"><h2>${e(session?.title??'Новый чат')}</h2>${iconBtn('new','Новый чат','plus')}</div><div class="messages" role="log">${list}${transient}</div><div class="chatCompose composerSlot">${composer()}</div></div>`;
}
function pageTitle(name,desc,action=''){return `<div class="pageTitle"><div><h1>${e(name)}</h1><p>${e(desc)}</p></div>${action}</div>`;}
const manageableView=view=>['linked','custom','dataset'].includes(view.source);
function viewList(){
 const entries=allViews(),built=entries.slice(0,3),custom=entries.slice(3).filter(v=>!v.hiddenFromViews);
 const tiles=(vs,saved=false)=>`<div class="viewCards">${vs.map(v=>{
   const open=`<button class="viewCardOpen" data-action="${e(v.action??'view')}" data-value="${e(v.id)}">${badge(v.icon,v.tone)}<span class="viewCardCopy"><strong>${e(v.title)}</strong><small>${e(v.sourceTitle?'Выборка · '+v.sourceTitle:v.sub)}</small></span></button>`;
   if(!saved)return '<div class="viewCard">'+open+'</div>';
   const local=manageableView(v);
   const action=v.generated?'toolDeleteView':local?'removeView':'hideSourceView';
   const label=(v.generated||local?'Удалить':'Убрать из списка')+' «'+v.title+'»';
   return '<div class="viewCard">'+open+iconBtn(action,label,'trash',v.id)+'</div>';
 }).join('')}</div>`;
 const starters=ws.templates.map(t=>({action:'analyze',id:'Создай представление «'+t.title+'»',title:t.title,sub:t.description,icon:t.icon,tone:'peach'}));
 return pageTitle('Представления','Ваши реестры, графики и сохранённые выборки.',button('createView','Своя таблица','plus','btn'))+
   (custom.length?'<div class="sectionHead"><h2>Мои представления</h2></div>'+tiles(custom,true):'')+
   `<div class="briefBanner"><div class="briefLead">${badge('layers','rose')}<div><h2>Платёжная неделя</h2><p>Остатки банка, ближайшие счета и показатели продаж.</p></div></div>${button('analyze','Получить сводку','sparkle','primary','Сводка бизнеса')}</div>`+
   '<div class="sectionHead spaced"><h2>Создать с ассистентом</h2></div>'+tiles(starters)+
   '<div class="sectionHead spaced"><h2>Банк</h2></div>'+tiles(built)+
   '<div class="sectionHead spaced"><h2>Данные компании</h2></div>'+button('integrations','Подключения сервисов','plug','btn');
}
function table(headers,rows,empty='Записей пока нет'){
 const heading=headers.map(h=>'<th scope="col">'+e(h)+'</th>').join('');
 const body=rows.map(row=>'<tr>'+row.map((cell,i)=>
   '<td><span class="fieldLabel" aria-hidden="true">'+e(headers[i])+'</span><span class="fieldValue">'+cell+'</span></td>'
 ).join('')+'</tr>').join('');
 return `<div class="tableScroll"><table><thead><tr>${heading}</tr></thead><tbody>${body}</tbody></table>${rows.length?'':'<p class="emptyTable">'+e(empty)+'</p>'}</div>`;
}
function detailView(){
 const v=allViews().find(x=>x.id===activeView);
 const management=manageableView(v)?button('renameView','Переименовать','edit','btn',v.id)+button('removeView','Удалить','trash','btn',v.id):'';
 return button('views','Все представления','grid','textBtn backLink')+pageTitle(v.title,v.sub,v.rows&&!v.readOnly?button('addRow','Добавить запись','plus','primary'):'')+
   (v.rows?`<div class="viewTools">${button('analyze','Спросить о данных','sparkle','btn','Покажи таблицу «'+v.title+'»')}${button('chooseFilter','Выборка','options','btn',v.id)}${v.source==='linked'?button('editFilters','Изменить фильтры','edit','btn',v.id):''}${v.source==='custom'?button('extendView','Добавить поле','plus','btn',v.id):''}${management}${button('exportView','Скачать CSV','doc','btn',v.id)}${manualSelection?.id===v.id?button('saveManual','Сохранить выборку','plus','btn',v.id)+button('clearManual','Сбросить выборку','','btn'):''}${v.updatedAt?'<small>'+e((({demo:'Демо',file:'Файл',api:'API'})[v.origin]||'Реестр')+' · '+new Date(v.updatedAt).toLocaleString('ru-RU'))+'</small>':''}</div>`:'')+
   `<label class="searchBox">${I('search',17)}<input type="search" id="filter" value="${e(filter)}" aria-label="Поиск по таблице" placeholder="Поиск по таблице"></label><div id="records">${viewRecords(v)}</div>`;
}
function groupedRecords(v){
 const index=v.columns.indexOf(v.layout.column), groups=new Map();
 const agenda=v.layout.type==='agenda';
 for(const r of v.rows){
   if(!r.cells.some(x=>String(x??'').toLowerCase().includes(filter.trim().toLowerCase())))continue;
   const original=displayCell(r.cells[index]);
   const key=(agenda&&calendarDay(original))||original;
   if(!groups.has(key))groups.set(key,[]);
   groups.get(key).push(r);
 }
 if(!groups.size)return '<p class="emptyTable">'+(filter?'По вашему запросу ничего не найдено':'Записей пока нет')+'</p>';
 return `<div class="recordGroups ${agenda?'agenda':'board'}">${[...groups.keys()].sort((a,b)=>a.localeCompare(b,'ru')).map(k=>
   `<section class="recordGroup"><header><h2>${e(agenda&&/^\d{4}-\d{2}-\d{2}$/.test(k)?date(k):k)}</h2><span>${groups.get(k).length}</span></header>
   ${groups.get(k).map(r=>`<article><b>${e(displayCell(r.cells[0]))}</b><dl>${v.columns.map((c,i)=>i===0||i===index?'':detailRow(c,displayCell(r.cells[i]))).join('')}</dl>
   ${v.readOnly?'':iconBtn('editRow','Изменить строку','edit',r.id)+iconBtn('deleteRow','Удалить строку','trash',r.id)}</article>`).join('')}</section>`).join('')}</div>`;
}
function viewRecords(v){
 if(manualSelection?.id===v.id)v={...v,rows:manualSelection.rows};
 if(v.layout?.type==='board'||v.layout?.type==='agenda')return groupedRecords(v);
 let headers,rows;
 if(v.id==='accounts'){headers=['Счёт','Доступный остаток'];rows=ws.accounts.map(a=>[e(a.account),a.balance===null?'Нет данных':money(a.balance)+' BYN']);}
 else if(v.id==='documents'){headers=['Получатель','Сумма','Дата','Статус','Назначение'];rows=ws.documents.map(d=>[e(d.name),money(d.amount)+' BYN',e(date(d.date)),'<span class="status">'+e(d.status)+'</span>',e(d.purpose)]);}
 else if(v.id==='parties'){headers=['Контрагент','УНП','Счёт','БИК'];rows=ws.parties.map(p=>[p.name,p.unp,p.account,p.bic].map(e));}
 else{
   const editable=!v.readOnly;
   headers=editable?[...v.columns,'Действия']:v.columns;
   const records=v.template==='calendar'&&!v.query?.sort&&!manualSelection?.query.sort?[...v.rows].sort((a,b)=>String(a.cells[1]??'').localeCompare(String(b.cells[1]??''))):v.rows;
   const needle=filter.trim().toLowerCase();
   rows=records.filter(r=>r.cells.some(cell=>String(cell??'').toLowerCase().includes(needle)))
     .map(r=>[...r.cells.map(value=>e(displayCell(value))),...(editable?[iconBtn('editRow','Изменить строку','edit',r.id)+iconBtn('deleteRow','Удалить строку','trash',r.id)]:[])]);
   return table(headers,rows,needle?'По вашему запросу ничего не найдено':'Записей пока нет');
 }
 const matches=rows.filter(row=>row.some(cell=>cell.replace(/<[^>]+>/g,'').toLowerCase().includes(e(filter.trim().toLowerCase()))));
 return table(headers,matches,filter?'По вашему запросу ничего не найдено':'Записей пока нет');
}
function sessionsPage(){
 const list=ws.sessions.map(s=>button('chat',s.title,'chat','choice',s.id)).join('');
 return pageTitle('Чаты','Сохранённые диалоги этой компании.',button('new','Новый чат','plus','primary'))+
   (list?'<div class="choices sessionsList">'+list+'</div>':'<p class="emptyTable">Здесь появится ваш первый диалог.</p>');
}
function phoneTabs(){
 const tabs=[['assistantTab','Ассистент','sparkle'],['sessions','Чаты','chat'],['views','Представления','grid'],['more','Ещё','options']];
 const active=page==='chat'||page==='home'?'assistantTab':page==='view'?'views':['audit','integrations'].includes(page)?'more':page;
 $('#phoneTabs').innerHTML=tabs.map(([action,label,icon])=>`<button data-action="${action}" ${active===action?'aria-current="page"':''}>${I(icon,20)}<span>${label}</span></button>`).join('');
}
function placeComposer(){
 const form=$('#composer');
 if(!form)return;
 const target=phoneLayout.matches?$('#mobileDock'):$('.composerSlot');
 if(target&&form.parentElement!==target)target.append(form);
 resizeComposer();
}
function resizeComposer(){
 const input=$('#ask');
 if(!input)return;
 input.style.height='';
 if(phoneLayout.matches){
   input.style.height='1px';
   input.style.height=Math.min(input.scrollHeight,96)+'px';
 }
}
function syncViewport(){
 const viewport=window.visualViewport;
 if(!phoneLayout.matches||!viewport||viewport.scale!==1){
   document.documentElement.style.removeProperty('--phone-height');
   document.documentElement.style.removeProperty('--phone-top');
   document.body.classList.remove('keyboard-open');
   return;
 }
 document.documentElement.style.setProperty('--phone-height',viewport.height+'px');
 document.documentElement.style.setProperty('--phone-top',viewport.offsetTop+'px');
 const editing=document.activeElement?.matches('input,textarea');
 document.body.classList.toggle('keyboard-open',!!editing && window.innerHeight-viewport.height>90);
}
phoneLayout.addEventListener('change',()=>{if(phoneLayout.matches)switchMenu(false);placeComposer();syncViewport();if(page==='chat')scrollChat();});
window.visualViewport?.addEventListener('resize',syncViewport);
window.visualViewport?.addEventListener('scroll',syncViewport);
document.addEventListener('focusin',syncViewport);
document.addEventListener('focusout',()=>requestAnimationFrame(syncViewport));
function integrations(){
 return pageTitle('Интеграции','Подключите сервис для работы с его данными в представлениях.')+toolsUI.connectionsPanel()+'<h2>CRM, ERP и BI</h2>'+
   '<div class="integrationGrid">'+ws.sources.map(src=>{
     const v=ws.views.find(x=>x.source===src.id);
     return `<article class="integration"><div class="integrationTop"><span class="service ${src.id}">${e(({bitrix:'b24',onec:'1С',bi:'BI'})[src.id])}</span><span class="tag">${src.type}</span></div><h2>${src.label}</h2><p>${src.description}</p>
       ${v?'<p>'+e((({file:'Файл',api:'API'})[v.origin]||'Демо')+' · Записей: '+v.rows.length)+'</p>':''}
       <div class="actions">${v?button('view','Открыть данные','grid','btn',v.id):button('sourceDemo','Подключить демо','plug','btn',src.id)}
       ${v?.hiddenFromViews?button('restoreSourceView','Вернуть в представления','plus','btn',v.id):''}
       ${src.configured?button('sourceAPI','Обновить из API','link','primary',src.id):''}
       ${button('sourceFile',v?'Обновить из файла':'Загрузить файл','doc','btn',src.id)}</div></article>`;
   }).join('')+'</div>';
}
async function previewSource(source,mode,records){
 const result=await api('sources/preview',{source,mode,records});
 modal('Подтвердите снимок',`<p>Полный снимок заменит записи этого источника в текущей компании. Сейчас записей: ${result.previous}. После обновления: ${result.count}.</p>
   ${table(result.columns,result.preview.map(r=>r.cells.map(e)))}<div class="actions"><button class="primary" data-action="commitSource" data-value="${e(source)}" data-preview="${e(result.id)}">Сохранить снимок</button>${button('close','Отменить')}</div>`);
}
function audit(){
 const result=t=>t.method?t.method+' '+t.path+' · '+t.status:t.kind?.startsWith('document.')?
   [t.format,t.tool,({ok:'Прочитан',partial:'Прочитан частично',error:'Не прочитан'})[t.status],
     Number.isFinite(t.characters)?t.characters+' зн.':null,...(t.warnings??[]),...(t.errors??[])].filter(Boolean).join(' · ')||'—':
   [t.target,t.source,t.amount].filter(Boolean).join(' · ')||'—';
 return pageTitle('Журнал действий','Вызовы банковского API, подтверждения и изменения в рабочем пространстве.',button('demo','Настройки демо','options','btn'))+
 table(['Время','Событие','Результат'],ws.audit.map(t=>[e(new Date(t.time).toLocaleTimeString('ru-RU')),e(t.kind),e(result(t))]));
}
function render(){
 voice?.cancel();voice=null;
 fieldVoices.forEach(controller=>controller.cancel());
 fieldVoices=[];
 sidebar();top();phoneTabs();$('#mobileDock').replaceChildren();const content=$('#content');
 const writingChat=page==='chat'||Boolean(outgoing);
 content.className=writingChat?'chatPage':page==='home'?'home':'inner';
 content.innerHTML=writingChat?chat():page==='home'?home():page==='views'?viewList():page==='view'?(toolsUI.isCurrentView(activeView)?toolsUI.screen():detailView()):page==='integrations'?integrations():page==='sessions'?sessionsPage():audit();
 placeComposer();syncViewport();
 toolsUI.hydrate(content);
 const input=$('#ask');
 const voiceController=ws.serverVoice&&globalThis.isSecureContext&&navigator.mediaDevices?.getUserMedia&&globalThis.MediaRecorder?bindServerVoice:bindVoice;
 if(input){
   $('#voiceButton').addEventListener('click',()=>fieldVoices.forEach(controller=>controller.cancel()));
   voice=voiceController({button:$('#voiceButton'),input,status:$('#voiceStatus'),hint:$('#composeHint'),onInput:()=>saveDraft(input.value)});
 }
 for(const button of document.querySelectorAll('[data-field-mic]')){
   const field=button.dataset.fieldMic;
   const input=button.form.elements.namedItem(field);
   const status=button.closest('.paymentField').querySelector('[data-field-status]');
   button.addEventListener('click',()=>{
     if(busy)return;
     voice?.cancel();
     fieldVoices.filter(other=>other!==controller).forEach(other=>other.cancel());
   });
   const controller=voiceController({
     button,input,status,setup:null,label:`Продиктовать: ${button.dataset.label}`,onInput:()=>{},
     formatTranscript:text=>{
       if(field!=='source')return paymentTranscript(field,text);
       const number=paymentTranscript('recipientAccount',text);
       const matches=ws.accounts.filter(({account})=>account===number||/^\d{4}$/.test(number)&&account.endsWith(number));
       return matches.length===1?matches[0].account:'';
     },
   });
   fieldVoices.push(controller);
 }
}
function scrollChat(){requestAnimationFrame(()=>{
 const area=phoneLayout.matches?$('#content'):document.scrollingElement;
 if(area)area.scrollTop=area.scrollHeight;
 });}
function setChatBusy(value){
  busy=value;
  document.body.classList.toggle('sending',value);
  const input=$('#ask');if(input)input.readOnly=value;
  for(const button of document.querySelectorAll('.send,#voiceButton,#attachButton,[data-field-mic]'))button.disabled=value;
  if(!value)$('.thinking')?.remove();
}
function showChat(next){
  lastChat=next.id;session=next;page='chat';
  history.replaceState(null,'','#chat/'+next.id);
  draftInput=drafts.get(draftKey())||'';
  render();scrollChat();
}
function codeModal({revision,code}){
  if(String(session.pending?.id)!==String(revision))return;
  const {row}=session.pending;
  [...document.querySelectorAll('[data-action="approve"]')].find(el=>el.dataset.value===String(revision))?.focus();
  modal('Подтвердите перевод кодом',`<form id="paymentCode" data-revision="${e(revision)}">
    <div class="smsPreview"><strong>Демо-SMS</strong><output aria-label="Демонстрационный код">${e(code)}</output></div>
    <p class="formNote">Перевод <strong>${e(money(row.amount))} BYN</strong> для ${e(row.name)}.</p>
    <p class="formNote">Настоящее SMS не отправляется. Код действует пять минут.</p>
    <label>Шесть цифр<input name="code" inputmode="numeric" pattern="[0-9]{6}" minlength="6" maxlength="6" autocomplete="one-time-code" autofocus required></label>
    <div class="actions"><button type="submit" class="primary">Отправить перевод</button>
      ${button('approve','Получить новый код','','btn',revision)}</div>
    <p class="formIssue" role="alert"></p>
  </form>`);
}
async function send(text,expected,screenId,documentIds){
 if(busy||!text.trim())return;
 const prevId=page==='chat'?session.id:screenId?viewThreads.get(screenId)??null:null;
 const workspaceViewId=page==='view'&&ws.views.some(view=>view.id===activeView)?activeView:undefined;
 const key=draftKey();
 const sameFailure=failedSend?.text===text&&failedSend?.sessionId===prevId&&
   (expected==null||expected===failedSend.expected);
 const requestedIds=documentIds??(sameFailure?failedSend.documentIds:undefined);
 const documents=Array.isArray(requestedIds)?[...requestedIds]:[];
 const prior=sameFailure&&JSON.stringify(documents)===JSON.stringify(failedSend.documentIds??[])?failedSend:null;
 const requestId=prior?.id??uuid(),confirmation=prior?.expected??expected;
 const started=performance.now(),route=routeVersion,company=client;
 let verification,installed;
 setChatBusy(true);outgoing=text;draftInput='';closeModal();switchMenu(false);
 render();scrollChat();
 performance.measure('saldo.chat.optimistic',{start:started,end:performance.now()});
 const httpStarted=performance.now();
 try{
   const next=await api('chat',{text,sessionId:prevId,requestId,expected:confirmation,workspaceViewId,screenId,...(documents.length?{documentIds:documents}:{})},AbortSignal.timeout(150000));
   performance.measure('saldo.chat.http',{start:httpStarted,end:performance.now()});
   failedSend=null;drafts.delete(key);
   if(route===routeVersion&&client===company){
     lastChat=next.id;session=next;draftInput='';page='chat';history.replaceState(null,'','#chat/'+next.id);
     ws.sessions=[{id:next.id,title:next.title,count:next.messages.length},...ws.sessions.filter(item=>item.id!==next.id)];
     verification=next.paymentVerification;
     const last=next.messages.at(-1)?.card;if(last?.kind==='installedInstrument'){viewThreads.set(last.id,next.id);installed=last.id;}
   }
   const refresh=api('workspace').then(data=>{if(client===company&&workspaceRefresh===refresh){ws={...data,screens:ws.screens};sidebar();}})
     .catch(()=>{}).finally(()=>{if(workspaceRefresh===refresh)workspaceRefresh=null;});
   workspaceRefresh=refresh;
 }catch(err){
   const error=err.name==='TimeoutError'?'Сервер не успел ответить.':(err.message||'Не удалось отправить сообщение.');
   failedSend={text,expected:confirmation,sessionId:prevId,id:requestId,error,screenId,...(documents.length?{documentIds:documents}:{})};
   drafts.set(key,text);if(route===routeVersion)draftInput=text;
 }
 finally{
   const paintStarted=performance.now();
   setChatBusy(false);outgoing=null;render();
   if(page==='chat')scrollChat();
   if(verification)codeModal(verification);
   else if(installed)nav('view',installed);
   performance.measure('saldo.chat.render',{start:paintStarted,end:performance.now()});
 }
}
async function uploadAttachment({file,id},sessionId,company,dataset=false){
  const response=await fetch('/api/chat/attachment',{method:'POST',headers:{
    'X-Client-Id':company,'Content-Type':'application/octet-stream','X-Request-Id':id,
    'X-File-Name':encodeURIComponent(file.name),...(sessionId&&{'X-Session-Id':sessionId}),
  },body:file,signal:AbortSignal.timeout(150000)});
  const next=await response.json();
  if(!response.ok)throw Error(next.error||`Не удалось прочитать ${dataset?'таблицу':'документ'}.`);
  if(!next?.id)throw Error('Сервер вернул некорректный ответ на загрузку файла.');
  return next;
}
function rememberSession(next,company){
  if(client!==company)return;
  ws.sessions=[{id:next.id,title:next.title,count:next.messages?.length??0},...ws.sessions.filter(item=>item.id!==next.id)];
}
async function sendDatasetAttachment(queued,key){
  const {file,id}=queued.files[0];
  const sessionId=page==='chat'?session.id:null;
  const instruction=$('#ask')?.value??draftInput;
  const company=client,route=routeVersion,hash=location.hash;
  let followUp='';
  saveDraft(instruction);queued.error='';
  const status=$('#attachmentStatus');if(status){status.textContent='Загружаем таблицу…';status.setAttribute('role','status');}
  setChatBusy(true);voice?.cancel();fieldVoices.forEach(controller=>controller.cancel());
  try{
    const next=await uploadAttachment({file,id},sessionId,company,true);
    if(client!==company)return;
    attachmentDrafts.delete(key);
    drafts.set(company+'/'+next.id,instruction);
    if(!sessionId)drafts.delete(key);
    rememberSession(next,company);
    if(route!==routeVersion||location.hash!==hash){toast('Таблица загружена. Инструкция сохранена в черновике чата.');return;}
    failedSend=null;
    setChatBusy(false);showChat(next);
    if(instruction.trim())followUp=instruction;
  }catch(error){
    queued.error=error.message||'Не удалось загрузить файл.';
    if(client===company&&route===routeVersion){
      const output=$('#attachmentStatus');
      if(output){output.textContent=queued.error;output.setAttribute('role','alert');}
      else toast(queued.error);
    }
  }finally{setChatBusy(false);}
  if(followUp)await send(followUp);
}
function preserveDocumentDraft(queued,key,instruction,company,sessionId){
  const nextKey=company+'/'+sessionId;
  if(nextKey===key)return key;
  if(attachmentDrafts.get(key)===queued){
    attachmentDrafts.delete(key);
    attachmentDrafts.set(nextKey,queued);
  }
  drafts.set(nextKey,drafts.has(key)?drafts.get(key):instruction);
  drafts.delete(key);
  return nextKey;
}
async function sendDocumentAttachment(queued,key){
  const instruction=$('#ask')?.value??draftInput;
  const company=client,route=routeVersion,hash=location.hash;
  let activeKey=key,followUp=null;
  queued.sessionId??=page==='chat'?session.id:null;
  queued.nextIndex??=0;queued.documentIds??=[];
  saveDraft(instruction);queued.error='';
  setChatBusy(true);voice?.cancel();fieldVoices.forEach(controller=>controller.cancel());
  const current=()=>client===company&&route===routeVersion&&location.hash===hash;
  try{
    for(let index=queued.nextIndex;index<queued.files.length;index++){
      if(!current())return;
      const item=queued.files[index];
      const status=$('#attachmentStatus');
      if(status){status.textContent=`Загружаем документ ${index+1} из ${queued.files.length}…`;status.setAttribute('role','status');}
      const next=await uploadAttachment(item,queued.sessionId,company);
      queued.nextIndex=index+1;
      if(!queued.documentIds.includes(item.id))queued.documentIds.push(item.id);
      queued.sessionId=next.id;queued.latest=next;
      activeKey=preserveDocumentDraft(queued,activeKey,instruction,company,next.id);
      rememberSession(next,company);
      if(!current())return;
    }
    if(!queued.latest)throw Error('Не удалось получить состояние загруженных документов.');
    const next=queued.latest;
    attachmentDrafts.delete(activeKey);
    drafts.set(activeKey,instruction);
    if(!current())return;
    failedSend=null;
    setChatBusy(false);showChat(next);
    if(instruction.trim())followUp={text:instruction,documentIds:[...queued.documentIds]};
  }catch(error){
    const detail=error.name==='TimeoutError'?'Сервер не успел ответить.':(error.message||'Не удалось загрузить документ.');
    const progress=queued.nextIndex?`Загружено документов: ${queued.nextIndex} из ${queued.files.length}. `:'';
    queued.error=progress+detail+' Повторите отправку: подтверждённые документы не будут загружены заново.';
    if(current()){
      if(queued.latest){setChatBusy(false);showChat(queued.latest);}
      else{
        const output=$('#attachmentStatus');
        if(output){output.textContent=queued.error;output.setAttribute('role','alert');}
        else toast(queued.error);
      }
    }
  }finally{setChatBusy(false);}
  if(followUp)await send(followUp.text,undefined,undefined,followUp.documentIds);
}
async function sendAttachment(){
  const key=draftKey();
  const queued=attachmentDrafts.get(key);
  if(!queued||busy)return;
  if(queued.dataset)await sendDatasetAttachment(queued,key);
  else await sendDocumentAttachment(queued,key);
}
function refreshDatasetWorkspace(company){
  const refresh=api('workspace').then(data=>{
    if(client===company&&workspaceRefresh===refresh){ws={...data,screens:ws.screens};sidebar();}
  }).catch(()=>{}).finally(()=>{if(workspaceRefresh===refresh)workspaceRefresh=null;});
  workspaceRefresh=refresh;
  return refresh;
}
async function datasetAction(operation,draftId,root,sheetId){
  if(busy)return;
  const status=root?.querySelector('[data-dataset-status]');
  const fail=error=>{
    const message=error.message||'Не удалось обработать таблицу.';
    if(status&&root.isConnected){status.textContent=message;status.setAttribute('role','alert');}
    else toast(message);
  };
  const preview=latestDatasetPreview();
  if(page!=='chat'||!session?.id||!preview||String(preview.id)!==String(draftId)){
    fail(Error('Этот предпросмотр больше не активен. Обновите чат.'));return;
  }
  if(operation==='confirm'&&preview.ready!==true){fail(Error('Сначала завершите настройку и выберите данные для импорта.'));return;}
  const selectedSheet=operation==='selectSheet'?String(sheetId??''):preview.sheetId??'';
  if(operation==='selectSheet'&&!preview.sheets.some(sheet=>sheet.id===selectedSheet)){
    fail(Error('Выберите лист из списка.'));return;
  }
  const sessionId=session.id,company=client,route=routeVersion;
  const requestKey=JSON.stringify([company,sessionId,draftId,operation,selectedSheet]);
  const requestId=datasetRequests.get(requestKey)??uuid();
  datasetRequests.set(requestKey,requestId);
  if(datasetRequests.size>128)datasetRequests.delete(datasetRequests.keys().next().value);
  if(status){status.textContent=operation==='confirm'?'Создаём представление…':'Загружаем выбранный лист…';status.setAttribute('role','status');}
  root.setAttribute('aria-busy','true');
  for(const control of root.querySelectorAll('button,select'))control.disabled=true;
  setChatBusy(true);voice?.cancel();fieldVoices.forEach(controller=>controller.cancel());
  try{
    const next=await api('chat/dataset',{sessionId,draftId,requestId,action:operation,
      ...(operation==='selectSheet'?{sheetId:selectedSheet}:{})},AbortSignal.timeout(150000));
    datasetRequests.delete(requestKey);
    if(operation==='confirm'&&client===company)refreshDatasetWorkspace(company);
    if(route===routeVersion&&client===company&&session?.id===sessionId){
      ws.sessions=[{id:next.id,title:next.title,count:next.messages.length},...ws.sessions.filter(item=>item.id!==next.id)];
      setChatBusy(false);showChat(next);
    }
  }catch(error){if(client===company&&route===routeVersion)fail(error);}
  finally{
    if(root.isConnected){
      root.removeAttribute('aria-busy');
      for(const control of root.querySelectorAll('button,select'))control.disabled=false;
      const confirm=root.querySelector('[data-action="datasetConfirm"]');
      if(confirm)confirm.disabled=root.dataset.ready!=='true';
    }
    setChatBusy(false);
  }
}
async function submitPayment(form,data,verify){
  if(busy)return;
  const output=form.querySelector('.formIssue');
  const submit=form.querySelector('[type=submit]');
  const fields=form.querySelector('fieldset')??form.elements.namedItem('code');
  const payload={sessionId:session.id,revision:form.dataset.revision,
    ...(verify?{code:data.get('code')}:{fields:Object.fromEntries(data)})};
  const signature=JSON.stringify(payload);
  let request=paymentRequests.get(form);
  if(request?.signature!==signature){
    request={signature,id:uuid()};
    paymentRequests.set(form,request);
  }
  submit.disabled=true;
  fields.disabled=true;
  output.textContent='';
  setChatBusy(true);voice?.cancel();fieldVoices.forEach(controller=>controller.cancel());
  const route=routeVersion,company=client;
  try{
    const next=await api(verify?'payment/verify':'payment/form',{...payload,requestId:request.id});
    await reload();
    if(route===routeVersion&&client===company){closeModal();showChat(next);}
    else toast('Ответ получен, но экран изменился. Откройте чат заново.');
  }catch(error){output.textContent=error.message;}
  finally{fields.disabled=false;submit.disabled=false;setChatBusy(false);}
}
function viewForm(){modal('Новое представление',`<form id="viewForm"><label>Название<input name="title" maxlength="70" required placeholder="Например, закупки"></label><label>Колонки через запятую<textarea name="columns" required placeholder="Поставщик, Сумма, Статус"></textarea></label><label>Вид<select name="layout"><option value="table">Таблица</option><option value="board">Доска</option><option value="agenda">Календарь</option></select></label><label hidden>Колонка группировки<input name="group" maxlength="48" placeholder="Например, Статус или Срок"></label><div class="actions"><button class="primary">Создать представление</button></div></form>`);}
function rowForm(rowId=''){
 const v=ws.views.find(x=>x.id===activeView),row=v.rows.find(r=>r.id===rowId);
 rowSubmission=createSubmission(uuid);
 const fields=v.columns.map((c,i)=>{
   const value=row?.cells[i]??'';
   if(v.template==='calendar'&&c==='Статус')return '<label>Статус<select name="cell">'+['К оплате','Оплачен'].map(x=>`<option ${x===value?'selected':''}>${x}</option>`).join('')+'</select></label>';
   const type=(v.template&&c==='Срок')||(v.layout?.type==='agenda'&&v.layout.column===c)?'date':v.template&&c==='Сумма, BYN'?'number':'text';
   return `<label>${e(c)}<input name="cell" type="${type}" ${type==='number'?'min="0" step="0.01"':''} maxlength="400" value="${e(value)}"></label>`;
 }).join('');
 modal(row?'Изменить запись':'Новая запись',`<form id="rowForm" data-row="${e(rowId)}" data-view="${e(v.id)}">${fields}<button class="primary">Сохранить</button></form>`);
}
const filterOperators=[['eq','Равно'],['number','Число равно'],['ne','Не равно'],['gt','Больше'],['gte','Не меньше'],['lt','Меньше'],['lte','Не больше'],['contains','Содержит'],['empty','Пусто']];
const columnOptions=(view,selected)=>view.columns.map(column=>'<option '+(column===selected?'selected':'')+'>'+e(column)+'</option>').join('');
function filterRule(view,rule={}){
 return `<fieldset class="workspaceFilterRule"><legend>Условие</legend>
 <label>Колонка<select name="column">${columnOptions(view,rule.column)}</select></label>
 <label>Оператор<select name="operator">${filterOperators.map(([id,label])=>`<option value="${id}" ${(rule.op??'eq')===id?'selected':''}>${label}</option>`).join('')}</select></label>
 <label>Значение${rule.values?.length>1?'<textarea name="value" data-multiple rows="2">'+e(rule.values.join('\n'))+'</textarea>':
   '<input name="value" maxlength="400" value="'+e(rule.values?.[0]??'')+'">'}</label>
 ${button('removeRule','Убрать условие','','textBtn')}</fieldset>`;
}
function filterForm(view,edit){
 const query=edit?view.query:manualSelection?.id===view.id?manualSelection.query:null;
 modal(edit?'Изменить сохранённые фильтры':'Выборка из «'+view.title+'»',`<form id="manualFilter" data-view="${e(view.id)}" data-edit="${edit}">
 <div class="workspaceFilterRules">${(query?.filters??[]).map(rule=>filterRule(view,rule)).join('')}</div>
 ${button('addRule','Добавить условие','plus','btn',view.id)}
 <label>Сортировка<select name="sort"><option value="">Не сортировать</option>${columnOptions(view,query?.sort?.column)}</select></label>
 <label>Порядок<select name="direction"><option value="asc">По возрастанию</option><option value="desc" ${query?.sort?.direction==='desc'?'selected':''}>По убыванию</option></select></label>
 <button class="primary">${edit?'Предпросмотр':'Применить'}</button></form>`);
}
async function previewWorkspace(body){
 const proposal=await api('views',{action:'previewChange',...body});
 const labels={rename:'Переименовать',delete:'Удалить',filters:'Изменить фильтры',extend:'Добавить поле',save:'Сохранить выборку'};
 const detail=proposal.operation==='delete'?(ws.views.find(v=>v.id===proposal.viewId)?.source==='linked'
   ?'Исходная таблица и её записи сохранятся.':'Будут удалены строки этой таблицы. Банковские данные и интеграции сохранятся.'):'';
 modal(labels[proposal.operation]+'?',`<p><b>${e(proposal.title)}</b>${proposal.nextTitle?' → '+e(proposal.nextTitle):''}${proposal.field?' · '+e(proposal.field):''}</p>
 <p>Записей: ${e(proposal.matchCount??proposal.rowCount)} · зависимых представлений: ${e(proposal.dependents.length)}</p>
 ${detail?'<p>'+e(detail)+'</p>':''}${proposal.blocked?'<p>Сначала удалите зависимые представления: '+e(proposal.dependents.join(', '))+'.</p>':''}
 <div class="actions">${button('close','Отмена','','btn')}${proposal.blocked?'':button('confirmViewChange','Подтвердить','check','primary',proposal.id)}</div>`);
}
async function refreshManual(){
 if(manualSelection?.id===activeView){
   const {id,query}=manualSelection;
   const result=await api('views',{action:'query',id,query});
   manualSelection={id,query,rows:result.rows};
 }
}
async function action(a,v,el){
 if(busy)return;
 if(a.startsWith('tool')){await toolsUI.act(a,v,el);return;}
 if(a==='datasetConfirm'){await datasetAction('confirm',v,el.closest('.datasetResult'));return;}
 if(a==='openDataset'){
   const company=client,route=routeVersion;
   if(workspaceRefresh)await workspaceRefresh;
   if(client!==company||route!==routeVersion)return;
   if(!ws.views.some(view=>view.id===v))await refreshDatasetWorkspace(company);
   if(client===company&&route===routeVersion){
     if(ws.views.some(view=>view.id===v))nav('view',v);
     else toast('Представление недоступно. Обновите рабочее пространство.');
   }
   return;
 }
 if(a==='retryChat'&&failedSend){await send(failedSend.text,failedSend.expected,failedSend.screenId,failedSend.documentIds);return;}
 if(a==='prefill'&&$('#ask')){saveDraft(v);$('#ask').value=v;$('#ask').focus();resizeComposer();return;}
 if(a==='assistantTab'){nav(lastChat?'chat':'home',lastChat);return;}
 if(a==='more'){modal('Рабочее пространство','<div class="choices">'+button('company',cleanName(ws.client.name),'building','choice')+button('integrations','Интеграции','plug','choice')+button('audit','Журнал действий','clock','choice')+button('demo','Демо-среда','shield','choice')+'</div>');return;}
 if(['home','chat','views','view','integrations','audit','sessions'].includes(a)){nav(a,v);return;}
 if(a==='new'){nav('home');requestAnimationFrame(()=>$('#ask')?.focus());}
 if(a==='menu')switchMenu(!menuOpen);
 if(a==='closeMenu')switchMenu(false);
  if(a==='close')closeModal();
  if(a==='attach')$('#attachmentFile')?.click();
  if(a==='removeAttachment'){attachmentDrafts.delete(draftKey());render();$('#attachButton')?.focus();}
  if(a==='prompt')await send(prompts()[Number(v)].text);
  if(a==='analyze')await send(v);
 if(a==='approve'||a==='cancel')await send(a==='approve'?'Подтверждаю':'Отмена',v);
 if(a==='repeatFound')await send('Повтори платёж № '+v);
 if(a==='company'){
   modal('Демо-компания',`<p>Чаты, платежи и представления сохраняются отдельно для каждой компании.</p><div class="choices">${ws.companies.map(c=>button('switch',cleanName(c.name),String(c.id)===client?'check':'building','choice',c.id)).join('')}</div>`);
 }
 if(a==='switch'){lastChat='';client=v;localStorage.setItem('saldo-client',v);await reload();nav('home');}
 if(a==='history')modal('История чатов',`<div class="choices">${ws.sessions.map(s=>button('chat',s.title,'chat','choice',s.id)).join('')}</div>`);
 if(a==='context')modal('Контекст ассистента',`<div class="context"><div>${badge('bank')}<b>${e(cleanName(ws.client.name))}</b></div><p>Ассистент использует синтетические счета, операции и справочник контрагентов выбранной компании.</p>${button('company','Сменить компанию','building','btn')}</div>`);
  if(a==='demo')modal('Демо-среда',`<div class="context"><div>${badge('shield','mint')}<b>Локальный прототип</b></div><p>Синтетические данные банка. Дата сценария — 1 декабря 2026 года. Все платежи симулируются.</p><p><a class="exampleDownload" href="/demo-invoice.txt" download>Скачать пример счёта для загрузки в чат</a></p><p>Можно проверить обработку сбоя. Следующий вызов банковского API вернёт ошибку 500.</p>${button('failure',ws.failNext?'Отключить сбой':'Включить сбой на один вызов','options','btn')}</div>`);
 if(a==='failure'){await api('demo/failure',{enabled:!ws.failNext});await reload();closeModal();render();toast(ws.failNext?'Следующий вызов вернёт ошибку 500':'Сбой отключён');}
 if(a==='createView')viewForm();
 if(a==='addRow'||a==='editRow')rowForm(v);
 if(a==='deleteRow')modal('Удалить запись?',`<p>Строка будет удалена из этой таблицы.</p><div class="actions">${button('close','Оставить')}${button('confirmDelete','Удалить','trash','primary',v)}</div>`);
 if(a==='confirmDelete'){await api('views',{action:'removeRow',id:activeView,rowId:v});await reload();await refreshManual();closeModal();render();}
 if(a==='clearManual'){manualSelection=null;render();}
 if(a==='exportView'){
   const view=ws.views.find(item=>item.id===v);
   const rows=manualSelection?.id===v?manualSelection.rows:view.rows;
   const needle=filter.trim().toLowerCase();
   const csv=workspaceCsv(view.columns,rows.filter(row=>row.cells.some(cell=>String(cell??'').toLowerCase().includes(needle))).map(row=>row.cells));
   const url=URL.createObjectURL(new Blob(['\uFEFF',csv],{type:'text/csv;charset=utf-8'}));
   const link=document.createElement('a');link.href=url;link.download=view.title+'.csv';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
 }
 if(a==='renameView'||a==='saveManual'){
   const view=ws.views.find(x=>x.id===v);
   const mode=a==='renameView'?'rename':'save';
   modal(a==='renameView'?'Переименовать «'+view.title+'»':'Сохранить выборку',`<form id="workspaceTitle" data-view="${e(v)}" data-operation="${mode}"><label>Название<input name="title" maxlength="70" required value="${mode==='rename'?e(view.title):''}"></label><button class="primary">Предпросмотр</button></form>`);
 }
 if(a==='hideSourceView'){
   const view=ws.views.find(x=>x.id===v);
   modal('Убрать «'+view.title+'» из представлений?',`<p>Данные по-прежнему будут доступны через «Интеграции».</p><div class="actions">${button('close','Отмена','','btn')}${button('confirmHideSource','Убрать из списка','trash','primary',v)}</div>`);
 }
 if(a==='confirmHideSource'||a==='restoreSourceView'){
   await api('views',{action:'sourceVisibility',id:v,visible:a==='restoreSourceView'});await reload();nav('views');
 }
 if(a==='removeView')await previewWorkspace({operation:'delete',id:v});
 if(a==='confirmViewChange'&&!manualPending){
   manualPending=true;
   try{
     const result=await api('views',{action:'confirmChange',id:v});
     await reload();closeModal();
     if(result.deleted)nav('views');else if(result.source==='linked'&&result.id!==activeView)nav('view',result.id);
     else{manualSelection=null;render();}
   }finally{manualPending=false;}
 }
 if(a==='editFilters'||a==='chooseFilter')filterForm(ws.views.find(x=>x.id===v),a==='editFilters');
 if(a==='addRule'){
   const rules=$('.workspaceFilterRules');
   if(rules.children.length<12)rules.insertAdjacentHTML('beforeend',filterRule(ws.views.find(x=>x.id===v)));
 }
 if(a==='removeRule')el.closest('.workspaceFilterRule').remove();
 if(a==='sourceAPI')await previewSource(v,'api');
 if(a==='sourceDemo')await previewSource(v,'demo');
 if(a==='sourceFile'){
   const src=ws.sources.find(x=>x.id===v);
   modal('Выгрузка '+src.label,`<form id="sourceFile" data-source="${e(v)}"><p>JSON-массив до 300 строк и 60 КБ. Суммы в BYN. Используйте синтетические данные.</p><details><summary>Посмотреть формат</summary><pre>${e(JSON.stringify(src.sample[0],null,2))}</pre></details>${button('downloadSample','Скачать пример','doc','textBtn',v)}<label>Файл JSON<input name="file" type="file" accept=".json,application/json" required></label><button class="primary">Предпросмотр</button><p class="formIssue" role="alert"></p></form>`);
 }
 if(a==='downloadSample'){
   const src=ws.sources.find(x=>x.id===v),url=URL.createObjectURL(new Blob([JSON.stringify(src.sample,null,2)],{type:'application/json'}));
   const link=document.createElement('a');link.href=url;link.download=v+'-example.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
 }
 if(a==='commitSource'){const view=await api('sources/confirm',{source:v,id:el.dataset.preview});await reload();nav('view',view.id);}
 if(a==='extendView'){
   const view=ws.views.find(x=>x.id===v);
   modal('Новое поле в «'+view.title+'»',`<form id="extendView" data-view="${e(v)}"><label>Название колонки<input name="field" maxlength="48" required></label><button class="primary">Предпросмотр</button></form>`);
 }
 if(a==='saveQuery')modal('Сохранить живую выборку','<form id="saveQuery"><label>Название<input name="title" maxlength="70" required placeholder="Например, к оплате"></label><button class="primary">Подготовить представление</button></form>');

}
document.addEventListener('click',ev=>{
 const el=ev.target.closest('[data-action]');if(!el)return;
 ev.preventDefault();action(el.dataset.action,el.dataset.value,el).catch(err=>toast(err.message));
});
async function compareRisk(form,data){
  const fields=form.querySelector('fieldset');
  if(fields.disabled)return;
  const output=form.querySelector('.riskCompareOutput');
  fields.disabled=true;
  output.textContent='Сравниваем варианты…';
  try{
    const result=await api('payment-risk',{sessionId:session.id,revision:Number(form.dataset.revision),
      amount:data.get('amount'),date:data.get('date'),reserve:data.get('reserve')});
    output.innerHTML=riskComparisonResult(result);
  }catch(error){output.textContent=error.message;}
  finally{fields.disabled=false;}
}
document.addEventListener('submit',async ev=>{
 ev.preventDefault();const f=ev.target,data=new FormData(f);
 try{
    if(['instrumentPlan','instrumentKey','instrumentMove','instrumentInstruction'].includes(f.id)){await toolsUI.submit(f,data);return;}
    if(f.matches('.datasetSheetForm')){
      await datasetAction('selectSheet',f.dataset.draftId,f.closest('.datasetResult'),data.get('sheetId'));return;
    }
     if(f.id==='composer'){
       if(attachmentDrafts.has(draftKey()))await sendAttachment();
       else await send($('#ask').value);
       return;
     }
     if(f.matches('.paymentForm')||f.id==='paymentCode'){await submitPayment(f,data,f.id==='paymentCode');return;}
    if(f.matches('.riskCompareForm')){await compareRisk(f,data);return;}
   if(f.id==='sourceFile'){
     const file=data.get('file');
     try{
       if(file.size>60000)throw Error('Выберите файл меньше 60 КБ.');
       let records;try{records=JSON.parse(await file.text());}catch{throw Error('Не удалось прочитать JSON. Сверьте файл с примером.');}
       await previewSource(f.dataset.source,'file',records);
     }catch(err){f.querySelector('.formIssue').textContent=err.message;}return;
   }
   if(f.id==='extendView'){await previewWorkspace({operation:'extend',id:f.dataset.view,field:data.get('field')});return;}
   if(f.id==='workspaceTitle'){
     await previewWorkspace({operation:f.dataset.operation,id:f.dataset.view,title:data.get('title'),query:manualSelection?.query});return;
   }
   if(f.id==='manualFilter'){
     const operators=data.getAll('operator'),values=[...f.querySelectorAll('[name="value"]')];
     const query={filters:data.getAll('column').map((column,i)=>({column,...(operators[i]==='eq'?{}:{op:operators[i]}),
       values:operators[i]==='empty'?[]:values[i].dataset.multiple!==undefined?values[i].value.split('\n'):[values[i].value]})),
       ...(data.get('sort')&&{sort:{column:data.get('sort'),direction:data.get('direction')}})};
     if(f.dataset.edit==='true')await previewWorkspace({operation:'filters',id:f.dataset.view,query});
     else{
       const result=await api('views',{action:'query',id:f.dataset.view,query});
       manualSelection={id:f.dataset.view,query,rows:result.rows};closeModal();render();
     }
     return;
   }
   if(f.id==='saveQuery'){await send('Сохрани выборку как «'+data.get('title')+'»');return;}
   if(f.id==='viewForm'){const view=await api('views',{action:'create',title:data.get('title'),columns:data.get('columns').split(',').map(s=>s.trim()).filter(Boolean),layout:{type:data.get('layout'),column:data.get('group')?.trim()}});await reload();nav('view',view.id);}
   if(f.id==='rowForm'){
     const submission=rowSubmission;
     const payload=submission.begin({action:'row',id:f.dataset.view,rowId:f.dataset.row,cells:data.getAll('cell')});
     if(!payload)return;
     const button=f.querySelector('button.primary');button.disabled=true;
     try{await api('views',payload);await reload();await refreshManual();submission.finished();if(f.isConnected)closeModal();render();}
     catch(error){submission.failed();throw error;}
     finally{button.disabled=false;}
   }
 }catch(err){toast(err.message);}
});
document.addEventListener('keydown',ev=>{
 if(ev.target.id==='ask' && ev.key==='Enter'&&!ev.shiftKey&&!ev.isComposing && matchMedia('(pointer:fine)').matches){ev.preventDefault();$('#composer').requestSubmit();}
 if(ev.key==='Escape'&&!$('#modal').open)switchMenu(false);
});
function saveDraft(text){
 draftInput=text;drafts.set(draftKey(),text);resizeComposer();
}
document.addEventListener('input',ev=>{
 if(ev.target.id==='ask')saveDraft(ev.target.value);
 if(ev.target.id==='filter'){
  filter=ev.target.value;$('#records').innerHTML=viewRecords(allViews().find(v=>v.id===activeView));
 }
});
document.addEventListener('change',ev=>{
  if(ev.target.id==='attachmentFile'){
    const files=[...ev.target.files];
    if(!files.length||busy)return;
    const error=attachmentError(files);
    if(error){
      toast(error);
      ev.target.value='';return;
    }
    const dataset=isDatasetFile(files[0]);
    attachmentDrafts.set(draftKey(),{
      files:files.map(file=>({file,id:uuid()})),dataset,error:'',
      nextIndex:0,documentIds:[],sessionId:page==='chat'?session.id:null,latest:null,
    });
    render();$('.send')?.focus();
  }
  if(ev.target.matches('.paymentForm [data-party]')){
    const party=ws.parties.find(item=>item.unp===ev.target.value);
    if(!party)return;
    const fields=ev.target.form.elements;
    for(const [name,value] of Object.entries({
      recipientName:party.name,recipientUnp:party.unp,recipientAccount:party.account,recipientBic:party.bic,
    })){
      fields.namedItem(name).value=value;
      fields.namedItem(name).dispatchEvent(new Event('input',{bubbles:true}));
    }
  }
 if(ev.target.matches('#viewForm [name=layout]')){const group=ev.target.form.elements.group;group.closest('label').hidden=ev.target.value==='table';group.required=ev.target.value!=='table';}
});
async function start(){try{await reload();await loadRoute();}catch(err){$('#content').innerHTML='<p>Рабочее пространство недоступно. Проверьте соединение и обновите страницу.</p>';}}
start();
