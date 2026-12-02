import {icon} from './icons.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g,char=>({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;',
})[char]);

const textFields = [
  ['recipientName','Получатель',160],
  ['recipientUnp','УНП',24,'numeric'],
  ['recipientAccount','IBAN получателя',48],
  ['recipientBic','БИК банка',20],
  ['amount','Сумма, BYN',40,'decimal',true],
  ['purpose','Назначение платежа',500,'text',true],
];

export function paymentForm({revision, fields, accounts, parties}) {
  const options = accounts.map(({account,balance}) =>
    `<option value="${escape(account)}" ${account===fields.source?'selected':''}>${escape(account)}${balance===null?' · нет остатка':''}</option>`).join('');
  const recipients = parties.map(party=>`<option value="${escape(party.unp)}">${escape(party.name)}</option>`).join('');
  return `<form class="paymentForm" data-revision="${escape(revision)}">
    <fieldset class="paymentFields">
      <div class="paymentField paymentWide">
        <label for="${escape(revision)}-source">Счёт списания</label>
        <div class="dictationField">
          <select id="${escape(revision)}-source" name="source" required><option value="">Выберите счёт</option>${options}</select>
          <button type="button" class="iconBtn fieldMic" data-field-mic="source" data-label="Счёт списания"
            aria-label="Продиктовать: Счёт списания" title="Назовите последние четыре цифры счёта" aria-pressed="false">${icon('mic',19)}</button>
        </div>
        <p class="formNote" data-field-status role="status" hidden></p>
      </div>
      ${recipients?`<label class="paymentWide">Получатель из справочника
        <select data-party><option value="">Выберите или заполните реквизиты ниже</option>${recipients}</select>
      </label>`:''}
      ${textFields.map(([name,label,max,mode='text',required])=>`
        <div class="paymentField ${['purpose','recipientAccount'].includes(name)?'paymentWide':''}">
          <label for="${escape(revision)}-${name}">${label}</label>
          <div class="dictationField">
            <input id="${escape(revision)}-${name}" name="${name}" value="${escape(fields[name])}"
              maxlength="${max}" inputmode="${mode}" ${required?'required':''} autocomplete="off">
            <button type="button" class="iconBtn fieldMic" data-field-mic="${name}" data-label="${label}"
              aria-label="Продиктовать: ${label}" aria-pressed="false">${icon('mic',19)}</button>
          </div>
          <p class="formNote" data-field-status role="status" hidden></p>
        </div>`).join('')}
    </fieldset>
    <p class="formNote">Для нового получателя заполните все реквизиты. Для счёта списания можно назвать последние четыре цифры.</p>
    <div class="actions"><button type="submit" class="primary">Проверить и создать черновик</button></div>
    <p class="formIssue" role="alert"></p>
  </form>`;
}

const digits = 'ноль один два три четыре пять шесть семь восемь девять'.split(' ');
const units = 'ноль один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать'.split(' ');
const tens = 'двадцать тридцать сорок пятьдесят шестьдесят семьдесят восемьдесят девяносто'.split(' ');
const hundreds = 'сто двести триста четыреста пятьсот шестьсот семьсот восемьсот девятьсот'.split(' ');
const letters = new Map([
  ['а','A'],['эй','A'],['бэ','B'],['би','B'],['вэ','V'],['ви','V'],['гэ','G'],['джи','G'],
  ['ди','D'],['е','E'],['и','E'],['ай','I'],['джей','J'],['ка','K'],['кей','K'],['эль','L'],['эл','L'],
  ['эм','M'],['эн','N'],['о','O'],['пи','P'],['ар','R'],['эр','R'],['эс','S'],['си','C'],
  ['тэ','T'],['ти','T'],['ю','U'],['эф','F'],['икс','X'],['уай','Y'],['вай','Y'],['игрек','Y'],
  ['зэт','Z'],['зет','Z'],['зед','Z'],['даблъю','W'],['эйч','H'],['кью','Q'],
]);

function spokenInteger(text) {
  if (/^\d+$/u.test(text)) return Number(text);
  if (text==='полторы тысячи') return 1500;
  let total=0,group=0,lastRank=4,lastScale=Infinity;
  for (const word of text.split(/\s+/u)) {
    const scale=/^тысяч[аиу]?$/u.test(word)?1000:/^миллион(?:а|ов)?$/u.test(word)?1000000:0;
    if (scale){
      if (scale>=lastScale)return null;
      total+=(group||1)*scale;group=0;lastRank=4;lastScale=scale;
      continue;
    }
    const unit=word==='одна'?1:word==='две'?2:units.indexOf(word);
    const ten=tens.indexOf(word),hundred=hundreds.indexOf(word);
    const rank=unit>=0?1:ten>=0?2:hundred>=0?3:0;
    if (!rank||rank>=lastRank||unit>=10&&lastRank<=2)return null;
    group+=unit>=0?unit:ten>=0?(ten+2)*10:(hundred+1)*100;
    lastRank=rank;
  }
  return total+group;
}

function spokenAmount(text) {
  const cleaned=text.toLowerCase().replace(/ё/g,'е').replace(/[.!?]$/u,'').trim();
  const match=cleaned.match(/^(.*?)\s+(?:белорусских\s+)?руб(?:лей|ля|ль)?\s+(.+)\s+копе[йе]\p{L}*$/u);
  if (match){
    const whole=spokenInteger(match[1]), fraction=spokenInteger(match[2]);
    return whole!==null&&fraction!==null&&fraction<100?`${whole}.${String(fraction).padStart(2,'0')}`:text;
  }
  const number=cleaned.replace(/\s+(?:byn|белорусских рублей|руб(?:лей|ля|ль)?\.?|бун(?:ов|ы|а)?)$/u,'');
  if (/^\d+(?:\s\d{3})*(?:[.,]\d{1,2})?$/u.test(number))return number.replace(/\s/g,'');
  return String(spokenInteger(number)??text);
}

export function paymentTranscript(field, text) {
  if (field==='amount') return spokenAmount(text);
  if (!['recipientUnp','recipientAccount','recipientBic'].includes(field)) return text;
  const words=text.toLowerCase().trim().replace(/[.!?]$/u,'').split(/[\s,-]+/u);
  const parts=words.map(word=>{
    if (/^[a-z0-9]+$/u.test(word)) return word.toUpperCase();
    if (digits.includes(word)) return String(digits.indexOf(word));
    if (field==='recipientUnp') return null;
    if (word==='биай'||word==='бай') return 'BY';
    return letters.get(word);
  });
  return parts.every(Boolean) ? parts.join('') : text;
}

export function evidenceLines(steps) {
  const lines = new Set();
  for (const step of steps ?? []) {
    const {method,path,status,count,source}=step;
    if (typeof path!=='string') continue;
    const failed=Number(status)>=400;
    let text;
    if (path==='DeepSeek /chat/completions') {
      text=Number(status)===200?'Языковая модель помогла разобрать вопрос. Расчёты выполнены по данным Saldo.'
        :'Языковая модель недоступна — запрос разобран по правилам Saldo.';
    } else if (path.startsWith('/workspace/views/')) {
      text=`Проверил реестр «${source||'Рабочее пространство'}»${Number.isInteger(count)?`: ${count} записей`:''}.`;
    } else if (/\/accounts\/[^/]+\/balance\b/u.test(path)) {
      const ending=path.split('/').at(-2).slice(-4);
      text=failed?`Не удалось получить остаток по счёту ••${ending}.`:`Проверил доступный остаток по счёту ••${ending}.`;
    } else if (path.endsWith('/counterparties')) {
      text=failed?'Справочник получателей сейчас недоступен.':'Проверил справочник получателей.';
    } else if (/\/documents\/\d+\/sign$/u.test(path)) {
      text=failed?'Банк не смог принять платёж.':'Банк принял платёж и зарезервировал сумму.';
    } else if (/\/documents\/\d+$/u.test(path) && method==='PATCH') {
      text=failed?'Банк не сохранил реквизиты.':'Записал реквизиты в черновик.';
    } else if (path.split('?')[0].endsWith('/documents')) {
      text=failed?'История платежей или создание черновика сейчас недоступны.'
        :method==='POST'?'Создал черновик в демо-банке.':'Просмотрел историю платежей в банке.';
    } else if (/\/api\/v1\/clients\/\d+$/u.test(path)) {
      text=failed?'Банк не предоставил данные компании.':'Сверил данные и счета выбранной компании.';
    }
    if (text) lines.add(text);
  }
  return [...lines];
}
