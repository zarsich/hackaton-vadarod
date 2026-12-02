import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {makeServer} from '../support/http-fixture.mjs';

const last=session=>session.messages.at(-1);
async function setup(t){
  process.env.SALDO_ALLOW_REMOTE_MODEL='0';
  const server=makeServer(':memory:');
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  let timing;
  async function api(route,body){
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,body
      ?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:undefined);
    assert.equal(response.status,200);
    timing=response.headers.get('server-timing');
    return response.json();
  }
  const chat=(text,session,extra={})=>api('chat',{text,sessionId:session?.id,requestId:randomUUID(),...extra});
  const table=(title='Закупки',columns=['Поставщик','Товар','Сумма','Срок','Статус','Ответственный'])=>
    api('views',{action:'create',title,columns});
  return {api,chat,table,timing:()=>timing};
}

test('Natural-language entry uses explicit fields, types and confirmation',async t=>{
  const {chat,table,api}=await setup(t);
  const registry=await table();
  let s=await chat('Можешь показать записи закупки мне');
  assert.equal(last(s).card.viewId,registry.id);
  s=await chat('Добавь запись в "Закупки", где поставщик = "Папа донер", товар = шаурма, сумма = 5000, срок = 23 дня, статус = в работе, ответственный = Савелий',s);
  assert.deepEqual(s.pending.cells,['Папа донер','шаурма','5000','2026-12-24','в работе','Савелий']);
  assert.ok(!(await api('workspace')).views[0].rows.length);
  const key=randomUUID();
  await Promise.all([chat('Да',s,{expected:s.pending.id,requestId:key}),chat('Да',s,{expected:s.pending.id,requestId:key})]);
  assert.equal((await api('workspace')).views[0].rows.length,1);
  s=await chat('Добавь ещё одну закупку на 3000',s);
  assert.equal(s.pending.cells[2],'3000');
  s=await chat('Поставщик тот же, поменяй сумму на 7000',s);
  assert.equal(s.pending.cells[0],'Папа донер');
  assert.equal(s.pending.cells[2],'7000');
  s=await chat('Отмени',s);
  s=await chat('Добавь закупку у Папа донер на 3000 рублей, товар шаурма, ответственный Савелий',s);
  assert.deepEqual(s.pending.cells,['Папа донер','шаурма','3000','','','Савелий']);
  const old=s.pending.id;
  s=await chat('Ответственного оставь пустым',s);
  assert.notEqual(s.pending.id,old);
  assert.equal(s.pending.cells[5],'');
  s=await chat('Добавь срок через неделю',s);
  assert.equal(s.pending.cells[3],'2026-12-08');
  s=await chat('Отмени',s);
  assert.equal(s.pending,null);
  assert.equal((await api('workspace')).views[0].rows.length,1);
});

test('Named partial entry preserves values while awaiting required calendar fields',async t=>{
  const {chat,api}=await setup(t);
  let s=await chat('Создай платёжный календарь');
  s=await chat('Да',s);
  s=await chat('Добавь запись в «Платёжный календарь», где Обязательство = Аренда, Сумма = 1200, Статус = К оплате',s);
  assert.equal(s.pending,null);
  assert.match(last(s).content,/дату/);
  s=await chat('Добавь срок через неделю',s);
  assert.deepEqual(s.pending.cells,['Аренда','2026-12-08','1200','К оплате']);
  assert.equal((await api('workspace')).views[0].rows.length,0);
});

test('Workspace context combines conditions and reuses a saved live view without copying rows',async t=>{
  const {chat,table,api}=await setup(t);
  const registry=await table();
  for(const cells of [['А','шаурма','400','','в работе','Савелий'],['Б','шаурма','2000','','в работе','Савелий'],['В','суп','3000','','готово','Лев']]){
    await api('views',{action:'row',id:registry.id,cells});
  }
  let s=await chat('Что у меня в закупках?');
  assert.equal(last(s).card.viewId,registry.id);
  s=await chat('Оставь только шаурму',s);
  assert.equal(last(s).card.rows.length,2);
  s=await chat('Добавь условие сумма больше 1000',s);
  assert.equal(last(s).card.rows.length,1);
  s=await chat('Сохрани как Крупные закупки шаурмы',s);
  assert.equal(s.pending.kind,'linked');
  s=await chat('Да',s);
  const linked=last(s).card.id;
  s=await chat('Открой таблицу «Крупные закупки шаурмы»',s);
  assert.equal(last(s).card.viewId,linked);
  s=await chat('Добавь в исходную таблицу закупку на 5000 рублей, поставщик Папа донер, товар шаурма, ответственный Савелий',s);
  assert.equal(s.pending.viewId,registry.id);
  s=await chat('Да',s);
  s=await chat('Покажи обновлённую выборку',s);
  assert.equal(last(s).card.rows.length,2);
  s=await chat('Добавь запись в «Крупные закупки шаурмы», где Поставщик = Д, Товар = шаурма, Сумма = 6000',s);
  assert.equal(s.pending.viewId,registry.id);
  assert.match(last(s).reason,/исходному реестру/);
  s=await chat('Да',s);
  const ws=await api('workspace');
  assert.equal(ws.views.find(v=>v.id===registry.id).rows.length,5);
  assert.equal(ws.views.find(v=>v.id===linked).rows.length,3);
  assert.equal(ws.views.find(v=>v.id===linked).query.sourceId,registry.id);
  s=await chat('Покажи закупки Савелия',s);
  assert.equal(last(s).card.rows.length,3);
  s=await chat('Отсортируй по сумме по убыванию',s);
  assert.deepEqual(last(s).card.rows.map(row=>row[2]),['5000','2000','400']);
  const previous=s.lastQuery;
  s=await chat('Добавь ещё условие сумма больше',s);
  assert.match(last(s).content,/Уточните условие/);
  assert.deepEqual(s.lastQuery,previous);
  s=await chat('Покажи закупки за ноябрь',s);
  assert.match(last(s).content,/точную дату/);
  assert.deepEqual(s.lastQuery,previous);
  s=await chat('Покажи закупки where Товар = шаурма',s);
  assert.equal(last(s).card.rows.length,4);
  s=await chat('Покажи неоплаченные закупки',s);
  assert.match(last(s).content,/нет признака оплаты/);
});

test('Updates and deletion preview the selected row and reject stale edits',async t=>{
  const {chat,table,api}=await setup(t);
  const registry=await table('Закупки',['Товар','Сумма']);
  await api('views',{action:'row',id:registry.id,cells:['шаурма','5000']});
  let s=await chat('Покажи закупки где Товар = шаурма');
  s=await chat('Измени сумму на 6000',s);
  assert.equal(s.pending.operation,'updateRow');
  const stale=s.pending.id;
  const row=(await api('workspace')).views[0].rows[0];
  await api('views',{action:'row',id:registry.id,rowId:row.id,cells:['шаурма','7000']});
  s=await chat('Да',s,{expected:stale});
  assert.match(last(s).content,/уже изменилась/);
  s=await chat('Удали запись',s);
  assert.equal(s.pending.operation,'removeRow');
  assert.equal((await api('workspace')).views[0].rows.length,1);
  s=await chat('Да',s);
  assert.equal((await api('workspace')).views[0].rows.length,0);
});

test('Workspace commands are local and timing headers expose durations only',async t=>{
  const {chat,table,timing}=await setup(t);
  await table();
  const env={...process.env};
  t.after(()=>{
    for(const key of ['SALDO_ALLOW_REMOTE_MODEL','DEEPSEEK_API_KEY','SALDO_PROVIDER']){
      if(env[key]==null)delete process.env[key];else process.env[key]=env[key];
    }
  });
  Object.assign(process.env,{SALDO_ALLOW_REMOTE_MODEL:'1',DEEPSEEK_API_KEY:'synthetic-local-test',SALDO_PROVIDER:'deepseek'});
  const fetch=globalThis.fetch;
  let outbound=0;
  t.mock.method(globalThis,'fetch',(url,options)=>{
    if(!url.startsWith('http://127.0.0.1:')){
      outbound++;
      return Promise.reject(Error('External model blocked in test'));
    }
    return fetch(url,options);
  });
  const s=await chat('Добавь запись в «Закупки», где поставщик = ПриватныйТест, сумма = 2500');
  assert.equal(s.pending.kind,'entry');
  assert.equal(outbound,0);
  assert.match(timing(),/^local;dur=\d+\.\d+, agent;dur=\d+\.\d+, persist;dur=\d+\.\d+, json;dur=\d+\.\d+, total;dur=\d+\.\d+$/u);
});

test('Financial discussion resumes explicitly after switching to workspace',async t=>{
  const {chat,table}=await setup(t);
  await table();
  let s=await chat('Я могу купить оборудование за 12к бунов послезавтра?');
  assert.match(last(s).content,/3 декабря/);
  s=await chat('А если оно будет стоить 15к?',s);
  assert.equal(last(s).card.comparison.requestedAmount,1500000);
  s=await chat('А если я перенесу покупку на неделю?',s);
  assert.equal(last(s).card.comparison.requestedDate,'2026-12-10');
  s=await chat('Почему именно этот счёт?',s);
  assert.match(last(s).content,/минимальный|прогнозный запас/u);
  assert.doesNotMatch(last(s).content,/учётный остаток/u);
  assert.deepEqual(last(s).trace,[]);
  s=await chat('Покажи мои закупки',s);
  assert.equal(last(s).card.kind,'businessQuery');
  s=await chat('Добавь запись',s);
  assert.match(last(s).content,/Что записать/);
  s=await chat('Вернёмся к покупке оборудования',s);
  assert.equal(last(s).card.comparison.requestedAmount,1500000);
  assert.deepEqual(last(s).trace,[]);
});
