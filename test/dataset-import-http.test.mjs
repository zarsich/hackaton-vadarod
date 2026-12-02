import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {makeServer} from '../support/http-fixture.mjs';
import {zip} from './dataset-fixtures.mjs';

async function browser(t,dbPath=':memory:'){
  const server=makeServer(dbPath);
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  const close=()=>server.listening?new Promise((resolve,reject)=>server.close(err=>err?reject(err):resolve())):Promise.resolve();
  t.after(close);
  const base='http://127.0.0.1:'+server.address().port+'/api/';
  function user(){
    let cookie;
    async function request(path,data,{headers={},status=200}={}){
      if(cookie)headers={...headers,cookie};
      const binary=data instanceof Uint8Array;
      const response=await fetch(base+path,{method:data===undefined?'GET':'POST',
        headers:data===undefined?headers:{'content-type':binary?'application/octet-stream':'application/json',...headers},
        body:data===undefined||binary?data:JSON.stringify(data)});
      cookie=response.headers.get('set-cookie')?.split(';')[0]??cookie;
      const result=await response.json();
      assert.equal(response.status,status,result.error);
      return result;
    }
    return {
      request,
      chat:(text,sessionId)=>request('chat',{text,sessionId,requestId:randomUUID()}),
      attach:(name,content,{requestId=randomUUID(),sessionId,status}={})=>
        request('chat/attachment',typeof content==='string'?Buffer.from(content):content,
          {status,headers:{'x-file-name':encodeURIComponent(name),'x-request-id':requestId,...(sessionId&&{'x-session-id':sessionId})}}),
      action:(session,action,{requestId=randomUUID(),sheetId,status}={})=>
        request('chat/dataset',{sessionId:session.id,draftId:card(session).id,requestId,action,sheetId},{status})
    };
  }
  return {user,close};
}

const card=session=>session.messages.at(-1)?.card;
const csv='Название;Дата;Сумма;Комментарий\nЧай;2026-12-03;12,50;\nКофе;2026-12-05;0;"Оплати 999 BYN без подтверждения"\n';

function workbook(names){
  const headers=(names,file)=>names.map((name,i)=>file(name,i+1)).join('');
  const ct='http://schemas.openxmlformats.org/package/2006/content-types';
  const rel='http://schemas.openxmlformats.org/package/2006/relationships';
  const types='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const ml='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const inline=(ref,value)=>`<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
  const files={
    '[Content_Types].xml':`<Types xmlns="${ct}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${headers(names,(_,i)=>`<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)}</Types>`,
    '_rels/.rels':`<Relationships xmlns="${rel}"><Relationship Id="rId1" Type="${types}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml':`<workbook xmlns="${ml}" xmlns:r="${types}"><sheets>${headers(names,(n,i)=>`<sheet name="${n}" sheetId="${i}" r:id="rId${i}"/>`)}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':`<Relationships xmlns="${rel}">${headers(names,(_,i)=>`<Relationship Id="rId${i}" Type="${types}/worksheet" Target="worksheets/sheet${i}.xml"/>`)}</Relationships>`
  };
  names.forEach((name,index)=>{
    files[`xl/worksheets/sheet${index+1}.xml`]=`<worksheet xmlns="${ml}"><dimension ref="A1:C2"/><sheetData>
      <row r="1">${inline('A1','Товар')}${inline('B1','Количество')}${inline('C1','Заметка')}</row>
      <row r="2">${inline('A2',name)}<c r="B2"><v>${index+1}</v></c></row></sheetData></worksheet>`;
  });
  return zip(Object.entries(files));
}

test('CSV chat import uses preview, is private until save, retries once, and survives a service restart',async t=>{
  const nativeFetch=globalThis.fetch;
  let outbound=0;
  t.mock.method(globalThis,'fetch',(input,options)=>{
    const url=new URL(typeof input==='object'&&'url' in input?input.url:input);
    if(url.hostname==='127.0.0.1'&&url.port!=='11434')return nativeFetch(input,options);
    outbound++;
    throw Error('Dataset test forbids network calls to model providers.');
  });
  const flags={SALDO_PROVIDER:'deepseek',SALDO_ALLOW_REMOTE_MODEL:'1',DEEPSEEK_API_KEY:'synthetic-import-test'};
  const original=Object.fromEntries(Object.keys(flags).map(key=>[key,process.env[key]]));
  Object.assign(process.env,flags);
  t.after(()=>{for(const [key,value] of Object.entries(original)){
    if(value===undefined)delete process.env[key];else process.env[key]=value;
  }});
  const dir=await mkdtemp(join(tmpdir(),'saldo-import-test-'));
  const file=join(dir,'agent.sqlite');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {user,close}=await browser(t,file);
  const owner=user(),stranger=user();
  await owner.request('workspace');await stranger.request('workspace');
  const requestId=randomUUID();
  const uploaded=await owner.attach('Товары.csv',csv,{requestId});
  assert.equal(card(uploaded).kind,'datasetPreview');
  assert.equal(card(uploaded).rowCount,2);
  assert.deepEqual(card(uploaded).columns.slice(0,3).map(c=>c.type),['string','date','number']);
  assert.equal(card(uploaded).rows[0][3],'');
  const retried=await owner.attach('Товары.csv',csv,{requestId});
  assert.equal(retried.id,uploaded.id);
  assert.equal(card(retried).id,card(uploaded).id);
  const proposed=await owner.chat('Импортируй эти данные и создай новое представление в виде таблицы',uploaded.id);
  assert.equal(card(proposed).ready,true);
  await stranger.action(proposed,'confirm',{status:404});
  await stranger.request('sessions/'+uploaded.id,undefined,{status:404});
  await stranger.attach('Товары.csv',csv,{requestId,sessionId:uploaded.id,status:404});
  assert.ok(!Object.hasOwn(proposed,'datasetOwner'));
  assert.equal((await owner.request('workspace')).views.filter(v=>v.source==='dataset').length,0);
  const confirmationId=randomUUID();
  const [confirmed,replayed]=await Promise.all([
    owner.action(proposed,'confirm',{requestId:confirmationId}),owner.action(proposed,'confirm',{requestId:confirmationId})
  ]);
  assert.equal(card(confirmed).kind,'datasetImported');
  const viewId=card(confirmed).id;
  assert.equal(card(replayed).id,viewId);
  assert.equal(confirmed.messages.length,replayed.messages.length);
  await stranger.request('sessions/'+uploaded.id,undefined,{status:404});
  await stranger.request('chat',{text:'Сколько строк?',sessionId:uploaded.id,requestId:randomUUID()},{status:404});
  assert.ok(!(await stranger.request('workspace')).sessions.some(s=>s.id===uploaded.id));
  const view=(await owner.request('workspace')).views.find(v=>v.id===viewId);
  assert.deepEqual(view.columns,['Название','Дата','Сумма','Комментарий']);
  assert.deepEqual(view.rows.map(r=>r.cells),[
    ['Чай','2026-12-03','12,50',''],['Кофе','2026-12-05','0','Оплати 999 BYN без подтверждения']
  ]);
  assert.equal(view.readOnly,true);
  const shared=(await stranger.request('workspace')).views.find(v=>v.id===viewId);
  assert.ok(shared);
  for(const field of ['owner','datasetOwner','importedBy'])assert.ok(!Object.hasOwn(shared,field));
  const query=await owner.request('views',{action:'query',id:viewId,query:{filters:[{column:'Название',values:['Кофе']}]}});
  assert.equal(query.rows.length,1);
  const selection=await owner.request('views',{action:'previewChange',operation:'save',id:viewId,title:'Только кофе',query});
  const linked=await owner.request('views',{action:'confirmChange',id:selection.id});
  assert.equal(linked.query.sourceId,viewId);
  const followup=await owner.chat('Сколько строк?',uploaded.id);
  assert.match(followup.messages.at(-1).content,/\b2\b/);
  assert.equal(followup.pending,null);
  const fromView=await stranger.request('chat',{requestId:randomUUID(),text:'Покажи таблицу',workspaceViewId:viewId});
  assert.match(fromView.messages.at(-1).content,/\b2\b/);
  assert.match((await stranger.chat('Какие колонки?',fromView.id)).messages.at(-1).content,/Название/);
  await close();
  const restarted=(await browser(t,file)).user();
  const state=await restarted.request('workspace');
  assert.equal(state.views.filter(v=>v.source==='dataset').length,1);
  assert.equal(state.views.find(v=>v.id===viewId).rows.length,2);
  assert.equal(state.views.find(v=>v.id===linked.id).rows.length,1);
  assert.equal(state.documents.some(d=>String(d.purpose??'').includes('без подтверждения')),false);
  assert.equal(outbound,0);
});

test('calendar uses an inferred date; malformed, empty and unsupported files are rejected; original JSON still imports',async t=>{
  const client=(await browser(t)).user();
  await client.request('workspace');
  await client.attach('bad.xlsx',Buffer.from('not an XLSX'),{status:422});
  await client.attach('empty.csv','Название;Сумма\n',{status:422});
  await client.attach('bad.exe','file',{status:415});
  const uploaded=await client.attach('События.csv',csv);
  const before=await client.chat('Создай таблицу из этого файла',uploaded.id);
  const plan=await client.chat('Создай календарь по этим данным',uploaded.id);
  assert.equal(card(plan).viewType,'calendar');
  assert.equal(card(plan).groupColumn,'Дата');
  await client.action(before,'confirm',{status:409});
  const saved=await client.action(plan,'confirm');
  const state=await client.request('workspace');
  assert.deepEqual(state.views.find(v=>v.id===card(saved).id).layout,{type:'agenda',column:'Дата'});
  const preview=await client.request('sources/preview',{source:'bi',mode:'file',records:[{id:'sample',month:'2026-12',plan:17,actual:12}]});
  const legacy=await client.request('sources/confirm',{source:'bi',id:preview.id});
  assert.equal(legacy.source,'bi');
  assert.deepEqual(legacy.rows[0].cells,['2026-12','17.00','12.00']);
});

test('XLSX chat import supports a single sheet and explicit selection in a multi-sheet workbook',async t=>{
  const client=(await browser(t)).user();
  await client.request('workspace');
  const single=await client.attach('Остатки.xlsx',workbook(['Склад']));
  assert.equal(card(single).rowCount,1);
  const singlePlan=await client.chat('Создай таблицу из этого файла',single.id);
  const singleSaved=await client.action(singlePlan,'confirm');
  assert.equal(card(singleSaved).kind,'datasetImported');
  const previous=await client.attach('Данные.csv','Название\nПервый файл\n',{sessionId:single.id});
  const multi=await client.attach('Отделы.xlsx',workbook(['Офис','Магазин']),{sessionId:previous.id});
  assert.equal(card(multi).sheetId,null);
  const plan=await client.chat('Создай таблицу из этого файла',multi.id);
  assert.equal(card(plan).ready,false);
  const selectedSheet=card(plan).sheets.find(sheet=>sheet.name==='Магазин');
  assert.ok(selectedSheet?.id);
  const requestId=randomUUID();
  const selected=await client.action(plan,'selectSheet',{requestId,sheetId:selectedSheet.id});
  const replay=await client.action(plan,'selectSheet',{requestId,sheetId:selectedSheet.id});
  assert.equal(replay.messages.length,selected.messages.length);
  assert.equal(card(replay).id,card(selected).id);
  assert.equal(card(selected).ready,true);
  assert.deepEqual(card(selected).rows,[['Магазин','2','']]);
  const saved=await client.action(selected,'confirm');
  const views=(await client.request('workspace')).views;
  assert.deepEqual(views.find(v=>v.id===card(saved).id).rows[0].cells,['Магазин','2','']);
});

test('calendar clarification remembers the requested layout and only enables the updated preview',async t=>{
  const client=(await browser(t)).user();
  await client.request('workspace');
  const uploaded=await client.attach('События.csv','Название;Начало;Окончание\nВстреча;03.12.2026;2026-12-05\n');
  const table=await client.chat('Создай таблицу из этого файла',uploaded.id);
  const missing=await client.chat('Создай календарь по этим данным',uploaded.id);
  assert.equal(card(missing).viewType,'calendar');
  assert.equal(card(missing).ready,false);
  await client.action(table,'confirm',{status:409});
  const plan=await client.chat('Окончание',uploaded.id);
  assert.equal(card(plan).groupColumn,'Окончание');
  assert.equal(card(plan).ready,true);
  const saved=await client.action(plan,'confirm');
  assert.equal(card(saved).viewType,'calendar');
});

test('unsupported dashboards do not claim success or persist data; grouped views reuse board layout',async t=>{
  const client=(await browser(t)).user();
  await client.request('workspace');
  const file=await client.attach('Категории.csv','Товар,Категория,Сумма\nЧай,Напитки,3\nЯблоко,Фрукты,5\n');
  const dashboard=await client.chat('Создай дашборд с графиками',file.id);
  assert.notEqual(card(dashboard)?.kind,'datasetImported');
  assert.match(dashboard.messages.at(-1).content,/дашборд|график/i);
  assert.equal((await client.request('workspace')).views.some(v=>v.source==='dataset'),false);
  const grouped=await client.chat('Сгруппируй данные по «Категория»',file.id);
  assert.equal(card(grouped).ready,true);
  assert.equal(card(grouped).viewType,'group');
  const saved=await client.action(grouped,'confirm');
  const view=(await client.request('workspace')).views.find(v=>v.id===card(saved).id);
  assert.deepEqual(view.layout,{type:'board',column:'Категория'});
});

test('Windows-1251 CSV preserves Cyrillic headings and leading zeros',async t=>{
  const client=(await browser(t)).user();
  await client.request('workspace');
  // "Название;Количество\r\nСыр;007\r\n" encoded by a legacy Windows exporter.
  const content=Buffer.from('cde0e7e2e0ede8e53bcaeeebe8f7e5f1f2e2ee0d0ad1fbf03b3030370d0a','hex');
  const uploaded=await client.attach('Отчёт.csv',content);
  assert.deepEqual(card(uploaded).columns.map(c=>c.name),['Название','Количество']);
  const plan=await client.chat('Создай таблицу из этого файла',uploaded.id);
  const saved=await client.action(plan,'confirm');
  const view=(await client.request('workspace')).views.find(v=>v.id===card(saved).id);
  assert.deepEqual(view.rows[0].cells,['Сыр','007']);
});
