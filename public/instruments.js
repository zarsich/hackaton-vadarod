const examples={
  yclients:{name:'YCLIENTS',icon:'calendar',purpose:'Записи и расписание',brief:'Покажи записи на сегодня по мастерам с переносом записи'},
  yookassa:{name:'ЮKassa',icon:'wallet',purpose:'Приём оплаты',brief:'Покажи успешные платежи за сегодня и общую сумму'},
  bank:{name:'Банковский API',icon:'bank',purpose:'Счета и операции',brief:'Покажи счета, доступный остаток и сумму по валютам'},
  custom:{name:'Свой API',icon:'code',purpose:'По описанию OpenAPI',brief:''}
};
export function instrumentUI({api,e,button,badge,modal,closeModal,nav,send}){
  let removal=null;
  let index={views:[],connections:[]},current=null,proposal=null,formState=null,chosen=null;
  const call=(op,b={})=>api('instruments/'+op,b);
  const title=(name,sub,action='')=>`<div class="pageTitle"><div><h1>${e(name)}</h1><p>${e(sub)}</p></div>${action}</div>`;
  const localKeys=['127.0.0.1','localhost','[::1]'].includes(location.hostname);
  const modeName=mode=>mode==='demo'?'Демо API':'Подключённый API';
  const dateText=s=>String(s??'').replace('T',' ').slice(0,16);
  async function load(page,id){
    const data=await call('list');
    let view=null;
    if(page==='view'&&data.views.some(v=>v.id===id)){
      try{view=await call('read',{id});}catch(err){view={id,error:err.message};}
    }
    return ()=>{index=data;current=view;};
  }
  function connectionsPanel(){
    const cards=Object.entries(examples).map(([id,x])=>`<button class="toolTile" data-action="toolSetup" data-value="${id}">${badge(x.icon,id==='yclients'?'mint':'rose')}<strong>${x.name}</strong><small>${x.purpose}</small></button>`).join('');
    const connections=index.connections.map(c=>`<div class="toolConnection"><div><b>${e(c.name)}</b><small>${e(modeName(c.mode)+(c.account?' · '+c.account:''))}${!c.connected?' · нужны ключи':''}</small></div><div class="actions">${c.connected?button('toolUse','Создать представление','plus','btn',c.id):button('toolKey','Ввести ключи','link','btn',c.id)}${c.mode==='live'&&c.connected?button('toolForget','Забыть ключи','','btn',c.id):''}</div></div>`).join('');
    return '<h2>Источники API</h2><div class="toolGrid">'+cards+'</div>'+
      (connections?'<h2>Подключения</h2>'+connections:'');
  }
  function authFields(provider,c){
    const label=provider==='yclients'?'ID филиала':'ID магазина';
    const origin=provider==='yclients'?'https://api.yclients.ru':provider==='yookassa'?'https://api.yookassa.ru':c?.origin;
    return `<p class="toolMeta toolAudience">${origin?'Адрес сервиса: '+e(origin):'Выберите файл с HTTPS-адресом сервиса.'}</p>${['yclients','yookassa'].includes(provider)?`<label>${label}<input name="account" value="${e(c?.account||'')}" inputmode="numeric" pattern="[0-9]+" autocomplete="off"></label>`:''}
      ${provider==='yclients'?'<label>Партнёрский токен<input type="password" name="partner" autocomplete="off"></label>':''}
      <label>${provider==='yclients'?'Пользовательский токен':provider==='yookassa'?'Тестовый секретный ключ':'Ключ доступа (если нужен)'}<input type="password" name="key" autocomplete="off" spellcheck="false"></label>
      <small>Ключи остаются в памяти сервера для этого браузера. После перезапуска их нужно ввести снова.</small>`;
  }
  function setup(provider,brief='',connectionId='',viewId='',agent=false){
    const x=examples[provider],conn=index.connections.find(c=>c.id===connectionId);
    formState={provider,connectionId,viewId,brief,agent};
    const configured=!!(connectionId||viewId);
    const needsKey=agent&&localKeys&&provider!=='custom'&&provider!=='bank';
    modal(viewId?'Изменить представление':'Представление из '+(conn?.name??x.name),`<form id="instrumentPlan">
      ${!configured&&provider==='custom'?'<label>Описание OpenAPI 3 (JSON)<input type="file" name="spec" accept="application/json,.json" required></label><a href="/examples/stock-api.json" download>Скачать пример API склада</a>':''}
      <label>Что должно показывать представление?<textarea name="brief" rows="3" maxlength="1200" required placeholder="Например, показать записи по мастерам и разрешить перенос">${e(brief||x.brief)}</textarea></label>
      ${!configured&&provider!=='bank'?`<label>Источник<select name="mode"><option value="demo">Демо · синтетические данные</option><option value="live" ${needsKey?'selected':''} ${localKeys?'':'disabled'}>${localKeys?'Подключить тестовый API':'Ключи вводятся на localhost'}</option></select></label>
      <fieldset class="toolSecrets" ${needsKey?'':'hidden disabled'}><legend>Доступ к API</legend>${authFields(provider)}${provider==='custom'?'<label class="toolCheck"><input type="checkbox" name="approveOrigin" required> Разрешаю чтение с указанного адреса и передачу ему введённого токена</label>':''}${provider==='yclients'?'<label class="toolCheck"><input type="checkbox" name="moves"> Разрешить перенос записей в этом тестовом филиале через API</label>':''}</fieldset>`:''}
      <button class="primary">${agent?'Подключить и поручить агенту':'Собрать предпросмотр'}</button><p class="formIssue" role="status"></p></form>`);
  }
  function panelHTML(p,installed){
    const groups=new Map();
    for(const row of p.rows){
      const k=p.layout==='groups'?row.group||'Без значения':'';
      if(!groups.has(k))groups.set(k,[]);groups.get(k).push(row);
    }
    const fieldValue=(r,f)=>e(f.type==='datetime'?dateText(r.cells[f.key]):r.cells[f.key]||'—');
    const move=r=>p.control&&installed?`<button class="btn" data-action="toolMove" data-panel="${e(p.panelIndex)}" data-resource="${e(p.resource)}" data-value="${e(r.id)}">${e(p.control)}</button>`:'';
    const when=p.fields.find(f=>['date','datetime'].includes(f.type));
    const caption=p.fields.find(f=>f.type==='text'&&f.key!==p.group&&!['id','status','currency'].includes(f.key));
    function record(r){
      const other=p.fields.filter(f=>f!==when&&f!==caption&&f.key!==p.group);
      return `<article class="toolRecord"><div class="recordLead">${when?`<time>${e(p.period==='today'&&when.type==='datetime'?dateText(r.cells[when.key]).slice(11):dateText(r.cells[when.key]))}</time>`:''}
        ${caption?'<strong>'+fieldValue(r,caption)+'</strong>':''}</div>
        <dl>${other.map(f=>`<div><dt>${e(f.label)}</dt><dd>${fieldValue(r,f)}</dd></div>`).join('')}</dl>${move(r)}</article>`;
    }
    const grid=[...groups].map(([group,rows])=>`<section class="toolGroup">${group?`<h3>${e(group)} <small>${rows.length}</small></h3>`:''}${group&&p.groupTotals?.find(g=>g.group===group)?.totals?.length?'<small>'+e(p.metric)+' · '+p.groupTotals.find(g=>g.group===group).totals.map(t=>e(t.value+' '+t.unit)).join(' / ')+'</small>':''}${rows.map(record).join('')}</section>`).join('');
    const table=p.layout==='table'&&p.rows.length?`<div class="tableScroll"><table><thead><tr>${p.fields.map(f=>'<th scope="col">'+e(f.label)+'</th>').join('')}${p.control&&installed?'<th>Действие</th>':''}</tr></thead><tbody>
      ${p.rows.map(r=>`<tr>${p.fields.map(f=>`<td><span class="fieldLabel" aria-hidden="true">${e(f.label)}</span><span class="fieldValue">${fieldValue(r,f)}</span></td>`).join('')}${p.control&&installed?'<td>'+move(r)+'</td>':''}</tr>`).join('')}</tbody></table></div>`:'';
    let chart='';
    if(p.layout==='bars'){
      const series=new Map();
      for(const group of p.groupTotals){
        const values=p.metric?group.totals:[{unit:'зап.',value:group.count}];
        for(const row of values){
          if(!series.has(row.unit))series.set(row.unit,[]);
          series.get(row.unit).push({label:group.group||'Без значения',value:row.value});
        }
      }
      chart=[...series].map(([unit,rows])=>{
        const largest=Math.max(1,...rows.map(row=>Math.abs(Number(row.value))||0));
        return `<section class="viewChart"><h3>${e(p.metric||'Количество записей')}${unit?' · '+e(unit):''}</h3><ul>${rows.map(row=>
          `<li><span>${e(row.label)}</span><b>${e(row.value)}</b><meter aria-label="${e(row.label)}" min="0" max="${largest}" value="${Math.abs(Number(row.value))||0}"></meter></li>`).join('')}</ul></section>`;
      }).join('');
    }
    const data=chart?chart+'<details><summary>Посмотреть записи</summary>'+grid+'</details>':table||grid;
    return `<section class="toolPanel"><header><h2>${e(p.title)}</h2><span>${p.count} зап.</span></header>
      <div class="toolMeta">${e(({all:'Все даты',today:'Сегодня',tomorrow:'Завтра',week:'Ближайшие 7 дней',last7:'Последние 7 дней',last30:'Последние 30 дней',yesterday:'Вчера'})[p.period])}${p.group?' · По полю «'+e(p.groupLabel)+'»':''}${p.filter?' · '+e(p.filter.value):''}</div>
      ${p.totals.length?`<div class="toolTotals">${p.totals.map(t=>`<div><small>${e(p.metric)} · ${p.metricOp==='mean'?'среднее':'итого'}</small><strong>${e(t.value)} ${e(t.unit)}</strong></div>`).join('')}</div>`:''}
      ${p.control&&!installed?'<p>Доступное действие: '+e(p.control)+'</p>':''}
      <div class="toolRows ${p.layout}">${data||'<p class="emptyTable">По этим условиям записей нет.</p>'}</div>
      <details><summary>Источник и расчёт</summary><code>GET ${e(p.path)}</code><p>Показано записей: ${p.count}. ${p.metric?'Итог рассчитан по отобранным строкам отдельно для каждой валюты.':''}</p></details></section>`;
  }
  const output=(result,installed)=>`<p class="toolMeta">${e(result.provider)} · ${modeName(result.mode)} · дата ${e(result.day)} · обновлено ${e(new Date(result.at).toLocaleTimeString('ru-RU'))}</p>
    ${result.notes.map(s=>'<p class="analysisNote">'+e(s)+'</p>').join('')}${result.panels.map(p=>panelHTML(p,installed)).join('')}`;
  function screen(){
    if(current.error)return title('Представление недоступно',current.error,button('integrations','К подключениям','plug','btn'));
    const prompt=`<form id="instrumentInstruction" class="viewInstruction"><label for="viewInstruction">Поручить изменение агенту</label><div><input id="viewInstruction" name="brief" required maxlength="1000" placeholder="Например, сгруппируй по статусу вместо мастера"><button class="primary">Изменить представление</button></div><p class="formIssue" role="status"></p></form>`;
    return title(current.title,current.brief,'<div class="actions">'+button('toolEdit','Изменить запрос','edit','btn')+button('toolDeleteView','Удалить','trash','btn',current.id)+'</div>')+
      '<div class="toolBar">'+button('views','Все представления','grid','textBtn')+button('view','Обновить','repeat','btn',current.id)+'</div><p class="toolMeta">'+e(current.planner)+' · версия '+e(current.revision??1)+'</p>'+prompt+output(current,true);
  }
  async function act(a,v,el){
    if(a==='toolDeleteView'){
      const view=index.views.find(item=>item.id===v);
      if(!view)return;
      removal={id:view.id,revision:view.revision};
      modal('Удалить «'+view.title+'»?',`<p>Удалится только сохранённое представление. Подключение и данные сервиса сохранятся.</p><div class="actions">${button('close','Отмена','','btn')}${button('toolConfirmDelete','Удалить представление','trash','primary',v)}</div><p class="formIssue" role="alert"></p>`);
    }
    if(a==='toolConfirmDelete'&&removal?.id===v){
      el.disabled=true;
      try{await call('delete-view',removal);removal=null;nav('views');}
      catch(err){document.querySelector('#modal .formIssue').textContent=err.message;el.disabled=false;}
    }
    if(a==='toolSetup'){
      if(el.dataset.agent==='true'){setup(v,el.dataset.brief||'','','',true);return;}
      index=await call('list');
      const linked=index.connections.filter(c=>c.provider===v&&c.connected);
      if(!linked.length){setup(v,el.dataset.brief||'');return;}
      const brief=el.dataset.brief||'';
      modal('Выберите подключение',`<div class="choices">${linked.map(c=>`<button class="choice" data-action="toolChoose" data-value="${e(c.id)}" data-brief="${e(brief)}">${e(c.name)} · ${modeName(c.mode)} ${e(c.account||'')}</button>`).join('')}<button class="btn" data-action="toolFresh" data-value="${e(v)}" data-brief="${e(brief)}">Новое подключение</button></div>`);
      return;
    }
    if(a==='toolFresh'){setup(v,el.dataset.brief||'');return;}
    if(a==='toolChoose'){const c=index.connections.find(c=>c.id===v);setup(c.provider,el.dataset.brief||'',c.id);return;}
    if(a==='toolUse'||a==='toolKey'){
      const c=index.connections.find(c=>c.id===v);
      if(a==='toolUse')setup(c.provider,'',v);
      else modal('Доступ · '+c.name,`<form id="instrumentKey" data-id="${e(v)}">${authFields(c.provider,c)}<button class="primary">Подключить</button><p class="formIssue" role="alert"></p></form>`);
    }
    if(a==='toolForget'){await call('forget-key',{connectionId:v});nav('integrations');}
    if(a==='toolEdit'){
      const c=index.connections.find(c=>c.id===current.connectionId);
      setup(c.provider,current.brief,c.id,current.id);
    }
    if(a==='toolRevise'){setup(formState.provider,formState.brief,formState.connectionId,formState.viewId);}
    if(a==='toolKeepAnswer'){
      const preview=await call('preview-answer',{id:v});proposal=preview.proposalId;
      modal('Сохранить представление · '+preview.result.title,`<div class="toolPreview">${output(preview.result,false)}</div><p>При открытии данные загрузятся из API.</p>${button('toolSave','Сохранить представление','check','primary')}`);
    }
    if(a==='toolSave'){const view=await call('save',{proposalId:proposal});nav('view',view.id);}
    if(a==='toolMove'){
      const p=current.panels[Number(el.dataset.panel)],row=p.rows.find(r=>r.id===v);
      chosen={viewId:current.id,panelIndex:p.panelIndex,resource:p.resource,rowId:row.id,stamp:row.stamp};
      modal('Перенос записи',`<form id="instrumentMove"><label>Новые дата и время<input type="datetime-local" name="to" required></label><button class="primary">Проверить время</button><p class="formIssue" role="alert"></p></form>`);
    }
    if(a==='toolConfirmMove'){await call('action-confirm',{proposalId:v});nav('view',current.id);}
  }
  async function submit(f,data){
    const status=f.querySelector('.formIssue'),submit=f.querySelector('button.primary');
    submit.disabled=true;status.textContent='Проверяем…';
    try{
      if(f.id==='instrumentInstruction'){await send(data.get('brief'),undefined,current.id);return;}
      const auth=()=>({account:data.get('account'),partner:data.get('partner'),key:data.get('key')||''});
      if(f.id==='instrumentKey'){await call('reconnect',{connectionId:f.dataset.id,credentials:auth()});nav('integrations');}
      if(f.id==='instrumentPlan'){
        const file=data.get('spec');let spec;
        if(file){
          if(file.size>48000)throw Error('Для прототипа загрузите описание до 48 КБ.');
          try{spec=JSON.parse(await file.text());}catch{throw Error('Нужен корректный файл JSON.');}
        }
        formState.brief=data.get('brief');
        const result=await call(formState.agent?'connect-and-create':'preview',{...formState,spec,mode:data.get('mode')||'demo',approvedOrigin:data.has('approveOrigin')?f.dataset.origin:undefined,credentials:auth(),allowMoves:data.has('moves')});
        if(formState.agent){nav('view',result.id);return;}
        proposal=result.proposalId;formState.connectionId=result.connectionId;
        modal('Предпросмотр · '+result.result.title,`<div class="toolPreview">${output(result.result,false)}</div><div class="actions">${button('toolSave','Сохранить представление','check','primary')}${button('toolRevise','Уточнить запрос','edit','btn')}</div>`);
      }
      if(f.id==='instrumentMove'){
        const move=await call('action-preview',{...chosen,to:data.get('to')});
        modal('Подтвердить перенос',`<p>${e(move.service)} · ${e(move.staff)}</p><p>${e(dateText(move.from))} → <b>${e(dateText(move.to))}</b></p><p>${modeName(move.mode)} · PUT /book_record/{company_id}/{record_id}</p>${move.mode==='live'?'<p>Подтверждение изменит время визита в YCLIENTS.</p>':''}<div class="actions">${button('toolConfirmMove','Подтвердить перенос','check','primary',move.id)}${button('close','Отменить','','btn')}</div>`);
      }
    }catch(err){status.textContent=err.message;}finally{submit.disabled=false;}
  }
  document.addEventListener('change',async ev=>{
    if(ev.target.matches('#instrumentPlan [name=spec]')){
      const f=ev.target.form,file=ev.target.files[0];
      delete f.dataset.origin;f.elements.approveOrigin.checked=false;f.elements.key.value='';
      try{
        if(!file||file.size>48000)throw Error();
        const spec=JSON.parse(await file.text()),url=new URL(spec.servers?.[0]?.url);
        if(url.protocol!=='https:'||url.password||url.username)throw Error();
        if(ev.target.files[0]!==file)return;
        f.dataset.origin=url.origin;f.querySelector('.toolAudience').textContent='Адрес сервиса: '+url.origin;
      }catch{f.querySelector('.toolAudience').textContent='Для подключения нужен HTTPS-адрес в servers. Демо доступно без адреса.';}
    }
    if(!ev.target.matches('#instrumentPlan [name=mode]'))return;
    const fieldset=ev.target.form.querySelector('fieldset');fieldset.hidden=fieldset.disabled=ev.target.value!=='live';
  });
  function hydrate(container){
    for(const element of container.querySelectorAll('[data-answer]')){
      call('answer',{id:element.dataset.answer}).then(result=>{
        if(!element.isConnected)return;
        element.innerHTML=output(result,false)+button('toolKeepAnswer','Сохранить как представление','plus','btn',element.dataset.answer);
        if(element.dataset.explain==='true')for(const detail of element.querySelectorAll('details'))detail.open=true;
      }).catch(()=>{element.textContent='Снимок недоступен в этом браузере или истёк. Повторите запрос для свежих данных.';});
    }
  }
  return {load,connectionsPanel,screen,act,submit,hydrate,isCurrentView:id=>current?.id===id,savedViews:()=>index.views};
}
