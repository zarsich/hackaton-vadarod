import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {makeServer} from '../support/http-fixture.mjs';

async function setup(t){
  process.env.SALDO_ALLOW_REMOTE_MODEL='0';
  const server=makeServer(':memory:');
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const api=async(path,body,client='2000000020',status=200)=>{
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+path,body
      ?{method:'POST',headers:{'content-type':'application/json','x-client-id':client},body:JSON.stringify(body)}
      :{headers:{'x-client-id':client}});
    const data=await response.json();
    assert.equal(response.status,status,JSON.stringify(data));
    return data;
  };
  return {api,view:body=>api('views',body),chat:(text,session)=>api('chat',{text,sessionId:session?.id,requestId:randomUUID()})};
}
test('Manual POST retry and concurrent duplicate use one row, independent identical intentions use two',async t=>{
  const {api,view}=await setup(t);
  const registry=await view({action:'create',title:'Закупки',columns:['Товар','Сумма']});
  const body={action:'row',id:registry.id,requestId:'first',cells:['Оборудование','0']};
  const results=await Promise.all([view(body),view(body)]);
  assert.deepEqual(results.map(r=>r.rows.length),[1,1]);
  assert.equal((await view(body)).rows.length,1);
  await api('views',{...body,cells:['Другое','0']},undefined,409);
  assert.equal((await view({...body,requestId:'second'})).rows.length,2);
  assert.equal((await api('workspace')).views[0].rows[0].cells[1],'0');
});

test('Retry of a saved row still succeeds after adding a column',async t=>{
  const {api,view}=await setup(t);
  const registry=await view({action:'create',title:'Закупки',columns:['Товар']});
  const saved={action:'row',id:registry.id,requestId:'save-before-extension',cells:['Демо']};
  await view(saved);
  const proposal=await view({action:'previewChange',operation:'extend',id:registry.id,field:'Статус'});
  const extended=await view({action:'confirmChange',id:proposal.id});
  const replay=await view(saved);
  assert.deepEqual(replay,extended);
  assert.deepEqual(replay.rows.map(row=>row.cells),[['Демо','']]);
  await api('views',{...saved,cells:['Другая запись']},undefined,409);
  await api('views',{...saved,requestId:'new-save'},undefined,400);
});

test('Rename preserves source identity, filter revisions update live rows, deletion checks dependencies',async t=>{
  const {api,view}=await setup(t);
  const base=await view({action:'create',title:'Закупки',columns:['Товар','Сумма']});
  const preview=(operation,id,extra={})=>view({action:'previewChange',operation,id,...extra});
  const confirm=proposal=>view({action:'confirmChange',id:proposal.id});
  for(const cells of [['Шаурма','1000'],['Суп','5000'],['Вода','0']])await view({action:'row',id:base.id,cells});
  const linked=await confirm(await preview('save',base.id,{title:'Крупные закупки',query:{filters:[{column:'Сумма',op:'gt',values:['3000']}]}}));
  const rename=await preview('rename',base.id,{title:'Закупки оборудования'});
  assert.equal((await api('workspace')).views[0].title,'Закупки');
  await api('views',{action:'confirmChange',id:rename.id},'2000000030',409);
  await confirm(rename);
  assert.equal((await api('workspace')).views.find(v=>v.id===linked.id).sourceTitle,'Закупки оборудования');
  const update=await preview('filters',linked.id,{query:{filters:[{column:'Товар',op:'contains',values:['а']}],sort:{column:'Сумма',direction:'desc'}}});
  await confirm(update);
  let ws=await api('workspace');
  assert.deepEqual(ws.views.find(v=>v.id===linked.id).rows.map(r=>r.cells[0]),['Шаурма','Вода']);
  assert.equal(ws.views.find(v=>v.id===linked.id).query.sourceId,base.id);
  const prohibited=await preview('delete',base.id);
  assert.deepEqual(prohibited.dependents,['Крупные закупки']);
  assert.equal(prohibited.rowCount,3);
  assert.equal(prohibited.blocked,true);
  await api('views',{action:'confirmChange',id:prohibited.id},undefined,409);
  const remove=await preview('delete',linked.id);
  await confirm(remove);await confirm(remove);
  ws=await api('workspace');
  assert.equal(ws.views.length,1);
  assert.equal(ws.views[0].rows.length,3);
  assert.deepEqual(ws.deletedViewIds,[linked.id]);
});

test('Extending does not store a dash and empty filter excludes zero',async t=>{
  const {view}=await setup(t);
  const base=await view({action:'create',title:'Закупки',columns:['Товар']});
  await view({action:'row',id:base.id,cells:['А']});
  const p=await view({action:'previewChange',operation:'extend',id:base.id,field:'Сумма'});
  const adjusted=await view({action:'confirmChange',id:p.id});
  assert.equal(adjusted.rows[0].cells[1],'');
  await view({action:'row',id:base.id,cells:['Б','0']});
  const selected=await view({action:'query',id:base.id,query:{filters:[{column:'Сумма',op:'empty',values:[]}]}});
  assert.deepEqual(selected.rows.map(r=>r.cells),[['А','']]);
});

test('AI rename and deletion require confirmation and confirm only the chosen revision',async t=>{
  const {api,view,chat}=await setup(t);
  const registry=await view({action:'create',title:'Закупки',columns:['Товар']});
  let s=await chat('Переименуй закупки в Закупки оборудования');
  assert.equal(s.pending.operation,'rename');
  assert.equal((await api('workspace')).views[0].title,'Закупки');
  s=await chat('Да',s);
  assert.equal((await api('workspace')).views[0].title,'Закупки оборудования');
  assert.equal((await api('workspace')).views[0].id,registry.id);
  s=await chat('Покажи «Закупки оборудования»',s);
  s=await chat('Удали эту таблицу',s);
  assert.equal(s.pending.operation,'delete');
  assert.equal((await api('workspace')).views.length,1);
  s=await chat('Нет',s);
  assert.equal(s.pending,null);
  assert.equal((await api('workspace')).views.length,1);
  s=await chat('Удали таблицу «Закупки оборудования»',s);
  s=await chat('Да',s);
  assert.equal((await api('workspace')).views.length,0);
});
