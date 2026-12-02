import { asOf, amounts, money } from '../bank.mjs';
import { add, monthEnd } from './analytics/shared.mjs';
import { analyzeFinancialTurn } from './chat-finance.mjs';
import { parseDateRange } from './chat-dates.mjs';
import { describeAnalysisContent } from './conversation.mjs';
import { runAnalysis } from './saldo-analysis.mjs';
import { parseScenarioLanguage } from './scenario-language.mjs';
import { validatePlan } from './plan.mjs';

export const MAX_AGENT_STEPS=4;
const budgetMs=1500;
const moneyText=(value,currency='BYN')=>money(value/100)+' '+currency;
const schema={type:'object',properties:{},additionalProperties:false};
const expensePeriods={'previous-month':'за прошлый месяц','previous-week':'за прошлую неделю','last-30-days':'за последние 30 дней'};
const expenseSchema={...schema,properties:{period:{type:'string',enum:Object.keys(expensePeriods)}}};
const descriptor=(description,sources,run,parameters=schema)=>({
  description,schema:parameters,sources,readOnly:true,confirmation:false,
  errors:['SOURCE_UNAVAILABLE','INVALID_PARAMETERS','TIME_BUDGET'],
  validate:args=>Object.entries(args).every(([key,value])=>Object.hasOwn(parameters.properties,key)&&
    parameters.properties[key].enum.includes(value)),run,
});

export const readTools=new Map([
  ['document_context',{...descriptor('Локальный текст выбранных документов текущего чата',['attachments'],({documents})=>{
    if(!documents)throw Error('SOURCE_UNAVAILABLE');
    return {data:documents.slice(0,3)};
  }),localOnly:true}],
  ['balances',descriptor('Доступные остатки компании',['bank'],({profile,get})=>{
    const balances=new Map();
    let missing=0;
    for(const id of profile().accounts){
      try{
        const row=get('/api/v1/accounts/'+encodeURIComponent(id)+'/balance');
        const code=row.currency?.alphaCode;
        if(row.clientId!==profile().id||row.accountNumber!==id||!/^[A-Z]{3}$/u.test(code??'')||
            !/^-?\d+(?:\.\d{1,2})?$/u.test(row.balance))throw Error('Invalid balance');
        balances.set(code,add(balances.get(code)??0,amounts(row.balance)));
      }catch{missing++;}
    }
    return {data:{totals:Object.fromEntries(balances),missing},text:balances.size?'Доступно по известным счетам: '+[...balances].map(([code,n])=>moneyText(n,code)).join(', ')+'.'+
      (missing?' Без остатка счетов: '+missing+'.':''):'Подтверждённые доступные остатки пока недоступны.',
      evidence:'Банк: доступные остатки на бизнес-дату '+asOf+'.',partial:missing>0||!balances.size};
  })],
  ['expenses',descriptor('Исполненные расходы за запрошенный период',['bank'],({profile,get,text},{period})=>{
    const explicit=parseDateRange(text,asOf);
    const range=Object.keys(explicit).length||!period?explicit:parseDateRange(expensePeriods[period],asOf);
    if(range.error)return {text:range.error,partial:true};
    const {result}=runAnalysis({get,profile:profile(),name:'analyze_expenses',text:'',expenseRange:range});
    return {data:{period:result.current,currency:result.currency,delta:result.delta},text:describeAnalysisContent('analyze_expenses',result),partial:!result.current.complete,
      gap:'Банк не подтвердил полноту истории расходов за '+result.current.startDate+' — '+result.current.endDate+'.',
      evidence:'Банк: исполненные расходные операции за '+result.current.startDate+' — '+result.current.endDate+'.'};
  },expenseSchema)],
  ['obligations',descriptor('Будущие обязательства с проверкой на дубли',['bank','financial_registries'],({projection})=>{
    const r=projection();
    const known=r.workspaceSources?.obligations.filter(row=>row.direction==='out')??[];
    const total=add(...known.map(row=>row.amount));
    const sources=[...new Set(known.map(row=>row.sourceTitle))];
    return {data:{amount:total,currency:r.currency,count:known.length,endDate:r.endDate},text:known.length?'До конца периода учтено обязательств на '+moneyText(total,r.currency)+'.':
      'Подтверждённых обязательств в доступных источниках за этот период не найдено.',
      evidence:sources.length?'Обязательства: '+sources.join(', ')+'.':undefined,
      gap:[!r.inputCoverage.futureObligationsComplete&&'Нет подтверждения, что реестр обязательств содержит все предстоящие платежи до '+r.endDate+'.',
        r.workspaceSources?.excluded&&'Исключено неполных строк: '+r.workspaceSources.excluded+'.',
        r.workspaceSources?.warnings?.length&&'Есть расхождения при сверке обязательств.'].filter(Boolean).join(' '),
      partial:!r.inputCoverage.futureObligationsComplete||Boolean(r.workspaceSources?.excluded||r.workspaceSources?.warnings.length)};
  })],
  ['cashflow_risk',descriptor('Дневной прогноз и риск дефицита',['bank','financial_registries'],({projection})=>{
    const r=projection(),summary=r.aggregate;
    if(!summary)return {text:'Недостаточно подтверждённых остатков для оценки общего дефицита.',partial:true};
    return {data:{endDate:r.endDate,currency:r.currency,final:summary.final,minimum:summary.minimum,gapDate:summary.gapDate},
      text:'К '+r.endDate+' расчётный остаток — '+moneyText(summary.final,r.currency)+
      '. Минимальный дневной остаток — '+moneyText(summary.minimum,r.currency)+'.'+
      (summary.gapDate?' Возможен кассовый разрыв с '+summary.gapDate+'.':' По учтённым операциям общего разрыва нет.'),
      evidence:'Дневной прогноз до '+r.endDate+' по доступным остаткам, истории и известным обязательствам.',
      partial:r.missingData.length>0};
  })],
  ['sources',descriptor('Список подключённых бизнес-источников',['workspace'],({state})=>{
    const titles=state.views.filter(view=>['onec','bitrix','bi'].includes(view.source)||
      view.template==='calendar'||Object.hasOwn(state.financialRegistries??{},view.id)).map(view=>view.title);
    return {text:titles.length?'Подключены: '+titles.join(', ')+'.':'Из банковских источников доступны остатки и история. Дополнительные реестры пока не подключены.',
      evidence:'Перечень источников текущего рабочего пространства.'};
  })],
  ['workspace_tables',descriptor('Названия и схемы рабочих таблиц',['workspace'],({state})=>{
    const tables=state.views.slice(0,8).map(({title,columns})=>({title,columns}));
    return {data:{tables},text:tables.length?'Доступные таблицы и представления: '+tables.map(view=>view.title).join(', ')+'.':
      'В рабочем пространстве пока нет таблиц.',
      evidence:'Схемы и названия таблиц текущей компании.',partial:state.views.length>8};
  })],
  ['recurring',descriptor('Регулярные операции по банковской истории',['bank'],({profile,get})=>{
    const {result}=runAnalysis({get,profile:profile(),name:'detect_recurring_payments',text:''});
    return {text:result.length?'В доступной истории найдено регулярных последовательностей: '+result.length+'.':
      'В доступной истории устойчивых повторений не найдено.',
      evidence:'Повторяемость оценивалась по исполненным банковским документам.'};
  })],
]);

export function localReadPlan(text,intent){
  if(intent==='sources')return [{tool:'sources',args:{}}];
  if(intent==='overview')return ['balances','obligations','cashflow_risk'].map(tool=>({tool,args:{}}));
  if(/переведи|перечисли|заплати|подтверди|удали|отмени|создай|подключи/u.test(text))return null;
  const requested=[
    ['balances',/остат|баланс/u],['expenses',/расход|потрат/u],
    ['obligations',/обязательств|предстоящ.{0,12}платеж/u],['cashflow_risk',/риски|разрыв|дефицит/u],
  ].filter(([,pattern])=>pattern.test(text));
  return requested.length>1&&/проанализир|оцени|разбер|проверь|сопостав|сравни/u.test(text)?
    requested.map(([tool])=>({tool,args:{}})):null;
}

export function runReadPlan(plan,{ctx,text,get,root,documents}){
  plan=validatePlan(plan,readTools,MAX_AGENT_STEPS);
  if(!plan)return [];
  const started=performance.now();
  const responses=[],cache=new Map();
  function read(path){
    if(performance.now()-started>budgetMs)throw Error('TIME_BUDGET');
    if(!cache.has(path)){
      try{cache.set(path,{value:get(path)});}
      catch(error){cache.set(path,{error});}
    }
    const item=cache.get(path);
    if(item.error)throw item.error;
    return item.value;
  }
  let forecast;
  const projection=()=>forecast??=analyzeFinancialTurn(read,root,{
    date:asOf,endDate:parseScenarioLanguage(text,{asOf}).endDate??monthEnd(asOf),
    currency:'BYN',showProjection:true,query:'compare',
  },ctx.state);
  const scope={get:read,root,text,profile:()=>read(root),projection,state:ctx.state,documents};
  for(const {tool,args} of plan){
    if(performance.now()-started>budgetMs){
      responses.push({tool,error:'TIME_BUDGET',partial:true});break;
    }
    try{responses.push({tool,...readTools.get(tool).run(scope,args)});}
    catch{responses.push({tool,error:'SOURCE_UNAVAILABLE',partial:true});}
  }
  return responses;
}
