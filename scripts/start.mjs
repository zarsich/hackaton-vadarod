// Local all-in-one command. Both application components run as independently restartable services in Compose.
import {fork} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const root=new URL('../',import.meta.url);
const token=process.env.SALDO_AGENT_TOKEN||randomBytes(32).toString('hex');
const children=new Set();
let stopping=false;
function stop(code){
  if(stopping)return;
  stopping=true;process.exitCode=code;
  for(const child of children)child.kill('SIGTERM');
}
function start(file,env){
  const child=fork(fileURLToPath(new URL(file,root)),[],{env,execArgv:[],stdio:['inherit','inherit','inherit','ipc']});
  children.add(child);
  child.on('error',error=>{console.error(error.message);stop(1);});
  child.on('exit',(code,signal)=>{children.delete(child);stop(code??(signal?1:0));});
  return child;
}
process.on('SIGINT',()=>stop(0));process.on('SIGTERM',()=>stop(0));
const agent=start('agent-service.mjs',{...process.env,SALDO_AGENT_TOKEN:token,AGENT_HOST:'127.0.0.1',AGENT_PORT:'0'});
agent.once('message',({port})=>{
  if(stopping)return;
  // The host receives its service key and presentation settings only.
  const env={PATH:process.env.PATH,SALDO_AGENT_TOKEN:token,SALDO_AGENT_URL:'http://127.0.0.1:'+port};
  for(const key of ['HOST','PORT','SALDO_STT_URL','SALDO_COMPANIES'])if(process.env[key])env[key]=process.env[key];
  if(process.env.SALDO_PROVIDER==='openai-compatible'&&process.env.SALDO_LOCAL_MODEL_TEST==='1')env.SALDO_LOCAL_MODEL_TEST='1';
  start('server.mjs',env);
});
