const shortDate=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long',timeZone:'UTC'});
const fullDate=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long',year:'numeric',timeZone:'UTC'});

export function formatDisplayDate(iso,{year=false}={}){
  if(typeof iso!=='string'||!/^\d{4}-\d{2}-\d{2}$/u.test(iso))return '';
  const date=new Date(iso+'T00:00:00Z');
  if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==iso)return '';
  return (year?fullDate:shortDate).format(date).replace(/\sг\.$/u,' года');
}
const mask=id=>'••'+String(id).slice(-4);

export function financialNarrative(scenario,result,format){
  const accounts=result.accountComparisons;
  const preferred=accounts.find(row=>row.accountId===result.recommendedAccount&&row.adequacy==='sufficient'&&
    row.hasGap===false&&Number.isSafeInteger(row.availableBalance));
  const alternatives=accounts.filter(row=>row!==preferred);
  const date=formatDisplayDate(result.requestedDate,{year:result.requestedDate?.slice(0,4)!==scenario.endDate?.slice(0,4)});
  const modeled=accounts.filter(row=>Number.isSafeInteger(row.baselineCashflows));
  const noOtherFlows=modeled.length>0&&modeled.every(row=>row.baselineCashflows===0);
  const partial=result.missingData.length>0;
  const caveat=[
    noOtherFlows&&'В расчёте нет других денежных потоков: перенос даты в этом периоде может не изменить остаток.',
    partial&&'Данные о денежных потоках неполные. Новые обязательства или поступления могут изменить расчёт.',
  ].filter(Boolean).join(' ');
  const sources='Источники — подтверждённые остатки и доступная история исполненных документов.';
  const includeCaveat=text=>[text,caveat].filter(Boolean).join(' ');
  if(scenario.query==='gap'){
    const gaps=accounts.filter(row=>row.deficitDate).sort((a,b)=>a.deficitDate.localeCompare(b.deficitDate));
    const first=gaps[0];
    const reason=first?
      'Первый расчётный дефицит — '+formatDisplayDate(first.deficitDate)+' на счёте '+mask(first.accountId)+', до '+format(first.deficitAmount)+'.':
      accounts.some(row=>row.hasGap===false)?'На счетах с доступным расчётом дефицит по учтённым операциям не ожидается.':'Данных для расчёта кассового разрыва пока недостаточно.';
    return {content:includeCaveat(reason),why:includeCaveat(reason+' '+sources),caveat};
  }
  if(scenario.query==='maximum'){
    const values=accounts.filter(row=>row.maximumSpend!=null).sort((a,b)=>b.maximumSpend-a.maximumSpend);
    const highest=values[0];
    const limit=highest?'По расчёту дополнительный лимит — до '+format(highest.maximumSpend)+' со счёта '+mask(highest.accountId)+'.':
      'Дополнительный лимит пока нельзя оценить по доступным данным.';
    return {content:includeCaveat(limit),why:includeCaveat(limit+' Лимит учитывает доступные средства и минимальный остаток до конца периода. '+sources),caveat};
  }

  let message,why;
  if(!preferred){
    const negative=accounts.length>0&&accounts.every(row=>['insufficient','cash-gap'].includes(row.adequacy));
    message=result.requestedAmount&&negative?'По имеющимся данным подходящего счёта для покупки за '+format(result.requestedAmount)+' нет.':
      'Пока недостаточно подтверждённых данных, чтобы рекомендовать счёт.';
    const insufficient=accounts.filter(row=>row.adequacy==='insufficient').length;
    const gaps=accounts.filter(row=>row.adequacy==='cash-gap').length;
    why=[insufficient?'На '+insufficient+' сч. не хватает доступных средств.':'',gaps?'На '+gaps+' сч. прогнозируется дефицит.':'',sources].filter(Boolean).join(' ');
  }else{
    const account=mask(preferred.accountId);
    message=result.requestedAmount>0?
      'По текущим данным покупка за '+format(result.requestedAmount)+(date?' '+date:'')+' возможна. Подходит счёт '+account+'. '+
        (preferred.afterPurchase==null?'':'После покупки на нём останется около '+format(preferred.afterPurchase)+'.'):
      'По учтённым операциям на счёте '+account+' ожидается запас до '+formatDisplayDate(result.endDate)+'.';
    const highest=scenario.accountStrategy==='highest';
    const metric=highest?'availableBalance':'minimumBalance';
    const rival=alternatives.filter(row=>row.adequacy==='sufficient'&&Number.isSafeInteger(row[metric]))
      .sort((a,b)=>b[metric]-a[metric])[0];
    const weak=alternatives.find(row=>row.adequacy==='cash-gap'||row.adequacy==='insufficient');
    const difference=rival&&preferred[metric]-rival[metric];
    const comparison=difference>0?
      'У '+account+' '+(highest?'доступно':'прогнозный запас')+' на '+format(difference)+' больше, чем у '+mask(rival.accountId)+'.':
      rival?'У '+mask(rival.accountId)+' тоже достаточно средств; оба варианта проходят проверку.':
      weak?('У '+mask(weak.accountId)+(weak.adequacy==='cash-gap'?' прогнозируется дефицит.':' недостаточно доступных средств.')):'';
    why=['На '+account+' доступно '+format(preferred.availableBalance)+', минимальный расчётный остаток — '+format(preferred.minimumBalance)+'.',
      comparison,sources].filter(Boolean).join(' ');
  }
  return {content:includeCaveat(message.trim()),why:includeCaveat(why),caveat};
}
