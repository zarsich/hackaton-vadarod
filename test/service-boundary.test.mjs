import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {makeAgentServer} from '../agent-service.mjs';
import {makeWebServer} from '../server.mjs';

const key=()=>randomBytes(32).toString('hex');
async function listen(t,server){
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  t.after(()=>server.listening?new Promise(r=>server.close(r)):undefined);
  return 'http://127.0.0.1:'+server.address().port;
}
async function request(base,path,headers={},body){
  const res=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});
  return {status:res.status,data:await res.json(),headers:res.headers};
}
test('An independent host completes the bank flow using the agent alone, with scoped accounts and chat ownership',async t=>{
  const token=key(),external=key(),company='2000000020';
  const base=await listen(t,makeAgentServer({token,dbPath:':memory:',hosts:[{id:'partner',token:external,companies:[company]}]}));
  const actor={'x-agent-user':'operator-a','x-agent-company':company,authorization:'Bearer '+external};
  const other={...actor,'x-agent-user':'operator-b'};
  const saldo={...actor,authorization:'Bearer '+token};
  const chat=(text,sessionId,expected)=>request(base,'/v1/chat',actor,{text,sessionId,expected,requestId:randomUUID()});
  assert.equal((await request(base,'/healthz')).status,200);
  assert.equal((await request(base,'/v1/workspace')).status,401);
  assert.equal((await request(base,'/v1/workspace',{...actor,'x-agent-company':'2000000030'})).status,403);
  const reusedKey={...actor,'x-agent-live':'1'};
  assert.equal((await request(base,'/v1/sources/preview',reusedKey,{mode:'api',source:'onec'})).status,403);
  const ws=await request(base,'/v1/workspace',actor);
  assert.deepEqual(ws.data.companies.map(c=>String(c.id)),[company]);assert.equal(ws.headers.get('set-cookie'),null);
  const s=(await chat('Повтори платёж Альфе')).data;
  assert.ok(s.pending.id);
  assert.equal((await request(base,'/v1/sessions/'+s.id,other)).status,404);
  assert.equal((await request(base,'/v1/sessions/'+s.id,saldo)).status,404);
  const issued=(await chat('Да',s.id,s.pending.id)).data;
  const verify={requestId:randomUUID(),sessionId:s.id,revision:s.pending.id,code:issued.paymentVerification.code};
  assert.equal((await request(base,'/v1/payment/verify',other,verify)).status,404);
  assert.equal((await request(base,'/v1/payment/verify',actor,verify)).data.pending,null);
  assert.equal((await request(base,'/v1/payment/verify',actor,verify)).status,200);
  const after=(await request(base,'/v1/workspace',other)).data;
  assert.equal(after.sessions.length,0);
  assert.equal(after.documents.filter(x=>x.status==='Принят банком').length,1);
  assert.equal((await request(base,'/v1/workspace',saldo)).data.documents.filter(x=>x.status==='Принят банком').length,0);
});
test('Saldo establishes browser identity, enforces company selection and reports an unavailable engine',async t=>{
  const token=key(),agent=makeAgentServer({dbPath:':memory:',token});
  const agentURL=await listen(t,agent);
  const web=await listen(t,makeWebServer({token,agentURL,companies:['2000000020']}));
  const forged={'x-agent-user':'somebody','x-agent-company':'2000000030',authorization:'Bearer forged'};
  const ws=await request(web,'/api/workspace',forged);
  assert.equal(ws.status,200);assert.equal(String(ws.data.client.id),'2000000020');
  assert.equal(ws.data.companies.length,1);assert.match(ws.headers.get('set-cookie'),/HttpOnly/);
  assert.equal((await request(web,'/api/workspace',{'x-client-id':'2000000030'})).status,403);
  assert.equal((await request(web,'/api/chat',{origin:'https://other.invalid'},{text:'Баланс',requestId:'one'})).status,403);
  assert.equal((await request(web,'/healthz')).status,200);
  await new Promise(r=>agent.close(r));
  assert.equal((await request(web,'/healthz')).status,503);
  assert.equal((await request(web,'/api/workspace')).status,503);
  assert.match(await (await fetch(web)).text(),/Saldo/);
});
