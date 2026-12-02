import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {setImmediate as tick} from 'node:timers/promises';
import {makeServer} from '../support/http-fixture.mjs';
import {bindServerVoice} from '../public/server-voice.js';
import {paymentTranscript} from '../public/payment-ui.js';

async function listen(t,server){
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  t.after(()=>new Promise(r=>server.close(r)));
  return 'http://127.0.0.1:'+server.address().port;
}
test('Speech discovery and binary proxy work with the private engine and reject invalid uploads',async t=>{
  const original=process.env.SALDO_STT_URL;
  t.after(()=>{if(original===undefined)delete process.env.SALDO_STT_URL;else process.env.SALDO_STT_URL=original;});
  let received,code=200;
  process.env.SALDO_STT_URL=await listen(t,http.createServer(async(req,res)=>{
    assert.equal(req.url,'/transcribe');const chunks=[];for await(const chunk of req)chunks.push(chunk);
    received=Buffer.concat(chunks);res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify({text:'  тест голоса  '}));
  }));
  const base=await listen(t,makeServer(':memory:'));
  assert.equal((await (await fetch(base+'/api/workspace')).json()).serverVoice,true);
  const endpoint=base+'/api/stt';
  assert.deepEqual(await (await fetch(endpoint)).json(),{enabled:true});
  const body=Buffer.alloc(100000,120);
  const post=(type,data=body,headers={})=>fetch(endpoint,{method:'POST',headers:{'Content-Type':type,...headers},body:data});
  assert.equal((await post('audio/mp4',body,{Origin:'https://other.invalid'})).status,403);
  assert.equal((await post('application/json')).status,415);
  assert.equal((await post('audio/wav','')).status,400);
  assert.equal((await post('audio/wav',Buffer.alloc(5*1024*1024+1))).status,413);
  assert.equal(received,undefined);
  assert.deepEqual(await (await post('audio/webm;codecs=opus')).json(),{text:'тест голоса'});
  assert.deepEqual(received,body);
  code=429;assert.equal((await post('audio/mp4')).status,429);
  delete process.env.SALDO_STT_URL;
  const off=await listen(t,makeServer(':memory:'));
  assert.equal((await (await fetch(off+'/api/workspace')).json()).serverVoice,false);
  assert.equal((await fetch(off+'/api/stt',{method:'POST',body:'x'})).status,503);
});

test('Server recorder appends a stopped recording to the draft and discards late results after edits',async t=>{
  const button=Object.assign(new EventTarget(),{setAttribute(){}}),input=Object.assign(new EventTarget(),{value:'Мой',maxLength:2000});
  let stopped=0,updates=0,recorder,respond,uploads=0;
  class Recorder{
    static isTypeSupported(type){return type==='audio/mp4';}
    constructor(stream,options){recorder=this;this.mimeType=options.mimeType;}
    start(){this.state='recording';}
    stop(){this.state='inactive';this.ondataavailable({data:new Blob(['sample'])});this.onstop();}
  }
  const replacements={navigator:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[{stop(){stopped++;}}]})}},MediaRecorder:Recorder,
    fetch:async(path,options)=>{assert.equal(path,'/api/stt');assert.equal(options.body.type,'audio/mp4');uploads++;return new Promise(r=>{respond=text=>r({ok:true,json:async()=>({text})});});}};
  for(const [key,value] of Object.entries(replacements)){
    const before=Object.getOwnPropertyDescriptor(globalThis,key);Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>before?Object.defineProperty(globalThis,key,before):delete globalThis[key]);
  }
  const bound=bindServerVoice({button,input,status:{},hint:{},onInput(){updates++;}});
  t.after(()=>bound.cancel());
  const click=()=>button.dispatchEvent(new Event('click'));
  click();await tick();assert.equal(recorder.state,'recording');click();await tick();respond('запрос');await tick();
  assert.equal(input.value,'Мой запрос');assert.equal(updates,1);assert.equal(stopped,1);
  click();await tick();click();await tick();
  input.value='Новое сообщение';input.dispatchEvent(new Event('input'));respond('устарело');await tick();
  assert.equal(input.value,'Новое сообщение');assert.equal(updates,1);assert.equal(uploads,2);

  const mic=Object.assign(new EventTarget(),{setAttribute(){}});
  const amount=Object.assign(new EventTarget(),{value:'100',maxLength:40});
  bindServerVoice({button:mic,input:amount,status:{},onInput(){updates++;},
    formatTranscript:text=>paymentTranscript('amount',text)});
  mic.dispatchEvent(new Event('click'));await tick();
  mic.dispatchEvent(new Event('click'));await tick();respond('тысяча пятьсот сорок рублей пятьдесят копеек');await tick();
  assert.equal(amount.value,'1540.50');
  assert.equal(input.value,'Новое сообщение');
  assert.equal(updates,2);
});
