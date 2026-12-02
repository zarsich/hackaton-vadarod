// Synthetic BYN histories, independent of the original hackathon workspaces.
const year = 2026;
const completed = {id:17041,name:'Исполнен'};
const rejected = {id:17043,name:'Отклонён банком'};
const recalled = {id:17046,name:'Отозван'};
const banks = ['DEMA','PLZB','NRTH','TRDB','WEST'];
const bankNames = ['Демобанк Первый','Демобанк Плаза','Демобанк Северный','Демотрейдбанк','Демобанк Запад'];
const pad = number => String(number).padStart(2,'0');
const date = (month, day) => `${pad(day)}.${pad(month)}.${year}`;
let accountSequence = 0;
let partySequence = 0;
let documentSequence = 0;

function iban(bank) {
  const bban = `${banks[bank]}3012${String(++accountSequence).padStart(16,'0')}`;
  const digits = (bban+'BY00').replace(/[A-Z]/g,letter=>String(letter.charCodeAt(0)-55));
  return `BY${pad(98-Number(BigInt(digits)%97n))}${bban}`;
}

function party(name, bank) {
  const number=++partySequence;
  return {
    name:`ООО «Демо-${name}»`, unp:String(209910000+number), counterparty_id:20950000+number,
    account:iban(bank), bank:bankNames[bank], bic:`${banks[bank]}BY2X`,
  };
}

function document(clientId, account, recipient, purpose, minor, month, day, status=completed, isFavorite=false) {
  const attrs = {
    PAYMENT_PURPOSE:purpose,
    COMMON_COLUMNS_DOC_DATE:date(month,day),
    ...(status===completed&&{COMMON_COLUMNS_DATE_EXECUTION:date(month,day+2)}),
    COMMON_COLUMNS_CUSTOMER_ACCOUNT:account,
    COMMON_COLUMNS_CUSTOMER_CURRENCY_CODE:'933',
    COMMON_COLUMNS_CONTRAGENT:recipient.name,
    COMMON_COLUMNS_CONTRAGENT_IDENTIFICATION_NUMBER:recipient.unp,
    COMMON_COLUMNS_CONTRAGENT_ACCOUNT:recipient.account,
    COMMON_COLUMNS_CONTRAGENT_BANK_BIC:recipient.bic,
    COMMON_COLUMNS_AMOUNT:(minor/100).toFixed(2),
  };
  return {
    id:20900000+(++documentSequence), clientId, docType:'PAYDOCBY', serviceType:'MOBILE_CLIENT', status,
    isFavorite, attributes:Object.entries(attrs).map(([enumName,value])=>({enumName,value})),
  };
}

function workspace(config) {
  const {id,name,branch,accountSpecs,partySpecs,recurring=[],purchases=[],exceptions=[],history=true}=config;
  const accounts=accountSpecs.map(([bank])=>iban(bank));
  const counterparties=partySpecs.map(([name,bank])=>party(name,bank));
  const balances=Object.fromEntries(accountSpecs.flatMap(([,balance],index)=>
    balance===null?[]:[[accounts[index],balance]]));
  const documents=[];
  const add=(recipient,account,purpose,minor,month,day,status,favorite)=>
    documents.push(document(id,accounts[account],counterparties[recipient],purpose,minor,month,day,status,favorite));
  const months=Array.from({length:11},(_,index)=>index+1);
  for(const [recipient,account,purpose,minor,day,series=months] of recurring){
    for(const month of series)add(recipient,account,purpose,minor,month,day+(month%2),completed,true);
  }
  // Fixed seed gives varied dates, amounts and statuses without changing between runs.
  let seed=id;
  const next=bound=>Math.floor((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296*bound);
  for(const [recipient,count,low,high,purposes] of purchases){
    for(let index=0;index<count;index++){
      const roll=next(100);
      add(recipient,next(accounts.length),`${purposes[next(purposes.length)]} №${100+next(900)}`,
        low+next(high-low+1),1+next(11),1+next(25),roll<8?rejected:roll<13?recalled:completed,roll>=90);
    }
  }
  for(const entry of exceptions)add(...entry);
  return {
    profile:{
      id,name,branch:`Демо-филиал, ${branch}`,unp:String(209900100+(id-2099000000)),accounts,
      type:name.startsWith('ИП')?'Индивидуальный предприниматель':'Юридическое лицо',
      ...(history&&{demoExpenseHistoryFrom:`${year}-01-01`}),
    },
    balances,counterparties,documents,
  };
}

export const demoFixtures=Object.fromEntries([
  {
    id:2099000001,name:'ООО «Демо-Строймикс»',branch:'Минск',
    accountSpecs:[[0,'482350.19'],[0,'97500.04'],[4,'12310.50']],
    partySpecs:[['Аренда-Сити',1],['Жилком-Сервис',2],['Связьнет',3],['Металлторг',1],
      ['Техснаб',2],['Право',3],['Маркет-Плюс',4],['Транслайн',0]],
    recurring:[[0,0,'Аренда офиса по договору Д-101',480000,5],[1,0,'Коммунальные услуги',32500,12],[2,1,'Услуги связи',9900,8]],
    purchases:[
      [3,47,150000,900000,['Оплата металлопроката по счёту','Оплата арматуры по счёту','Профильная труба по счёту']],
      [4,8,1500000,4500000,['Сварочное оборудование по счёту','Аренда строительных лесов по счёту']],
      [5,6,80000,400000,['Юридические услуги по договору','Консультация по договору']],
      [6,10,150000,1200000,['Рекламное размещение по договору','Дизайн по счёту']],
      [7,16,60000,350000,['Доставка материалов по заявке','Перевозка оборудования по заявке']],
    ],
    exceptions:[
      [4,2,'Аванс за спецтехнику',2500000,10,14,rejected],
      [6,1,'Наружная реклама',480000,7,21,recalled],
    ],
  },
  {
    id:2099000002,name:'ООО «Демо-Логистик Групп»',branch:'Гомель',
    accountSpecs:[[1,'1204500.77'],[1,'89000.10']],
    partySpecs:[['Аренда-Порт',2],['Нефтетрейд',0],['Автосервис',3],['Платдор',4],['Страховой Дом',0]],
    recurring:[[0,0,'Аренда склада по договору А-207',1250000,6],[4,1,'Страхование автопарка',2400000,15,[2,5,8,11]]],
    purchases:[
      [1,32,90000,450000,['Дизельное топливо по счёту','Топливные талоны по счёту']],
      [2,16,150000,800000,['Техобслуживание по заказ-наряду','Ремонт тягача по заказ-наряду']],
      [3,14,20000,90000,['Проезд по платным дорогам по счёту']],
    ],
    exceptions:[[2,1,'Ремонт полуприцепа',950000,8,19,recalled]],
  },
  {
    id:2099000003,name:'ООО «Демо-Агросервис»',branch:'Брест',
    accountSpecs:[[2,'1450.33'],[2,null]],
    partySpecs:[['Агроаренда',4],['Семенной Двор',0],['Агротопливо',1],['Агрорем',3]],
    recurring:[[0,0,'Аренда ангара по договору Т-42',90000,7]],
    purchases:[
      [1,12,2000000,7500000,['Семена по счёту','Удобрения по счёту']],
      [2,12,60000,240000,['Дизельное топливо по счёту']],
      [3,9,80000,500000,['Ремонт комбайна по заказ-наряду','Ремонт трактора по заказ-наряду']],
    ],
    exceptions:[[3,1,'Ремонт сельхозтехники',120000,6,11]],
  },
  {
    id:2099000004,name:'ИП «Демо-Розница»',branch:'Витебск',
    accountSpecs:[[3,'18250.45']],partySpecs:[['Рынок-Аренда',0],['Оптторг',1],['Бухконсалт',2]],
    recurring:[[0,0,'Аренда торгового места',35000,3]],
    purchases:[[1,9,8000,60000,['Товар по счёту','Упаковка по счёту']],[2,4,25000,90000,['Бухгалтерские услуги по договору']]],
    exceptions:[[1,0,'Оптовая поставка',42000,9,17,rejected]],
  },
  {
    id:2099000005,name:'ООО «Демо-Новый Старт»',branch:'Могилев',
    accountSpecs:[[4,'15000.00']],partySpecs:[],history:false,
  },
].map(config=>[config.id,workspace(config)]));
