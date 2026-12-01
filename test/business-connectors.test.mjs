import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {fetchSource} from '../src/business-connectors.mjs';

test('Configured test APIs paginate Bitrix24 and fetch a company-specific ERP JSON feed',async t=>{
  const requests=[];
  const server=http.createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    requests.push({path:req.url,method:req.method,token:req.headers.authorization,payload:body&&JSON.parse(body)});
    res.setHeader('content-type','application/json');
    if(req.url==='/erp')return res.end('[{"id":"invoice"}]');
    const page=JSON.parse(body).start;
    res.end(JSON.stringify({result:[{ID:page?'2':'1',TITLE:'Демо',STAGE_SEMANTIC_ID:page?'S':'P',OPPORTUNITY:'9.99',CURRENCY_ID:'BYN'}],...(!page?{next:50}:{})}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base='http://127.0.0.1:'+server.address().port;
  const vars={SALDO_BITRIX_WEBHOOK_test:base+'/hook',SALDO_ERP_FEED_test:base+'/erp',SALDO_ERP_FEED_TOKEN_test:'demo'};
  for(const [key,value] of Object.entries(vars)){process.env[key]=value;t.after(()=>delete process.env[key]);}
  const deals=await fetchSource('bitrix','test');
  assert.deepEqual(deals.map(d=>d.stage),['В работе','Закрыта']);
  assert.deepEqual(requests.map(r=>r.path),['/hook/crm.deal.list.json','/hook/crm.deal.list.json']);
  assert.deepEqual(requests.map(r=>r.payload.start),[0,50]);
  assert.deepEqual(await fetchSource('onec','test'),[{id:'invoice'}]);
  assert.equal(requests.at(-1).method,'GET');assert.equal(requests.at(-1).token,'Bearer demo');
  await assert.rejects(fetchSource('onec','another'),{status:409});
});
