import http from 'node:http';
import https from 'node:https';
import {requireThat} from '../errors.mjs';

// Fixed upstream. Only host-derived identity and the three attachment metadata fields cross this boundary.
export function callAgent(base,token,{method,path,user,company,local,body,contentType,attachment={}}){
  const url=new URL(base);
  requireThat(['http:','https:'].includes(url.protocol)&&!url.username&&!url.password&&!url.search&&!url.hash,'Некорректный адрес сервиса агента.',500);
  const target=new URL(path,'http://route.invalid');
  url.pathname=target.pathname;
  url.search=target.search;
  const headers={authorization:'Bearer '+token,'x-agent-user':user,'x-agent-company':company,
    'x-agent-local':local?'1':'0','x-agent-live':local?'1':'0',...attachment};
  if(body){headers['content-type']=contentType;headers['content-length']=body.length;}
  return new Promise((ok,fail)=>{
    const transport=url.protocol==='https:'?https:http;
    const upstream=transport.request(url,{method,headers,agent:false,signal:AbortSignal.timeout(180000)},ok);
    upstream.on('error',error=>{
      const timeout=error.name==='AbortError';
      fail(Object.assign(new Error(timeout?'Сервис агента не успел ответить.':'Сервис агента временно недоступен.'),{status:timeout?504:503}));
    });
    upstream.end(body);
  });
}
