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
    escape(formatDate(points[0].date)+' — '+formatDate(points.at(-1).date)+' · '+format(min)+' — '+format(max))+'</figcaption></figure>';
}

export function renderComparison(card,{escape,money,formatDate,button,active=false}){
  const c=card.comparison;
  const format=value=>value==null?'нет данных':money(value/100)+' '+c.currency;
  const item=(label,value)=>'<div><dt>'+escape(label)+'</dt><dd>'+escape(format(value))+'</dd></div>';
  const list=c.accountComparisons.map(account=>{
    const recommended=account.accountId===c.recommendedAccount;
    const risk=labels[account.adequacy]??labels.unknown;
    const when=account.deficitDate?' с '+formatDate(account.deficitDate):'';
    const meter=account.availableBalance!=null&&c.requestedAmount>0?
      '<meter min="0" max="'+Math.max(c.requestedAmount,account.availableBalance)+'" value="'+Math.max(0,account.availableBalance)+
      '" aria-label="Доступный остаток относительно суммы покупки"></meter>':'';
    return '<li class="financeAccounts__item'+(recommended?' financeAccounts__item--recommended':'')+'">'+
      '<div class="financeAccounts__head"><strong>Счёт '+escape(mask(account.accountId))+'</strong>'+
      (recommended?'<span class="financeAccounts__badge">Рекомендуемый</span>':'')+'</div><dl>'+
      item('Доступно',account.availableBalance)+(c.requestedAmount>0?item('После покупки',account.afterPurchase):'')+
      item('Минимальный остаток',account.minimumBalance)+
      (account.maximumSpend!=null?item('Дополнительный лимит',account.maximumSpend):'')+
      '</dl><p>'+escape(risk+when)+'</p>'+meter+graph(account.daily,formatDate,format,escape)+'</li>';
  }).join('');
  const amount=c.requestedAmount>0?'<p>'+escape(format(c.requestedAmount)+' · '+formatDate(c.requestedDate))+'</p>':'';
  const actions=active?'<div class="actions">'+
    (c.requestedAmount>0?button('prefill','Изменить сумму','','btn','А если ')+button('prefill','Изменить дату','','btn','Лучше '):'')+
    (c.accountComparisons.length?button('prefill','Выбрать счёт','','btn','Со счёта '):'')+
    (c.recommendedAccount?button('analyze','Почему этот счёт?','trend','btn','Почему именно этот счёт?'):'')+'</div>':'';
  const details=card.rows?.length?'<details><summary>Подробный расчёт</summary><dl>'+card.rows.map(([key,value])=>
    '<div><dt>'+escape(key)+'</dt><dd>'+escape(value)+'</dd></div>').join('')+'</dl></details>':'';
  return '<section class="financeAccounts result" aria-label="Сравнение счетов"><div class="resultTitle"><b>'+escape(card.title)+'</b></div>'+
    amount+'<ul class="financeAccounts__list">'+list+'</ul>'+
    (card.explanation?'<p class="financeAccounts__exp">'+escape(card.explanation)+'</p>':'')+actions+details+'</section>';
}
