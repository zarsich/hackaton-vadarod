export const sections = {
  finance: { label: 'Финансы', icon: 'wallet' },
};

export const widgets = {
  balance: { area: 'finance', label: 'Остатки на счетах' },
  cash: { area: 'finance', label: 'Прогноз по истории' },
};

export const prompts = {
  balance: { label: 'Проверить остатки', caption: 'Сверить счета из профиля с балансом', text: 'Покажи остатки на счетах', icon: 'wallet' },
  cash: { label: 'Хватит ли денег на неделю?', caption: 'Оценить расходы по истории платежей', text: 'Хватит ли денег на неделю? Посчитай прогноз по балансу и истории', icon: 'chart' },
  transactions: { label: 'Найти последний платёж', caption: 'Посмотреть дату, сумму и назначение', text: 'Найди последний исполненный платёж', icon: 'search' },
  repeat: { label: 'Найти платёж для повтора', caption: 'Взять за основу исполненный документ', text: 'Найди последний платёж, который можно повторить', icon: 'receipt' },
};
