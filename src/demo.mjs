export const TODAY = '2026-05-18';

export function shiftDay(iso, days) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export const rub = amount => amount * 100;
export const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0);

export function createDemo() {
  return {
    accounts: [
      { id: 'operating', title: 'Расчётный счёт', last4: '1042', balance: rub(142800) },
      { id: 'reserve', title: 'Резервный счёт', last4: '8319', balance: rub(42800) },
    ],
    parties: [
      { id: 'contour', name: 'ООО «Контур»', aliases: ['контур'], details: '4902', role: 'Арендодатель' },
      { id: 'pixel', name: 'ООО «Пиксель»', aliases: ['пиксел'], details: '2617', role: 'Поставщик' },
      { id: 'north', name: 'Студия «Север»', aliases: ['север'], details: '0364', role: 'Клиент' },
      { id: 'forma', name: 'Бюро «Форма»', aliases: ['форма', 'форме', 'форму', 'формы'], details: '7075', role: 'Клиент' },
      { id: 'atlas', name: 'Атлас Кофе', aliases: ['атлас'], details: '1186', role: 'Клиент' },
      { id: 'tax', name: 'Единый налоговый счёт', aliases: ['налог', 'енс'], details: '1900', role: 'Налоги' },
      { id: 'team', name: 'Команда', aliases: ['зарплат', 'команд'], details: '2205', role: 'Фонд оплаты труда' },
    ],
    transactions: [
      { id: 'tx-101', day: '2026-05-18', accountId: 'operating', partyId: 'pixel', amount: rub(-12400), memo: 'Печать образцов' },
      { id: 'tx-102', day: '2026-05-15', accountId: 'operating', partyId: 'north', amount: rub(40000), invoiceId: 'FP-104', memo: 'Аванс по счёту FP-104' },
      { id: 'tx-103', day: '2026-05-14', accountId: 'operating', partyId: 'atlas', amount: rub(48000), invoiceId: 'FP-102', memo: 'Оплата счёта FP-102' },
      { id: 'tx-104', day: '2026-05-13', accountId: 'operating', partyId: 'pixel', amount: rub(-8600), memo: 'Материалы для презентации' },
      { id: 'tx-105', day: '2026-05-12', accountId: 'operating', partyId: 'forma', amount: rub(22000), invoiceId: 'FP-099', memo: 'Оплата счёта FP-099' },
      { id: 'tx-106', day: '2026-05-11', accountId: 'operating', partyId: 'contour', amount: rub(-48500), memo: 'Аренда за апрель' },
    ],
    invoices: [
      { id: 'FP-104', partyId: 'north', day: '2026-05-15', amount: rub(112000), memo: 'Айдентика и брендбук' },
      { id: 'FP-105', partyId: 'forma', day: '2026-05-21', amount: rub(54000), memo: 'Дизайн сайта' },
      { id: 'FP-102', partyId: 'atlas', day: '2026-05-14', amount: rub(48000), memo: 'Дизайн упаковки' },
      { id: 'FP-099', partyId: 'forma', day: '2026-05-12', amount: rub(22000), memo: 'Аудит сайта' },
    ],
    obligations: [
      { id: 'rent-may', partyId: 'contour', day: '2026-05-19', amount: rub(48500), memo: 'Аренда студии за май', aliases: ['аренд'] },
      { id: 'tax-may', partyId: 'tax', day: '2026-05-21', amount: rub(62500), memo: 'Налоговый платёж', aliases: ['налог', 'енс'] },
      { id: 'payroll-may', partyId: 'team', day: '2026-05-22', amount: rub(84000), memo: 'Зарплата команды', aliases: ['зарплат', 'команд'] },
    ],
    events: [
      { id: 'meeting-1', day: '2026-05-19', time: '10:30', title: 'Показ концепции', partyId: 'north', place: 'Видеозвонок' },
      { id: 'meeting-2', day: '2026-05-20', time: '14:00', title: 'Обсуждение макетов', partyId: 'forma', place: 'Видеозвонок' },
      { id: 'meeting-3', day: '2026-05-22', time: '12:00', title: 'Сверка с типографией', partyId: 'pixel', place: 'Студия' },
    ],
  };
}
