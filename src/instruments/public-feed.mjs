import https from 'node:https';
import {lookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {requireThat} from '../../bank.mjs';

// Interactive connections use a public IPv4 address selected once for this TLS request.
// Explicitly configured company origins may instead use internal DNS through the fixed-origin adapter.
export function publicIPv4(address){
  if(isIP(address)!==4)return false;
  const [a,b,c]=address.split('.').map(Number);
  return !(a===0||a===10||a===127||a>=224||(a===100&&b>=64&&b<=127)||
    (a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&(b===168||b===0||b===88&&c===99))||
    (a===198&&(b===18||b===19||b===51&&c===100))||(a===203&&b===0&&c===113));
}
export async function readPublicFeed(url,headers){
  requireThat(url.protocol==='https:'&&!url.port&&!url.username&&!url.password&&!isIP(url.hostname)&&url.hostname.includes('.')&&
    !/\.(?:local|localhost|internal|test|invalid)$/i.test(url.hostname),'Укажите публичное доменное имя HTTPS на стандартном порту.');
  const signal=AbortSignal.timeout(6000);
  let stop;
  try{
    const timeout=new Promise((_,reject)=>{stop=()=>reject(new Error('timeout'));signal.addEventListener('abort',stop,{once:true});});
    const addresses=await Promise.race([lookup(url.hostname,{all:true,family:4}),timeout]);
    requireThat(addresses.length&&addresses.every(a=>publicIPv4(a.address)),'Для внутреннего адреса нужно разрешение администратора.',403);
    const bytes=await new Promise((resolve,reject)=>{
      const req=https.get(url,{headers,signal,agent:false,family:4,autoSelectFamily:false,
        lookup:(_hostname,options,done)=>options.all?done(null,[addresses[0]]):done(null,addresses[0].address,4)},res=>{
        if(res.statusCode!==200){res.destroy();reject(new Error('source HTTP error'));return;}
        const chunks=[];let size=0;
        res.on('data',chunk=>{
          size+=chunk.length;
          if(size>1500000){res.destroy();reject(new Error('response too large'));return;}
          chunks.push(chunk);
        });
        res.on('end',()=>resolve(Buffer.concat(chunks)));res.on('error',reject);res.on('aborted',()=>reject(new Error('aborted')));
      });
      req.on('error',reject);
    });
    return JSON.parse(bytes.toString('utf8'));
  }catch(err){if(err.status)throw err;requireThat(false,'Не удалось прочитать JSON с подтверждённого адреса.',502);}
  finally{if(stop)signal.removeEventListener('abort',stop);}
}
