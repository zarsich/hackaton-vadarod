import {requireThat} from '../bank.mjs';

const settings={bitrix:'SALDO_BITRIX_WEBHOOK',onec:'SALDO_ERP_FEED',bi:'SALDO_BI_FEED'};
export function configuredSource(key,clientId){
  return Object.hasOwn(settings,key)&&Boolean(process.env[settings[key]+'_'+clientId]?.trim());
}
async function readJSON(url,options){
  const response=await fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(6000)});
  requireThat(response.ok,'Источник вернул ошибку HTTP '+response.status+'.',502);
  const chunks=[];let size=0;
  for await(const chunk of response.body){
    size+=chunk.byteLength;requireThat(size<=300000,'Снимок источника превышает 300 КБ.',413);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
// Endpoints and credentials belong to the selected company and are never accepted from a chat or browser.
export async function fetchSource(key,clientId){
  requireThat(configuredSource(key,clientId),'Для этой компании API источника не настроен.',409);
  try{
    const url=new URL(process.env[settings[key]+'_'+clientId]);
    requireThat(!url.username&&!url.password&&(url.protocol==='https:'||
      (url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname))),'Источник требует HTTPS или loopback.',400);
    if(key!=='bitrix'){
      const token=process.env[settings[key]+'_TOKEN_'+clientId];
      return await readJSON(url,{headers:token?{Authorization:'Bearer '+token}:{}});
    }
    url.pathname=url.pathname.replace(/\/?$/,'/')+'crm.deal.list.json';
    const rows=[];let start=0;
    for(let page=0;page<7;page++){
      const data=await readJSON(url,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({select:['ID','TITLE','STAGE_SEMANTIC_ID','OPPORTUNITY','CURRENCY_ID'],order:{ID:'ASC'},start})});
      requireThat(!data.error&&Array.isArray(data.result),'Bitrix24 не вернул список сделок.',502);
      for(const d of data.result){
        requireThat(d.CURRENCY_ID==='BYN','В выгрузке Bitrix24 есть сделка с другой или неизвестной валютой.');
        rows.push({id:d.ID,name:d.TITLE,stage:({P:'В работе',S:'Закрыта',F:'Проиграна'})[d.STAGE_SEMANTIC_ID],amount:d.OPPORTUNITY});
      }
      requireThat(rows.length<=300,'Превышен лимит в 300 сделок. Используйте ограниченную выгрузку.',413);
      if(data.next==null)return rows;
      requireThat(Number.isSafeInteger(data.next)&&data.next>start,'Неверная страница Bitrix24.',502);
      start=data.next;
    }
    requireThat(false,'Bitrix24 не завершил выдачу снимка.',502);
  }catch(error){
    if(error.status)throw error;
    requireThat(false,'Не удалось получить JSON источника. Проверьте подключение и доступ.',502);
  }
}
