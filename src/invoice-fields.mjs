const recipientRole = /^(?:поставщик|получатель(?:\s+(?:плат[её]жа|средств))?|исполнитель|продавец|подрядчик)(?=$|[\s:—–-])/iu;
const payerRole = /^(?:плательщик|покупатель|заказчик|отправитель)(?=$|[\s:—–-])/iu;
const partyQualifier = /^\s+(получателя|поставщика|исполнителя|продавца|подрядчика|плательщика|покупателя|заказчика|отправителя)(?=$|[\s:—–-])/iu;
const payerQualifier = /^(?:плательщика|покупателя|заказчика|отправителя)$/iu;
const separator = /^[\s:—–-]+/u;
const totalSeparator = /^(?:\s*[:—–]\s*|\s+-\s+)/u;
const foreignCurrency = /(?:\b(?:USD|EUR|RUB|GBP|PLN|KZT|CNY)\b|[$€₽]|доллар|евро|российск\p{L}*\s+руб)/iu;
const byn = /^(?:BYN|белорусск\p{L}*\s+руб\p{L}*|руб(?:\.|лей|ля|ль)?|бр\.?)$/iu;
const amountLabel = /^(?:(?<specific>(?:итого\s+|всего\s+|сумма\s+)?к\s+оплате|сумма\s+платежа)|итого|всего|сумма\s+сч[её]та)(?=$|[\s:—–-])/iu;
const labels = [
  ['recipientUnp',/^УНП(?=$|[\s:—–-])/iu,/^\d{9}$/u],
  ['recipientAccount',/^(?:IBAN|расч[её]тный\s+сч[её]т|сч[её]т)(?=$|[\s:—–-])/iu,/^BY\d{2}[A-Z]{4}[A-Z0-9]{20}$/u],
  ['recipientBic',/^(?:БИК|SWIFT(?:\/BIC)?|BIC)(?:\s+банка)?(?=$|[\s:—–-])/iu,/^[A-Z]{4}BY[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/u],
];
const partyHeading = /^(?:\s*$|\s*[:—–-]|\s{2,}|\s+(?:ООО|ОАО|ЗАО|ИООО|ОДО|ИП|РУП)(?=\s|$))/iu;
const detailsHeading = /^(?:(?:банковские|плат[её]жные)\s+)?реквизиты/iu;

function sole(candidates) {
  const distinct = new Set(candidates.filter(Boolean));
  return distinct.size === 1 ? distinct.values().next().value : undefined;
}

function parseAmount(value, hasForeignCurrency) {
  const match=value.match(/^(?<number>\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?<currency>[^\d]*)$/u);
  if(!match)return null;
  const currency=match.groups.currency.trim().replace(/\s*\((?:в\s+том\s+числе\s+)?с\s+НДС\)$/iu,'').trim();
  if(currency?!byn.test(currency):hasForeignCurrency)return null;
  const amount=Number(match.groups.number.replace(/\s/g,'').replace(',','.'));
  return amount>0&&amount<=1e10?amount.toFixed(2):null;
}

export function extractInvoiceFields(text) {
  const physicalLines=text.split(/\r?\n/u).map(line=>line.trim()).filter(Boolean);
  const hasPayer=physicalLines.some(line=>payerRole.test(line)||
    /(?<!\p{L})(?:УНП|IBAN|БИК)\s+(?:плательщика|покупателя|заказчика)/iu.test(line)||
    /^(?:(?:банковские|плат[её]жные)\s+)?реквизиты\s+(?:плательщика|покупателя|заказчика)/iu.test(line)||
    /\s{2,}(?:плательщик|покупатель|заказчик)(?=$|[\s:—–-])/iu.test(line));
  const hasRecipient=physicalLines.some(line=>recipientRole.test(line));
  const hasForeignCurrency=foreignCurrency.test(text);
  const values={recipientName:[],recipientUnp:[],recipientAccount:[],recipientBic:[],purpose:[]};
  const specificAmounts=[], genericAmounts=[], invoiceNumbers=[], contractNumbers=[];
  let scope=hasPayer||hasRecipient?'unknown':'recipient';

  for(const raw of physicalLines){
    // Poppler can put both parties on the same row. Stop inferring which
    // column later unqualified values came from; qualified fields still work.
    const columns=raw.split(/\s{2,}(?=(?:поставщик|получатель|плательщик|покупатель|заказчик|исполнитель|продавец)(?=$|[\s:—–-]))/iu);
    if(columns.length>1)scope='unknown';
    for(const line of columns){
      const recipient=line.match(recipientRole);
      if(recipient&&partyHeading.test(line.slice(recipient[0].length))){
        const tail=line.slice(recipient[0].length);
        const name=tail.replace(separator,'').trim();
        if(name&&name.length<=160&&!/^(?:унп|сч[её]т|iban|бик)(?=$|[\s:—–-])/iu.test(name))values.recipientName.push(name);
        if(columns.length===1)scope='recipient';
        continue;
      }
      const payer=line.match(payerRole);
      if(payer&&partyHeading.test(line.slice(payer[0].length))){
        if(columns.length===1)scope='payer';
        continue;
      }
      const heading=line.match(detailsHeading);
      const headingParty=heading&&line.slice(heading[0].length).match(partyQualifier);
      if(headingParty){scope=payerQualifier.test(headingParty[1])?'payer':'recipient';continue;}

      for(const [key,label,pattern] of labels){
        const match=line.match(label);
        if(!match)continue;
        const tail=line.slice(match[0].length);
        const qualifier=tail.match(partyQualifier);
        const recipientField=qualifier?!payerQualifier.test(qualifier[1]):scope==='recipient';
        if(!recipientField)continue;
        const value=tail.slice(qualifier?.[0].length??0).replace(separator,'').replace(/\s/g,'').toUpperCase();
        if(pattern.test(value))values[key].push(value);
      }
      const total=line.match(amountLabel);
      if(total){
        const value=line.slice(total[0].length).replace(/^\s*\(с НДС\)/iu,'').replace(totalSeparator,'').trim();
        (total.groups.specific?specificAmounts:genericAmounts).push(parseAmount(value,hasForeignCurrency));
      }
      const purpose=line.match(/^назначение(?:\s+платежа)?\s*[:—–-]\s*(.+)$/iu)?.[1];
      if(purpose&&purpose.length<=500)values.purpose.push(purpose);
      const number=line.match(/^(?:демонстрационный\s+)?(?<kind>сч[её]т(?:-фактура|\s+на\s+оплату)?|договор)\s*(?:№|#)\s*(?<number>[\p{L}\d][\p{L}\d./-]{0,39})(?=$|[\s,;])/iu);
      if(number){
        const collection=/^договор/iu.test(number.groups.kind)?contractNumbers:invoiceNumbers;
        collection.push(number.groups.number);
      }
    }
  }
  const fields={};
  for(const key of Object.keys(values)){
    const value=sole(values[key]);
    if(value)fields[key]=value;
  }
  const totals=specificAmounts.length?specificAmounts:genericAmounts;
  if(totals.length&&totals.every(Boolean)){
    const amount=sole(totals);
    if(amount)fields.amount=amount;
  }
  if(!values.purpose.length){
    const invoice=sole(invoiceNumbers), contract=sole(contractNumbers);
    if(invoice)fields.purpose=`Оплата по счёту № ${invoice}`;
    else if(!invoiceNumbers.length&&contract)fields.purpose=`Оплата по договору № ${contract}`;
  }
  return fields;
}
