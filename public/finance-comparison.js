import {financeText} from './finance-format.js';

const mask=id=>'••'+String(id).slice(-4);
const labels={sufficient:'По учтённым операциям хватает',insufficient:'Недостаточно доступных средств',
  'cash-gap':'Ожидается дефицит',unknown:'Данных недостаточно'};

function graph(points,formatDate,format,escape){
  if(points?.length<2||!points?.every(point=>Number.isSafeInteger(point.balance)))return '';
  const min=Math.min(...points.map(point=>point.balance)),max=Math.max(...points.map(point=>point.balance));
  const coords=points.map((point,i)=>[(200*i/(points.length-1)).toFixed(2),
    (max===min?22:5+(max-point.balance)*34/(max-min)).toFixed(2)].join(',')).join(' ');
  return '<figure class="financeAccounts__graph"><svg viewBox="0 0 200 44" role="img" aria-label="Расчётный остаток по дням">'+
    '<polyline points="'+coords+'" fill="none" stroke="currentColor" stroke-width="2"/></svg><figcaption>'+
    financeText(formatDate(points[0].date)+' — '+formatDate(points.at(-1).date)+' · '+format(min)+' — '+format(max),escape)+'</figcaption></figure>';
}

function renderAccounts(card,{escape,money,formatDate,button,active=false}){
  const c=card.comparison;
  const showingLimit=Object.hasOwn(c,'reserve');
  const recommendedAccount=showingLimit?c.limitAccount:c.recommendedAccount;
  const format=value=>value==null?'—':money(value/100)+' '+c.currency;
  const item=(label,value)=>'<div><dt>'+escape(label)+'</dt><dd>'+financeText(format(value),escape)+'</dd></div>';
  const requested=Number.isSafeInteger(c.requestedAmount)&&c.requestedAmount>0?c.requestedAmount:0;
  const maximum=c.accountComparisons.reduce((max,{availableBalance})=>
    Number.isSafeInteger(availableBalance)?Math.max(max,availableBalance):max,Math.max(1,requested));
  const marker=requested?'<span class="financeAccounts__threshold" aria-hidden="true"></span>':'';
  const scale=requested?' style="--purchase-threshold:'+(100*(requested/maximum))+'%"':'';
  const list=c.accountComparisons.map(account=>{
     const recommended=account.accountId===recommendedAccount;
    const risk=labels[account.adequacy]??labels.unknown;
    const when=account.deficitDate?' с '+formatDate(account.deficitDate):'';
    const meter=Number.isSafeInteger(account.availableBalance)?
      '<div class="financeAccounts__meter">'+marker+
      '<meter min="0" max="'+maximum+'" value="'+Math.max(0,account.availableBalance)+
      '" aria-label="Доступный остаток" aria-valuetext="'+escape(format(account.availableBalance)+
        (requested?' при сумме покупки '+format(requested):''))+'"></meter></div>':'';
    return '<li class="financeAccounts__item'+(recommended?' financeAccounts__item--recommended':'')+'">'+
      '<div class="financeAccounts__head"><strong>Счёт '+escape(mask(account.accountId))+'</strong>'+
      (recommended?'<span class="financeAccounts__badge">Рекомендуемый</span>':'')+'</div><dl>'+
      item('Доступно',account.availableBalance)+(c.requestedAmount>0?item('После покупки',account.afterPurchase):'')+
      item('Минимальный остаток',account.minimumBalance)+
       (showingLimit||account.maximumSpend!=null?item(requested?'Дополнительный лимит':'Лимит расходов',account.maximumSpend):'')+
      '</dl><p>'+escape(risk+when)+'</p>'+meter+graph(account.daily,formatDate,format,escape)+'</li>';
  }).join('');
  const amount=requested?'<p>'+financeText(format(requested)+' · '+formatDate(c.requestedDate),escape)+'</p>':'';
  const legend=requested&&c.accountComparisons.some(account=>Number.isSafeInteger(account.availableBalance))?
    '<p class="financeAccounts__exp">Черта на шкале отмечает сумму покупки.</p>':'';
  const actions=active?'<div class="actions">'+
    (c.requestedAmount>0?button('prefill','Изменить сумму','','btn','А если ')+button('prefill','Изменить дату','','btn','Лучше '):'')+
    (c.accountComparisons.length?button('prefill','Выбрать счёт','','btn','Со счёта '):'')+
    (requested&&!showingLimit&&c.accountComparisons.length>1?button('analyze','Другой счёт','','btn','А если другим счётом?'):'')+
    (requested&&!showingLimit?button('analyze','Сравнить с прогнозом без покупки','','btn','Сравни оба варианта'):'')+
     (recommendedAccount?button('analyze','Почему этот счёт?','trend','btn','Почему именно этот счёт?'):'')+'</div>':'';
  const details=card.rows?.length?'<details><summary>Подробный расчёт</summary><dl>'+card.rows.map(([key,value])=>
    '<div><dt>'+escape(key)+'</dt><dd>'+financeText(value,escape)+'</dd></div>').join('')+'</dl></details>':'';
  return '<section class="financeAccounts result" aria-label="Сравнение счетов"><div class="resultTitle"><b>'+escape(card.title)+'</b></div>'+
     amount+(showingLimit?'<p>'+financeText('Резерв после расхода: '+format(c.reserve),escape)+'</p>':'')+
    legend+(c.evidence?.asOf?'<p class="financeAccounts__exp">Бизнес-дата '+escape(formatDate(c.evidence.asOf))+'</p>':'')+
    '<ul class="financeAccounts__list"'+scale+'>'+list+'</ul>'+
    (card.explanation?'<p class="financeAccounts__exp">'+escape(card.explanation)+'</p>':'')+actions+details+'</section>';
}

export function renderComparison(card,options){
  const {escape,money,formatDate}=options;
  const c=card.comparison;
  const format=value=>value==null?'—':money(value/100)+'\u00a0'+c.currency;
  const item=(label,value)=>'<div><dt>'+escape(label)+'</dt><dd>'+escape(format(value))+'</dd></div>';
  if(card.projection?.variant==='baseline'){
    const control=options.active&&c.requestedAmount>0?options.button('analyze','Сравнить оба варианта','','btn','Сравни оба варианта'):'';
    return '<section class="financeAccounts result" aria-label="Прогноз без покупки"><strong>Прогноз без покупки</strong><dl>'+
      '<div><dt>'+escape(formatDate(c.endDate))+'</dt><dd>'+financeText(format(card.projection.baseline),escape)+'</dd></div></dl>'+
      (card.explanation?'<p class="financeAccounts__exp">'+escape(card.explanation)+'</p>':'')+control+'</section>';
  }
  const overall=c.aggregate;
  const combined=overall?'<div class="financeAccounts__item"><strong>Общая ликвидность</strong><dl>'+
    item('Обязательства',overall.scheduledOut)+item('Подтверждённые в реестре поступления',overall.scheduledIn)+
    (overall.crmScenarioIn?item('Потенциальная выручка CRM',overall.crmScenarioIn)+item('Остаток без CRM',overall.baselineFinal):'')+
    item('Остаток к концу периода',overall.final)+item('Минимальный остаток',overall.minimum)+'</dl>'+
    graph(overall.daily,formatDate,format,escape)+'</div>':'';
  const sources=c.workspaceSources?.sources?.length?'<details><summary>Источники прогноза</summary><ul><li>Банк · доступные остатки и исполненные документы</li>'+
    c.workspaceSources.sources.map(source=>'<li>'+escape(source.title+
      (source.origin==='demo'?' · демо':source.origin==='file'?' · файл':source.origin==='api'?' · API':' · реестр')+
      (source.stamp?' · '+formatDate(source.stamp.slice(0,10)):''))+'</li>').join('')+'</ul></details>':'';
  const comparison=card.projection?.variant==='both'?'<section class="financeAccounts result" aria-label="Два варианта прогноза"><dl>'+
    '<div><dt>Без покупки</dt><dd>'+financeText(format(card.projection.baseline),escape)+'</dd></div>'+
    '<div><dt>С покупкой</dt><dd>'+financeText(format(card.projection.active),escape)+'</dd></div></dl></section>':'';
  return comparison+renderAccounts(card,options)+(combined||sources?
    '<section class="financeAccounts result" aria-label="Общий финансовый прогноз">'+combined+sources+'</section>':'');
}
