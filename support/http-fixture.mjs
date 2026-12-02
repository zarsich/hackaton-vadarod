// Exercise existing browser API tests through both HTTP listeners, with an isolated agent per test.
import {randomBytes} from 'node:crypto';
import {makeAgentServer} from '../agent-service.mjs';
import {makeWebServer} from '../server.mjs';
export function makeServer(dbPath){
  const token=randomBytes(32).toString('hex');
  const agent=makeAgentServer({token,dbPath});
  const agentURL=new Promise((ok,fail)=>agent.once('error',fail).listen(0,'127.0.0.1',()=>ok('http://127.0.0.1:'+agent.address().port)));
  const web=makeWebServer({token,agentURL,localModelTest:process.env.SALDO_LOCAL_MODEL_TEST==='1'});
  web.once('close',()=>agent.close());return web;
}
