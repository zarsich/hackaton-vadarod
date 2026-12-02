import {ollamaURL} from './ollama.mjs';
import {modelStatus} from '../chat-model.mjs';

// The cloud designer can see public UI concepts and opaque schema handles only.
const concepts=[
  ['bookings',/запис|брони|расписан|booking|appointment|schedule/i],['staff',/мастер|сотрудник|staff|employee/i],
  ['status',/статус|стади|этап|status|stage/i],['time',/врем|начало|time/i],['date',/дат[аеыу]|date/i],
  ['service',/услуг|service/i],['duration',/минут|длительн|minute|duration/i],['amount',/сумм|выручк|amount|revenue/i],
  ['currency',/валют|currency/i],['balance',/баланс|остат|balance/i],['payments',/платеж|платёж|оплат|payment/i],
  ['quantity',/количеств|quantity/i],['inventory',/материал|склад|stock|material/i],['location',/зон[аеыу]|location|zone/i],
  ['table',/таблиц|список|table|list/i],['bar chart',/диаграм|график|chart|graph/i],['group by',/^(по|by)$|группиров|сгруппир|group/i],
  ['day',/дн[яе]|день|day/i],['today',/сегодня|today/i],['tomorrow',/завтра|tomorrow/i],['week',/недел|week/i],
  ['total',/итог|общая|общее|total|sum/i],['mean',/средн|mean|average/i],['count',/сколько|count/i],
  ['successful',/успешн|succeed/i],['filter',/только|фильтр|where|only|filter/i],['also',/ниже|также|отдельн|also/i]
];
const words=s=>String(s).toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(w=>w.length>=2);
const concept=w=>concepts.find(([,re])=>re.test(w))?.[0];
export function privateDesignInput(contract,task){
  const handles=new Map(),resources=contract.resources.map((r,i)=>{
    const fields=r.fields.map((f,j)=>{
      const key='F'+i+'_'+j;
      for(const token of words(f.key+' '+f.label))handles.set(token,key);
      return {key,type:f.type,role:words(f.label+' '+f.key).map(concept).filter(Boolean)[0]??f.type};
    });
    return {id:'R'+i,title:words(r.title).map(concept).filter(Boolean).join(' ')||'records',fields};
  });
  const instructions=words(task).map(w=>[handles.get(w),concept(w)].filter(Boolean).join(' ')).filter(Boolean).join(' ');
  return {resources,instructions,decode(p){
    const idx=resources.findIndex(r=>r.id===p.resource);
    if(idx<0)throw Error('Unknown resource');
    const original=contract.resources[idx];
    function field(key){if(key==null)return null;const n=resources[idx].fields.findIndex(f=>f.key===key);if(n<0)throw Error('Unknown field');return original.fields[n].key;}
    return {...p,resource:original.id,columns:p.columns.map(field),sum:field(p.sum),groupBy:field(p.groupBy),filter:null};
  }};
}
export async function designCompletion({model,local,messages,schema,maxTokens}){
  if(local){
    const res=await fetch(ollamaURL('/api/chat'),{method:'POST',redirect:'error',signal:AbortSignal.timeout(45000),
      headers:{'Content-Type':'application/json'},body:JSON.stringify({model,stream:false,format:schema,keep_alive:'15m',options:{temperature:0,num_predict:maxTokens},messages})});
    if(!res.ok)throw Error('Local model unavailable');
    return JSON.parse((await res.json()).message.content);
  }
  if(!modelStatus().configured)throw Error('Remote model disabled');
  const res=await fetch('https://api.deepseek.com/chat/completions',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+process.env.DEEPSEEK_API_KEY},
    body:JSON.stringify({model,stream:false,max_tokens:maxTokens,temperature:0,thinking:{type:'disabled'},response_format:{type:'json_object'},
      messages:[...messages,{role:'user',content:'Return JSON following this schema: '+JSON.stringify(schema)}]})});
  if(!res.ok)throw Error('Model unavailable');
  return JSON.parse((await res.json()).choices[0].message.content);
}
