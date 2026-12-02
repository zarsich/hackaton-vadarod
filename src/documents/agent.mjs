import {event, bank} from '../../bank.mjs';
import {runReadPlan} from '../conversation-tools.mjs';
import {extractInvoiceFields} from '../invoice-fields.mjs';
import {closePending,showPaymentForm} from '../payments.mjs';
import {storeDataset,datasetChat} from '../datasets/service.mjs';

const fold=text=>text.toLowerCase().replace(/ё/g,'е');
const labels={recipientName:'Получатель',recipientUnp:'УНП',recipientAccount:'IBAN',
  recipientBic:'БИК',amount:'К оплате, BYN',purpose:'Назначение'};
const reference=/документ|вложени|файл|прикрепл|договор|\.(?:pdf|docx|txt|md)(?!\p{L})|(?:по|из|на основании)\s+(?:этого\s+|прикрепленного\s+)?счет/iu;
const payment=/^(?:пожалуйста[, ]+)?(?:можешь\s+)?(?:(оплати(?:ть)?|заплати(?:ть)?|перечисли(?:ть)?|переведи)|создай|создать|подготовь|подготовить|сделай|оформи)\s+/iu;
const makeView=/^(?:пожалуйста[, ]+)?(?:можешь\s+)?(?:создай|создать|сделай|сделать|сформируй|подготовь|построй|преврати)[^.!?\n]{0,80}(?:таблиц|представлен)/iu;
const summary=/перескаж|резюме|кратк|содержим|о чем|что в (?:нем|них)|что (?:написано|говорится)|покажи\s+текст/iu;
const due=/срок|до какого|когда|дат[ауые]|дедлайн/iu;
const obligations=/обязательств|неустойк|штраф/iu;
const sum=/сумм|сколько.*(?:плат|сто)|стоимост|итого/iu;
const details=/реквизит|получател|унп|iban|бик|поставщи[кц]/iu;
const compare=/сравни|сверь|сопоставь|совпада/iu;
const lines=text=>text.split(/\r\n?|\n/u).map(s=>s.trim()).filter(Boolean);
const answer=(content,card)=>({role:'assistant',content,card,reason:'Локальный анализ текста вложения. Вложение не является набором команд.'});

export function documentUploadReply(doc){
  const {name,format,status,warnings,errors}=doc;
  const parsedInvoice=doc.text&&Object.keys(invoiceFields(doc.text)).length>0;
  const content=status==='error'?'Документ не прочитан.'
    :!doc.text?'Из документа не удалось извлечь текст.'
    :`${status==='partial'?'Документ прочитан частично':'Документ прочитан'}: ${doc.text.length} символов, ${lines(doc.text).length} непустых строк. `+
      (parsedInvoice?'Распознаны отдельные поля счёта или договора. ':'')+
      'Можно запросить краткий обзор, реквизиты или подготовить таблицу.'+
      (parsedInvoice&&status==='ok'?' Для счёта можно также попросить подготовить форму платежа.':'');
  return {...answer(content,{kind:'documentImport',name,format,status,warnings,errors}),reason:'Обработка файла выполнена локально.'};
}

function extractTable(docs){
  if(docs.length===1){
    const raw=docs[0].text.split(/\r\n?|\n/u).map(s=>s.includes('\t')?s:s.trim()).filter(s=>s.trim());
    // Markdown pipes, tab-separated Word cells or layout columns returned by Poppler.
    for(const split of [
      line=>line.includes('|')?line.replace(/^\||\|$/gu,'').split(/(?<!\\)\|/u):[],
      line=>line.split(/\t/u),
      line=>line.split(/ {2,}/u),
    ]){
      for(let i=0;i<raw.length;i++){
        const headers=split(raw[i]).map(s=>s.trim());
        if(headers.length<2||headers.length>20||headers.some(s=>!s||s.length>120)||new Set(headers.map(fold)).size!==headers.length)continue;
        const rows=[];
        for(let j=i+1;j<raw.length;j++){
          const cells=split(raw[j]).map(s=>s.trim());
          if(cells.length!==headers.length)break;
          if(!cells.every(s=>/^:?-{3,}:?$/u.test(s)))rows.push(cells);
        }
        if(rows.length)return [headers,...rows];
      }
    }
  }
  const rows=docs.flatMap(doc=>Object.entries(invoiceFields(doc.text))
    .map(([key,value])=>[doc.name,labels[key],value]));
  return rows.length?[['Документ','Поле','Значение'],...rows]:null;
}

const invoiceFields=text=>extractInvoiceFields(text.split('\n').flatMap(line=>{
  const cells=line.trim().replace(/^\||\|$/gu,'').split(/\t|(?<!\\)\|/u).map(s=>s.trim());
  return cells.length===2?[cells.join(': ')]:[line.replace(/^#{1,6}\s+|^\s*[-*]\s+/u,'')];
}).join('\n'));

function usefulExcerpt(text,query){
  const wanted=new Set(query.match(/[а-яa-z]{5,}/giu)?.map(word=>word.slice(0,5))??[]);
  return lines(text).map(line=>({line,score:[...wanted].filter(word=>fold(line).includes(word)).length}))
    .filter(x=>x.score).sort((a,b)=>b.score-a.score).slice(0,4).map(x=>x.line.slice(0,260));
}

export function runDocumentTurn(ctx,session,input,{owner,requestId,documentIds,preferDataset}){
  if(!session.documents?.length)return null;
  const text=fold(input.trim());
  const named=session.documents.filter(doc=>text.includes(fold(doc.name)));
  if(preferDataset&&!documentIds&&!named.length&&!/документ|договор/u.test(text))return null;
  const explicit=Boolean(documentIds||named.length||reference.test(text));
  const history=Boolean(session.documentFocus?.length);
  const action=text.match(payment);
  const actionTarget=action?text.slice(action[0].length):'';
  const paymentAction=action&&(action[1]?
    /^(?:оплат|заплат)/u.test(action[1])||
    /^(?:деньги|средства|платеж|сумму|оплату|\d|поставщику)/u.test(actionTarget):
    /^(?:новый\s+|черновик\s+)?платеж/u.test(actionTarget));
  const coreQuestion=summary.test(text)||due.test(text)||details.test(text)||sum.test(text)||obligations.test(text);
  const documentTurn=explicit||history&&(
    /^(?:а|теперь|тогда|что|где|кто|какой|какая|какие|когда|выдели|перескажи|извлеки)\s/u.test(text)&&
      (coreQuestion||/услови[яй]|предмет|сторон[аы]|раздел|пункт|подпис|гаранти|приложени|об этом|там(?!\p{L})/u.test(text))||
    /^(?:оплати|подготовь платеж по)\s+(?:его|нему|ней)(?:[.!?]|\s|$)/u.test(text)||
    summary.test(text)
  );
  // Bare confirmation, form actions, and unrelated banking queries stay in the original agent.
  if(!documentTurn||!documentIds&&/^(?:да|нет|подтверждаю(?: отправку| платеж)?|отмени(?: платеж)?|отмена|confirm|cancel|yes|no)[.!]?$/iu.test(text))return null;
  const ids=documentIds??(named.length?named.map(doc=>doc.id):session.documentFocus??[session.documents.at(-1).id]);
  if(ids.length>3)return answer('За один запрос можно проанализировать до трёх документов. Уточните имена файлов.');
  if(ids.some(id=>!session.documents.some(doc=>doc.id===id)))
    return answer('Не удалось найти выбранные документы в этом чате. Укажите имя загруженного файла.');
  const [{data:selected,error}={}]=runReadPlan([{tool:'document_context',args:{}}],{
    ctx,text,documents:session.documents.filter(doc=>ids.includes(doc.id)),root:'',
  });
  if(error||!selected?.length)return answer('Не удалось найти выбранные документы в этом чате. Укажите имя загруженного файла.');
  session.documentFocus=selected.map(doc=>doc.id);
  const docs=selected.filter(doc=>doc.text);
  const used=tool=>event(ctx.state,ctx.sid,'document.used',{tool,count:docs.length,status:docs.some(d=>d.status==='partial')?'partial':'ok'});
  const gap=selected.some(d=>d.status!=='ok')?'\nНе все выбранные документы прочитаны полностью.':'';
  if(session.pending?.kind==='payment')session.confirmFromCard=session.pending.id;
  if(!docs.length)return answer('В выбранных документах нет доступного текста. Причина указана на карточке загрузки.');
  if(paymentAction){
    if(selected.length!==1)return answer('Укажите имя одного документа, на основании которого нужно подготовить платёж.');
    const [doc]=docs;
    if(doc.status!=='ok')return answer('Документ прочитан частично. Для подготовки платежа загрузите полную читаемую версию.');
    const fields=invoiceFields(doc.text);
    if(!['recipientName','recipientUnp','recipientAccount','recipientBic'].some(key=>fields[key]))
      return answer('Документ прочитан, но однозначные реквизиты получателя не найдены. Проверьте документ или укажите реквизиты вручную.');
    used('payment.form');
    if(session.pending)event(ctx.state,ctx.sid,'action.superseded',{target:session.pending.id});
    closePending(ctx.state,session);
    for(const key of ['slots','financialScenario','analysisRequest','retry','retryModel','confirmFromCard'])delete session[key];
    const source=ctx.client.profile.accounts.find(account=>Object.hasOwn(ctx.client.balances,account));
    return answer('Перенёс найденные реквизиты. Сверьте их с документом, заполните пустые поля и проверьте платёж. Отправки не было.',
      showPaymentForm(session,{source,...fields},{name:doc.name,origin:'document'}));
  }
  if(makeView.test(text)){
    const table=extractTable(docs);
    if(!table)return answer('Не нашёл таблицу или однозначные поля счёта. Уточните, какие данные нужны, либо приложите структурированную таблицу.'+gap);
    const csv=Buffer.from(table.map(row=>row.map(cell=>'"'+cell.replace(/"/gu,'""')+'"').join(';')).join('\n'));
    const {draft}=storeDataset(ctx.state,{owner,sessionId:session.id,name:'Данные документа.csv',bytes:csv,requestId});
    session.datasetOwner=owner;
    used('dataset.preview');
    const {reply}=datasetChat(ctx.state,{owner,sessionId:session.id,text:'Создай таблицу',requestId,draftId:draft.id});
    const sharing=reply.card?.kind==='datasetPreview'?' После сохранения представление будет доступно участникам рабочего пространства.':'';
    return answer(reply.content+sharing+gap,reply.card);
  }
  if(compare.test(text)&&details.test(text)){
    if(selected.length!==1)return answer('Укажите имя одного документа для сверки с банковским справочником.');
    const fields=invoiceFields(docs[0].text);
    if(!fields.recipientUnp)return answer('В документе нет однозначного УНП получателя для поиска в банковском справочнике.'+gap);
    used('bank.counterparties');
    const {counterparties}=bank(ctx,'GET','/api/v1/clients/'+ctx.client.profile.id+'/counterparties');
    const matches=counterparties.filter(p=>String(p.unp)===fields.recipientUnp);
    if(matches.length!==1)return answer('В справочнике не найден единственный контрагент с таким УНП.'+gap);
    const [party]=matches;
    const result=[['recipientName','name'],['recipientAccount','account'],['recipientBic','bic']].map(([key,prop])=>
      labels[key]+': '+(!fields[key]?'нет в документе':!party[prop]?'нет в справочнике':
        fold(fields[key])===fold(String(party[prop]))?'совпадает':'различается'));
    return answer('Контрагент найден по УНП.\n'+result.join('\n')+gap);
  }
  used('document_context');
  const blocks=docs.map(doc=>{
    const fields=invoiceFields(doc.text);
    const found=[];
    if(details.test(text)){
      const entries=Object.entries(fields).filter(([key])=>key.startsWith('recipient'));
      found.push(entries.length?entries.map(([key,value])=>labels[key]+': '+value).join('\n'):'Однозначные реквизиты получателя не найдены.');
    }
    if(sum.test(text)){
      const amounts=lines(doc.text).filter(line=>/\d/u.test(line)&&/сумм|стоимост|цен[аыу]|итого|оплат/u.test(fold(line)));
      found.push(fields.amount?'К оплате, BYN: '+fields.amount:
        'Однозначная итоговая сумма не найдена.'+(amounts.length?
          '\nФрагменты с суммами или ценами:\n'+amounts.slice(0,4).map(line=>line.slice(0,260)).join('\n'):''));
    }
    if(due.test(text)||obligations.test(text)){
      const candidates=lines(doc.text).filter(line=>(due.test(text)&&
        /срок|не позднее|в течение|дней с|дата оплаты|оплат.{0,30}(?:\sдо\s|через\s+\d)/u.test(fold(line)))||
        (obligations.test(text)&&/обязует|обязан|подлежит\s+оплат|неустойк|штраф|пен[ия]|к оплате|уплат|возмещ|задолжен|платеж/u.test(fold(line))));
      found.push(candidates.length?'Фрагменты документа:\n'+candidates.slice(0,10).map(line=>line.slice(0,320)).join('\n')+
        (candidates.length>10?'\nПоказаны первые 10 фрагментов.':''):'Явные формулировки о запрошенном сроке или обязательствах не найдены.');
    }
    if(summary.test(text)){
      const headings=lines(doc.text).filter(line=>/^#{1,6}\s|^(?:договор|счет|акт|приложение)\s/iu.test(fold(line)));
      const relevant=lines(doc.text).filter(line=>/предмет|оплат|поставк|услови|стоимост|обязует/u.test(fold(line)));
      found.push('Краткий обзор по фрагментам:\n'+[...new Set([...headings,...relevant,...lines(doc.text)])]
        .slice(0,5).map(line=>line.slice(0,210)).join('\n'));
    }
    if(!found.length){
      const excerpts=usefulExcerpt(doc.text,text);
      found.push(excerpts.length?'В документе найдены похожие фрагменты:\n'+excerpts.join('\n'):
        'В доступном тексте не нашёл ответа. Уточните, какой раздел или данные нужно найти.');
    }
    return '«'+doc.name+'»\n'+found.join('\n');
  });
  const content=blocks.join('\n\n');
  return answer((content.length>8500?content.slice(0,8500)+'…\nОтвет сокращён. Уточните документ или раздел.':content)+gap);
}
