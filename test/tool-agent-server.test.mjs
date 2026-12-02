import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { makeServer } from '../server.mjs';

const wireResponse = (message, finish_reason) => ({
  id: 'chatcmpl-local-test', choices: [{ index: 0, message, finish_reason }],
  object: 'chat.completion', model: 'local-test', created: 1,
  usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
});
const textReply = content => wireResponse({role:'assistant',content},'stop');
const viewReply = () => wireResponse({role:'assistant',content:null,tool_calls:[{
  id:'call-proposal',type:'function',function:{name:'propose_view',
    arguments:JSON.stringify({title:'Учебный реестр',columns:['Название','Статус']})},
}]},'tool_calls');

async function setup(t, answer, override={}) {
  const calls=[];
  const inference=createServer(async (req,res)=>{
    try {
      const chunks=[];
      for await(const part of req)chunks.push(part);
      assert.equal(req.url,'/v1/chat/completions');
      const input=JSON.parse(Buffer.concat(chunks).toString());
      calls.push(input);
      const response=await answer(input,calls.length);
      res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(response));
    }catch{
      res.writeHead(500,{'Content-Type':'application/json'});res.end('{"error":{"message":"local fixture error"}}');
    }
  });
  inference.listen(0,'127.0.0.1');await once(inference,'listening');
  const env={
    SALDO_AGENT_MODE:'tools',SALDO_TOOL_CONTEXT:'protected',SALDO_PROVIDER:'',
    SALDO_TOOL_MODEL_BASE_URL:`http://127.0.0.1:${inference.address().port}/v1`,
    SALDO_TOOL_MODEL:'local-test',...override,
  };
  for(const [k,v] of Object.entries(env)){
    const before=process.env[k];
    process.env[k]=v;
    t.after(()=>{if(before===undefined)delete process.env[k];else process.env[k]=before;});
  }
  const app=makeServer(':memory:');
  app.listen(0,'127.0.0.1');await once(app,'listening');
  t.after(()=>new Promise(resolve=>app.close(resolve)));
  t.after(()=>new Promise(resolve=>inference.close(resolve)));
  const url=`http://127.0.0.1:${app.address().port}/api/`;
  const api=async (path, body)=>{
    const res=await fetch(url+path,body?{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
    }:undefined);
    return {status:res.status,data:await res.json()};
  };
  const chat=(text, options={})=>api('chat',{text,requestId:randomUUID(),...options});
  return {api,chat,calls};
}

test('tool mode stages a business proposal, deduplicates replay and commits only a user decision with its exact ID',async t=>{
  const {chat,api,calls}=await setup(t, (input,n)=>{
    if(n===1){
      assert.ok(input.tools.some(x=>x.function.name==='propose_view'));
      assert.ok(!input.tools.some(x=>/(?:sign|confirm|send_payment)/u.test(x.function.name)));
      return viewReply();
    }
    assert.ok(input.messages.some(m=>m.role==='tool'&&m.tool_call_id==='call-proposal'));
    return textReply('Подготовил предложение для реестра.');
  });
  const requestId=randomUUID();
  const first=await chat('Нужен небольшой реестр', {requestId});
  assert.equal(first.status,200);
  const sessionId=first.data.id,id=first.data.pending?.id;
  assert.ok(id);
  assert.equal(first.data.messages.at(-1).card.title,'Учебный реестр');
  assert.equal((await api('workspace')).data.views.length,0);
  const replay=await chat('Нужен небольшой реестр', {requestId});
  assert.equal(replay.data.id,sessionId);
  assert.equal((await chat('Другой текст', {requestId})).status,409);
  for(const expected of [undefined,'outdated-preview']){
    const wrong=await chat('Подтверждаю',{sessionId,expected});
    assert.equal(wrong.data.pending.id,id);
    assert.equal((await api('workspace')).data.views.length,0);
  }
  // A non-decision message without the exact id must leave the active draft untouched.
  // The decision phrase is handled locally, so no model call is spent on it either.
  const stray=await chat('Продолжай',{sessionId});
  assert.equal(stray.data.pending.id,id);
  assert.equal((await api('workspace')).data.views.length,0);
  assert.ok(!stray.data.messages.at(-1).card, 'a plain message never renders a confirmation card');
  // A bare "подтверждаю" without the exact id is answered locally and still not applied.
  const bare=await chat('Подтверждаю',{sessionId});
  assert.equal(bare.data.pending.id,id);
  assert.equal((await api('workspace')).data.views.length,0);
  const confirmed=await chat('Подтверждаю',{sessionId,expected:id});
  assert.equal(confirmed.data.pending,null);
  const workspace=(await api('workspace')).data;
  assert.equal(workspace.views.length,1);
  assert.equal(workspace.views[0].title,'Учебный реестр');
  // Two calls for the proposal itself plus one for the non-decision text; the bare
  // "Подтверждаю" and the exact-id confirmation are both resolved without the model.
  assert.equal(calls.length,3);
  const tracked=workspace.audit.find(x=>x.kind==='agent.tool'&&x.chatRequestId===requestId);
  assert.equal(tracked.path,'propose_view');
  assert.ok(!JSON.stringify(tracked).includes('Учебный реестр'));
});

test('tool mode cannot commit against a snapshot changed during inference',async t=>{
  let release,seen;
  const started=new Promise(resolve=>{seen=resolve;});
  const blocked=new Promise(resolve=>{release=resolve;});
  const {chat,api}=await setup(t,async (_input,n)=>{
    if(n===1){seen();await blocked;return viewReply();}
    return textReply('Готово к просмотру.');
  });
  const requestId=randomUUID();
  const turn=chat('Подготовь новый реестр',{requestId});
  try{
    await Promise.race([started,turn.then(()=>{throw Error('Local inference did not start');})]);
    assert.equal((await chat('Другой текст с тем же ID',{requestId})).status,409);
    const change=await api('views',{action:'create',title:'Параллельное изменение',columns:['Название']});
    assert.equal(change.status,200);
  }finally{release();}
  assert.equal((await turn).status,409);
  const workspace=(await api('workspace')).data;
  assert.equal(workspace.views.length,1);
  assert.equal(workspace.views[0].title,'Параллельное изменение');
});

test('model prose resembling confirmation does not apply the displayed proposal',async t=>{
  const {chat,api,calls}=await setup(t,(_input,n)=>n===1?viewReply():textReply(n===2?'Предложение готово.':'Подтверждаю'));
  const prepared=await chat('Предложи схему реестра');
  const id=prepared.data.pending?.id;
  assert.ok(id);
  const followup=await chat('Поясни, что ещё нужно сделать',{sessionId:prepared.data.id,expected:id});
  assert.equal(followup.data.pending.id,id);
  assert.equal((await api('workspace')).data.views.length,0);
  assert.equal(calls.length,3);
  const cancelled=await chat('Нет',{sessionId:prepared.data.id});
  assert.equal(cancelled.data.pending,null);
  assert.equal((await api('workspace')).data.views.length,0);
  assert.equal(calls.length,3);
});

test('tool mode fails closed without protected opt-in and does not redirect to inference or a legacy action',async t=>{
  const {chat,api,calls}=await setup(t,()=>textReply('Unexpected'),{SALDO_TOOL_CONTEXT:''});
  const status=(await api('ai/status')).data;
  assert.equal(status.configured,false);
  assert.equal(JSON.stringify(status).includes('127.0.0.1'),false);
  const result=await chat('Подготовь таблицу закупок');
  assert.equal(result.status,200);
  assert.equal(result.data.pending,null);
  assert.match(result.data.messages.at(-1).content,/недоступен/u);
  assert.equal((await api('workspace')).data.views.length,0);
  assert.equal(calls.length,0);
});

const paymentReply = () => wireResponse({role:'assistant',content:null,tool_calls:[{
  id:'call-payment',type:'function',function:{name:'propose_payment',
    arguments:JSON.stringify({counterpartyId:0,amountMinor:12345,purpose:'Оплата услуг',payerSuffix:'0010'})},
}]},'tool_calls');

test('tool mode payment: preview never writes, a stray text does not confirm, the exact id does, replay cannot double-sign',async t=>{
  const {chat,api}=await setup(t,(_input,n)=>n===1?paymentReply():textReply('Черновик готов, подтвердите на карточке.'));
  const prepared=await chat('Подготовь платёж Альфе на 123,45 BYN');
  assert.equal(prepared.status,200);
  const sessionId=prepared.data.id,id=prepared.data.pending?.id;
  assert.ok(id);
  assert.equal(prepared.data.pending.kind,'payment');
  assert.equal(prepared.data.messages.at(-1).card.kind,'payment');
  let workspace=(await api('workspace')).data;
  // The preview creates one unsigned draft and reserves no executed funds.
  const drafts=workspace.documents.filter(d=>d.id===id);
  assert.equal(drafts.length,1);
  assert.equal(drafts[0]?.status,'Черновик');

  // A message that merely contains "подтверждаю" without the exact id must not sign.
  const stray=await chat('Подтверждаю',{sessionId});
  assert.equal(stray.data.pending.id,id);
  assert.equal((await api('workspace')).data.accounts[0].balance,workspace.accounts[0].balance);

  // The exact revision id from the card signs exactly once.
  const confirmed=await chat('Подтверждаю',{sessionId,expected:id});
  assert.equal(confirmed.data.pending,null);
  workspace=(await api('workspace')).data;
  assert.equal(workspace.documents.filter(d=>d.id===id&&d.status==='Принят банком').length,1);

  // A replayed confirmation of the same id is a closed request, not a second payment.
  const replay=await chat('Подтверждаю',{sessionId,expected:id,requestId:randomUUID()});
  assert.equal(replay.data.pending,null);
  workspace=(await api('workspace')).data;
  assert.equal(workspace.documents.filter(d=>d.status==='Принят банком').length,1);
});

test('tool mode payment failure keeps a clean, auditable error and never leaves a stale confirmed draft',async t=>{
  const {chat,api}=await setup(t,(_input,n)=>n===1?paymentReply():textReply('Готово.'));
  const prepared=await chat('Подготовь платёж Альфе');
  const sessionId=prepared.data.id,id=prepared.data.pending?.id;
  assert.ok(id);
  // Arm the next bank call to fail, exactly as the demo failure switch does.
  assert.equal((await api('demo/failure',{enabled:true})).status,200);
  const failed=await chat('Подтверждаю',{sessionId,expected:id});
  // The draft remains active and the user is told to retry; no receipt is claimed.
  assert.ok(failed.data.pending);
  assert.equal(failed.data.pending.id,id);
  assert.match(failed.data.messages.at(-1).reason,/Шаг остановлен/u);
  const workspace=(await api('workspace')).data;
  assert.equal(workspace.documents.filter(d=>d.status==='Принят банком').length,0);
});

test('a bare "да" never resolves a tool-mode proposal; only the exact revision id does',async t=>{
  const {chat,api}=await setup(t,(_input,n)=>n===1?paymentReply():textReply('Черновик готов.'));
  const prepared=await chat('Подготовь платёж Альфе на 123,45 BYN');
  const sessionId=prepared.data.id,id=prepared.data.pending?.id;
  assert.ok(id);
  const before=(await api('workspace')).data;
  for(const text of ['Да','Подтверждаю','подтверждаю отправку','yes']){
    const res=await chat(text,{sessionId});
    assert.equal(res.data.pending?.id,id,`bare "${text}" must not resolve the draft`);
    // An explicit wrong/absent revision is refused even when the text is a decision phrase.
  }
  for(const expected of [undefined,'outdated']){
    const res=await chat('Да',{sessionId,expected});
    assert.equal(res.data.pending?.id,id);
  }
  const after=(await api('workspace')).data;
  assert.deepEqual(after.accounts,before.accounts,'balances unchanged without explicit confirmation');
  assert.equal(after.documents.filter(d=>d.status==='Принят банком').length,0);
  const confirmed=await chat('Да',{sessionId,expected:id});
  assert.equal(confirmed.data.pending,null);
  assert.equal((await api('workspace')).data.documents.filter(d=>d.status==='Принят банком').length,1);
});

test('a rejected agent proposal still records the failed bank call without leaking requisites',async t=>{
  // The model keeps proposing a payment while unarmed; the armed turn fails at the bank.
  const {chat,api}=await setup(t,(input,n)=>{
    const hasToolResult=JSON.stringify(input.messages).includes('"role":"tool"');
    return hasToolResult?textReply('Черновик не создан.'):paymentReply();
  });
  const before=(await api('workspace')).data;
  // Arm the next bank call so the first proposal fails during apply (no active pending yet).
  assert.equal((await api('demo/failure',{enabled:true})).status,200);
  const rejected=await chat('Подготовь платёж Альфе на 123,45 BYN');
  assert.match(rejected.data.messages.at(-1).content,/серверную проверку/u);
  assert.equal(rejected.data.pending,null,'no draft is created on failure');

  const after=(await api('workspace')).data;
  assert.deepEqual(after.accounts,before.accounts,'state unchanged on rejection');
  assert.deepEqual(after.documents,before.documents,'no document is written on rejection');
  // Only the failed application bank call is audited; nothing successful is replayed.
  const failure=after.audit.find(e=>e.kind==='bank.request'&&e.status===500);
  assert.ok(failure,'failed bank call must be audited');
  const dump=JSON.stringify(failure);
  assert.ok(!/BPSB/iu.test(dump),'full IBAN must be masked in the audit path');
  assert.ok(/\u2022\u2022|••/u.test(dump),'masked account suffix is kept');
  assert.ok(!/200000101/u.test(dump),'no counterparty UNP');
  assert.ok(!/123,45|12345|Оплата услуг/u.test(dump),'no amount or purpose');
});
