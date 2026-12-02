// Saldo's browser backend: assets, browser identity, company selection and dictation.
import http from 'node:http';
import {existsSync,readFileSync,statSync} from 'node:fs';
import {extname,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {pipeline} from 'node:stream/promises';
import {requireThat} from './src/errors.mjs';
import {browserOwner,localAccess} from './src/host/browser-context.mjs';
import {callAgent} from './src/host/agent-client.mjs';
import {serviceToken} from './src/service/access.mjs';
import {speechService} from './src/speech.mjs';

const publicDir=fileURLToPath(new URL('./public',import.meta.url));
const types={'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.txt':'text/plain; charset=utf-8','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png','.webp':'image/webp','.svg':'image/svg+xml'};
function staticFile(req,res,url){
  requireThat(req.method==='GET'||req.method==='HEAD','Метод недоступен.',405);
  const file=resolve(publicDir,'.'+(url.pathname==='/'?'/index.html':decodeURIComponent(url.pathname)));
  requireThat(file.startsWith(publicDir+sep)&&existsSync(file)&&statSync(file).isFile(),'Страница не найдена.',404);
  res.writeHead(200,{'Content-Type':types[extname(file)]||'application/octet-stream','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff',
    'Content-Security-Policy':"default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'"});
  res.end(req.method==='HEAD'?undefined:readFileSync(file));
}
async function requestBody(req,limit){
  requireThat(Number(req.headers['content-length']||0)<=limit,'Слишком большой запрос.',413);
  const chunks=[];let size=0;
  for await(const part of req){size+=part.length;requireThat(size<=limit,'Слишком большой запрос.',413);chunks.push(part);}
  return Buffer.concat(chunks);
}
export function makeWebServer({agentURL,token,sttURL=process.env.SALDO_STT_URL,localModelTest=false,companies=null}){
  const speech=speechService(localModelTest?undefined:sttURL);
  return http.createServer(async(req,res)=>{
    const send=(code,result)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(result));};
    try{
      const url=new URL(req.url,'http://local');
      const health=url.pathname==='/healthz';
      if(!health&&!url.pathname.startsWith('/api/'))return staticFile(req,res,url);
      requireThat(req.method==='POST'||req.method==='GET','Метод недоступен.',405);
      const local=localAccess(req);
      if(localModelTest)requireThat(local,'Тестовый режим доступен локально.',403);
      if(req.headers.origin&&req.method==='POST')requireThat(new URL(req.headers.origin).host===req.headers.host,'Источник запроса недоступен.',403);
      const company=String(req.headers['x-client-id']??companies?.[0]??'2000000020');
      requireThat(/^\d{1,20}$/.test(company),'Неверный идентификатор компании.');
      if(companies&&!health)requireThat(companies.includes(company),'Нет доступа к компании.',403);
      if(url.pathname==='/api/stt'){
        if(req.method==='GET')return send(200,{enabled:speech.enabled});
        return send(200,await speech.transcribe(req));
      }
      const user=health?'health':browserOwner(req,res);
      const path=health?'/v1/ready':url.pathname.replace(/^\/api\/(v1\/)?/,(_,bank)=>bank?'/v1/bank/':'/v1/')+url.search;
      const attachment={};let body;
      if(req.method==='POST'){
        const upload=url.pathname==='/api/chat/attachment';
        requireThat(upload?req.headers['content-type']==='application/octet-stream':req.headers['content-type']?.startsWith('application/json'),'Неподдерживаемый тип запроса.',415);
        if(upload)for(const h of ['x-request-id','x-session-id','x-file-name'])if(req.headers[h])attachment[h]=req.headers[h];
        body=await requestBody(req,upload?5*1024*1024:64999);
      }
      const reply=await callAgent(await agentURL,token,{method:req.method,path,user,company,local,body,contentType:req.headers['content-type'],attachment});
      const status=reply.statusCode;
      if(health){reply.resume();return send(status===200?200:503,{service:'saldo',ready:status===200});}
      if(url.pathname==='/api/workspace'&&status===200){
        const chunks=[];for await(const part of reply)chunks.push(part);
        const workspace=JSON.parse(Buffer.concat(chunks));
        if(companies)workspace.companies=workspace.companies.filter(c=>companies.includes(String(c.id)));
        return send(200,{...workspace,serverVoice:speech.enabled});
      }
      const headers={'content-type':'application/json; charset=utf-8','cache-control':'no-store'};
      if(reply.headers['server-timing'])headers['server-timing']=reply.headers['server-timing'];
      res.writeHead(status,headers);await pipeline(reply,res);
    }catch(error){
      if(res.headersSent){res.destroy();return;}
      send(error.status||500,{error:error.status?error.message:'Не удалось обработать запрос.'});
    }
  });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const localModelTest=process.env.SALDO_LOCAL_MODEL_TEST==='1';
  const host=localModelTest?'127.0.0.1':process.env.HOST||'127.0.0.1';
  const app=makeWebServer({agentURL:process.env.SALDO_AGENT_URL||'http://127.0.0.1:4318',token:serviceToken(process.env),
    localModelTest,companies:process.env.SALDO_COMPANIES?process.env.SALDO_COMPANIES.split(',').map(s=>s.trim()):null});
  app.listen(Number(process.env.PORT||4317),host,()=>console.log('Saldo · http://'+host+':'+app.address().port));
}
