import {createHash,timingSafeEqual,randomBytes,randomUUID} from 'node:crypto';
import {linkSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {requireThat} from '../errors.mjs';

export function serviceToken(env,create=false){
  if(env.SALDO_AGENT_TOKEN)return checkToken(env.SALDO_AGENT_TOKEN);
  const path=env.SALDO_AGENT_TOKEN_FILE;
  if(!path)throw Error('Set SALDO_AGENT_TOKEN or SALDO_AGENT_TOKEN_FILE for the service connection.');
  try{return checkToken(readFileSync(path,'utf8').trim());}catch(e){if(!create||e.code!=='ENOENT')throw e;}
  // Atomically provision the credential even when two agent instances start together.
  const tmp=path+'.'+randomUUID();
  writeFileSync(tmp,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});
  try{linkSync(tmp,path);}catch(e){if(e.code!=='EEXIST')throw e;}finally{unlinkSync(tmp);}
  return checkToken(readFileSync(path,'utf8').trim());
}
function checkToken(token){
  if(typeof token!=='string'||!/^\S{32,512}$/.test(token))throw Error('Agent service tokens must contain 32–512 non-space characters.');
  return token;
}
const digest=token=>createHash('sha256').update(token).digest();
export function hostDirectory(token,hosts=[]){
  const entries=[{id:'saldo',token,allowLive:true},...hosts];
  const seen=new Set(),credentials=new Set();
  return entries.map(h=>{
    if(typeof h.id!=='string'||!/^[a-z][a-z0-9_-]{0,62}$/.test(h.id)||seen.has(h.id)||credentials.has(h.token))throw Error('Duplicate or invalid agent host.');
    if(h.id!=='saldo'&&(!Array.isArray(h.companies)||!h.companies.length||!h.companies.every(c=>/^\d{1,20}$/.test(String(c)))))throw Error('Specify allowed companies for each additional host.');
    seen.add(h.id);credentials.add(h.token);
    return {id:h.id,hash:digest(checkToken(h.token)),companies:h.companies?.map(String),allowLive:h.allowLive===true};
  });
}
export function identifyHost(req,hosts){
  const bearer=/^Bearer (\S{32,512})$/.exec(req.headers.authorization??'');
  requireThat(bearer,'Требуется ключ сервиса.',401);
  const hash=digest(bearer[1]),host=hosts.find(h=>timingSafeEqual(hash,h.hash));
  requireThat(host,'Неверный ключ сервиса.',401);
  const user=req.headers['x-agent-user'],company=req.headers['x-agent-company'];
  requireThat(typeof user==='string'&&/^[\w.@-]{1,128}$/.test(user)&&typeof company==='string'&&/^\d{1,20}$/.test(company),'Укажите пользователя и компанию.');
  requireThat(!host.companies||host.companies.includes(company),'Нет доступа к компании.',403);
  return {host,user,company,allowLive:host.allowLive&&req.headers['x-agent-live']==='1',local:req.headers['x-agent-local']==='1'};
}
