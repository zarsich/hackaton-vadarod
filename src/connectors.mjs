import { randomUUID } from 'node:crypto';
import { sum, TODAY } from './demo.mjs';

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const normalize = text => text.toLowerCase().replaceAll('ё', 'е');
export const containsWord = (text, prefix) =>
  new RegExp(`(?<![а-яa-z0-9])${prefix}[а-яa-z0-9]*`, 'u').test(text);

// Services consume these operations instead of accessing fixture collections directly.
export function connect(data) {
  const partiesById = new Map(data.parties.map(party => [party.id, party]));
  const partyName = id => partiesById.get(id)?.name ?? 'Без контрагента';
  return {
    directory: {
      find: text => data.parties.filter(party => party.aliases.some(alias => containsWord(text, alias))),
      name: partyName,
      get: id => partiesById.get(id),
    },
    bank: {
      accounts: () => data.accounts,
      transactions({ start, end, partyIds = [], accountId, direction, query = '', invoiceId, amount } = {}) {
        return data.transactions.filter(row =>
          (!start || row.day >= start) &&
          (!end || row.day <= end) &&
          (!partyIds.length || partyIds.includes(row.partyId)) &&
          (!accountId || row.accountId === accountId) &&
          (!direction || (direction === 'in' ? row.amount > 0 : row.amount < 0)) &&
          (!invoiceId || row.invoiceId === invoiceId) &&
          (!amount || Math.abs(row.amount) === amount) &&
          (!query || normalize(`${partyName(row.partyId)} ${row.memo}`).includes(query)),
        ).map(row => ({ ...row, party: partyName(row.partyId) }));
      },
      debit(payment) {
        const account = data.accounts.find(row => row.id === payment.accountId);
        const transactionId = `tx-${payment.id}`;
        if (data.transactions.some(row => row.id === transactionId)) {
          throw new InputError('Платёж уже есть в выписке.', 409);
        }
        if (!account || !Number.isSafeInteger(payment.amount) || payment.amount <= 0 ||
            account.balance < payment.amount || !partiesById.has(payment.partyId)) {
          throw new InputError('Платёж не прошёл повторную проверку счёта и реквизитов.', 409);
        }
        account.balance -= payment.amount;
        const transaction = {
          id: transactionId, day: TODAY, accountId: account.id, partyId: payment.partyId,
          amount: -payment.amount, memo: payment.memo,
        };
        data.transactions.unshift(transaction);
        return transaction.id;
      },
    },
    crm: {
      invoices: () => data.invoices.map(row => ({ ...row, party: partyName(row.partyId) })),
      clients: () => data.parties.filter(party => party.role === 'Клиент').map(({ id, name }) => ({ id, name })),
    },
    ledger: {
      obligations: (through = '9999-12-31', from = '') => data.obligations
        .filter(row => !row.transactionId && row.day >= from && row.day <= through)
        .map(row => ({ ...row, party: partyName(row.partyId) })),
      get: id => data.obligations.find(row => row.id === id),
      close(id, transactionId) {
        const obligation = this.get(id);
        if (!obligation || obligation.transactionId) throw new InputError('Обязательство уже закрыто.', 409);
        obligation.transactionId = transactionId;
      },
    },
    calendar: {
      events: (through, from = '') => data.events.filter(row => row.day >= from && row.day <= through)
        .map(row => ({ ...row, party: partyName(row.partyId) })),
    },
  };
}

export function reconcile(services) {
  const credits = services.bank.transactions({ direction: 'in' });
  return services.crm.invoices().map(invoice => {
    const matches = credits.filter(row => row.invoiceId === invoice.id && row.partyId === invoice.partyId);
    const paid = sum(matches, 'amount');
    return {
      ...invoice,
      paid,
      remaining: Math.max(0, invoice.amount - paid),
      overdue: invoice.day < TODAY && paid < invoice.amount,
    };
  });
}

export function cashFlow(services, from, through) {
  const accounts = services.bank.accounts();
  const due = services.ledger.obligations(through, from);
  const receivables = reconcile(services).filter(row => row.remaining > 0);
  const available = sum(accounts, 'balance');
  const committed = sum(due, 'amount');
  return {
    from, through, available, committed, due, receivables,
    expected: sum(receivables.filter(row => row.day <= through), 'remaining'),
    remaining: available - committed,
  };
}

export function preparePayment(state, services, input) {
  const obligation = input.obligationId ? services.ledger.get(input.obligationId) : null;
  if (input.obligationId && (!obligation || obligation.transactionId)) {
    throw new InputError('Это обязательство уже закрыто или не найдено.');
  }
  const { partyId, amount, memo } = obligation ?? input;
  const accountId = input.accountId ?? 'operating';
  const party = services.directory.get(partyId);
  const account = services.bank.accounts().find(row => row.id === accountId);
  if (!party || !account || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new InputError('Укажите положительную сумму в рублях и получателя из демо-справочника.');
  }
  const existing = Object.values(state.payments).find(row =>
    row.status === 'draft' && row.partyId === partyId && row.amount === amount &&
    row.accountId === accountId && row.obligationId === obligation?.id && row.memo === memo,
  );
  if (existing) return existing;
  const draft = {
    id: randomUUID(), status: 'draft', partyId, amount, accountId, memo,
    obligationId: obligation?.id,
  };
  state.payments[draft.id] = draft;
  return draft;
}

export function resolvePayment(state, services, id, action) {
  const payment = Object.hasOwn(state.payments, id) ? state.payments[id] : null;
  if (!payment) throw new InputError('Черновик платежа не найден.', 404);
  if (payment.status !== 'draft') {
    const expected = action === 'confirm' ? 'paid' : 'cancelled';
    if (payment.status === expected) return false;
    throw new InputError(payment.status === 'paid' ? 'Платёж уже проведён.' : 'Черновик уже отменён.', 409);
  }
  if (action === 'cancel') {
    payment.status = 'cancelled';
    return true;
  }
  const obligation = payment.obligationId ? services.ledger.get(payment.obligationId) : null;
  if (payment.obligationId && (!obligation || obligation.transactionId ||
      obligation.partyId !== payment.partyId || obligation.amount !== payment.amount)) {
    throw new InputError('Обязательство больше не подлежит оплате по этому черновику.', 409);
  }
  const account = services.bank.accounts().find(row => row.id === payment.accountId);
  if (!account || account.balance < payment.amount) {
    throw new InputError('На выбранном счёте недостаточно денег. Уменьшите сумму или подготовьте платёж с другого счёта.', 409);
  }
  payment.transactionId = services.bank.debit(payment);
  if (obligation) services.ledger.close(obligation.id, payment.transactionId);
  payment.status = 'paid';
  return true;
}

export function paymentView(services, row) {
  const party = services.directory.get(row.partyId);
  const account = services.bank.accounts().find(item => item.id === row.accountId);
  const obligation = row.obligationId ? services.ledger.get(row.obligationId) : null;
  return {
    id: row.id, status: row.status, amount: row.amount, memo: row.memo,
    party: party.name, details: party.details,
    account: `${account.title} · ${account.last4}`,
    available: account.balance, sufficient: account.balance >= row.amount,
    closed: Boolean(obligation?.transactionId), transactionId: row.transactionId,
  };
}
