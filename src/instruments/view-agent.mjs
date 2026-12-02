// The chat agent can publish persistent screens through the same validated runtime as the editor.
import {activeModel,instrumentIntent} from './planner.mjs';
import {designCompletion} from './model-driver.mjs';
import {providers} from './contracts.mjs';

const norm=t=>String(t||'').toLowerCase().replace(/ё/g,'е');
const creation=/созда[йть]|сдела[йть]|собер[иу]|постро[йи]|построй|добавь|заведи|create|build|make|generate|design/i;
const wish=/хочу (?:кажд\S*\s+\S+\s+)?(?:видеть|смотреть|отслеживать)|хотелось бы видеть|каждое утро|would like|each morning|мне нужен|нужна (?:панель|страница)|мне нужно видеть|i want|i need|we use|мы используем|мы пользуемся/i;
const surface=/экран|панел|виджет|дашборд|страниц|график|dashboard|screen|chart|\bview\b/i;
const edit=/^(?:теперь |а теперь |а )?(?:измени|переделай|обнови дизайн|сгруппируй|замени|оставь|переименуй|убери|добавь|вместо|сделай|покажи только|change|update|group by|rename|remove|instead|add |make it)/i;

export function discoverViewTask(text,{connections,views,previous,focused}){
  const s=norm(text),mentioned=instrumentIntent(text);
  if(/^(?:не |don't |do not |почему|объясни|why|как (?:создать|сделать)|how (?:to|do i))/i.test(s))return null;
  const namedViews=views.filter(v=>s.includes(norm(v.plan.title)));
  const target=focused??(namedViews.length===1?namedViews[0]:previous);
  const changing=!!target&&(focused||edit.test(s))&&!/(?:новый|другой|отдельный|another|new)\s+(?:экран|виджет|dashboard|screen|view)/iu.test(s)&&
    (!mentioned||target.providerName===providers[mentioned]?.name);
  const available=connections.filter(c=>c.provider===mentioned||s.includes(norm(c.contract.name)));
  const create=(creation.test(s)||wish.test(s))&&(surface.test(s)||!!mentioned||available.length>0);
  if(!changing&&!create)return null;
  if(changing)return {op:'update',viewId:target.id};
  const wantsLive=/(?:настоящ|реальн|боев|тестов\S*\s+(?:магазин|филиал)|мой аккаунт|live account)/i.test(s);
  if(wantsLive&&mentioned){
    const live=available.filter(c=>c.mode==='live');
    if(live.length===1)return {op:'create',connectionId:live[0].id};
    return live.length?{question:'Выберите подключённый аккаунт.',choices:live}:{setup:mentioned};
  }
  if(mentioned&&/демо|demo/iu.test(s)){
    const demo=available.filter(c=>c.mode==='demo');
    if(demo.length===1)return {op:'create',connectionId:demo[0].id};
    if(mentioned!=='custom')return {op:'create',provider:mentioned,mode:'demo'};
  }

  if(available.length===1)return {op:'create',connectionId:available[0].id};
  if(available.length>1)return {question:'Нашёл несколько подходящих подключений. Выберите нужное.',choices:available};
  if(mentioned==='custom'||/openapi|swagger/i.test(s))return {setup:'custom'};
  if(mentioned)return {op:'create',provider:mentioned,mode:'demo'};
  // Match vocabulary from installed contracts, including resources from a newly imported API.
  const candidates=connections.filter(c=>c.contract.resources.some(r=>[r.title,...r.fields.map(f=>f.label)].some(label=>{
    const word=norm(label).split(/\s/)[0];return word.length>=4&&s.includes(word.slice(0,Math.max(4,word.length-2)));
  })));
  if(candidates.length===1)return {op:'create',connectionId:candidates[0].id};
  if(candidates.length>1)return {question:'Для какого источника нужен экран?',choices:candidates};
  if(connections.length===1)return {op:'create',connectionId:connections[0].id};
  return {question:'Из какого сервиса взять данные для представления?',choices:connections};
}

export function amendBrief(old,text){
  let base=old;
  const swaps=[
    [/сегодня|завтра|вчера|недел|месяц|today|tomorrow|week|yesterday/i,/сегодня|завтра|вчера|(?:на |за )?(?:прошлую |последнюю )?недел[а-я]*|за месяц|today|tomorrow|yesterday|(?:last |past )?week/giu],
    [/по (?:мастер|сотрудник|статус|дн|дат|валют)|группир|group by|grouped by/i,/(?:сгруппируй |группировка )?(?:по|by)\s+[\p{L}_-]+/giu],
    [/колонки\s*:|поля\s*:|columns\s*:/i,/(?:колонки|поля|columns)\s*:[^;]+/giu],
    [/назови|переименуй|name it|rename/i,/(?:назови|переименуй в|name it)\s*[«"][^»"]+[»"]/giu],
    [/где |where /i,/(?:где|where)\s+[^;]+/giu]
  ];
  for(const [condition,remove] of swaps)if(condition.test(text))base=base.replace(remove,'');
  if(/без переноса|убери.*перенос|remove.*reschedul|без кнопок/i.test(text))base=base.replace(/с (?:возможностью )?перенос[а-я]*|reschedul[a-z]*/giu,'');
  if(/в (?:виде )?таблиц|вместо графика|без графика|as a table/i.test(text))base=base.replace(/график|диаграмм[а-я]*|bar chart/giu,'');
  return (base+'; '+text).slice(-1200);
}


// Let a local model resolve informal owner requests that the fast dispatch path could not place.
// This operation can only propose a UI change against an owner-scoped connection.
export async function interpretViewTask(text,discovery){
  const precise=discoverViewTask(text,discovery);
  if(precise&&!precise.question)return precise;
  const s=norm(text);
  if(!precise&&!surface.test(s)&&!wish.test(s)&&!/(?:хотелось бы|хочу отслеживать|i would like|i want to track|keep track)/iu.test(s))return null;
  if(/^(?:почему|объясни|как |можно ли|не |how to|can i|why |don't )/iu.test(s))return precise;
  const model=await activeModel();
  if(!model)return precise;
  const choices=discovery.connections;
  if(!choices.length)return precise??{question:'Из какого сервиса взять данные для представления?',choices:[]};
  const schema={type:'object',properties:{tool:{type:'string',enum:['create_view','revise_view','ask_source','answer_normally']},
    source:{type:'string',enum:choices.map((_,i)=>String(i))}},required:['tool','source']};
  try{
    const decision=await designCompletion({model,local:true,schema,maxTokens:90,messages:[
      {role:'system',content:'Choose a tool for the owner. Create a persistent view if the user requests a new interface, chart, tracker or a screen for recurring work. For a one-time factual question use answer_normally. If the necessary source is absent or ambiguous, ask_source. Never initiate payments. Use revise_view only for an existing screen.'},
      {role:'user',content:JSON.stringify({task:text,currentView:discovery.previous?.plan.title,
        sources:choices.map((c,i)=>({source:String(i),service:c.contract.name,resources:c.contract.resources.map(r=>r.title)}))})}
    ]});
    if(decision.tool==='revise_view'&&discovery.previous)return {op:'update',viewId:discovery.previous.id};
    if(decision.tool==='create_view'&&choices[decision.source])return {op:'create',connectionId:choices[decision.source].id};
    if(decision.tool==='ask_source')return {question:'Из какого источника взять данные?',choices};
  }catch{/* Still let the chat ask a specific clarification if the model is unavailable. */}
  return precise;
}
