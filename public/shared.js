export const sections = {
  finance: { label: 'Финансы', icon: 'wallet' },
  clients: { label: 'Клиенты', icon: 'users' },
  plan: { label: 'Планирование', icon: 'calendar' },
};

export const widgets = {
  balance: { area: 'finance', label: 'Остатки на счетах' },
  cash: { area: 'finance', label: 'Деньги на 7 дней' },
  invoices: { area: 'clients', label: 'Неоплаченные счета' },
  agenda: { area: 'plan', label: 'Ближайшие события' },
};

export const prompts = {
  balance: { label: 'Проверить остатки', text: 'Покажи остатки на счетах', icon: 'wallet' },
  cash: { label: 'Хватит ли денег на неделю?', text: 'Проверь, кто из клиентов ещё не оплатил счета и хватит ли денег на обязательные платежи на неделю', icon: 'chart' },
  invoices: { label: 'Кто ещё не оплатил?', text: 'Кто из клиентов ещё не оплатил счета?', icon: 'users' },
  plan: { label: 'Что в календаре?', text: 'Какие встречи у меня на этой неделе?', icon: 'calendar' },
  transactions: { label: 'Найти операцию', text: 'Покажи операции с Пикселем за прошлую неделю', icon: 'search' },
  rent: { label: 'Подготовить платёж за аренду', text: 'Подготовь платёж за аренду', icon: 'receipt' },
};
