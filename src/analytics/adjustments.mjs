import { amount, currencyCode, day, fail, textId } from './shared.mjs';

export function applyForecastChanges(operations, changes, { startDate, endDate, accountIds, currency, includeUnassigned }) {
  if (!Array.isArray(changes)) fail('INVALID_SCENARIO', 'Scenario changes must be an array.');
  const entries = new Map(operations.map(operation => [operation.id, operation]));
  const calculations = [];

  for (const change of changes) {
    if (change?.type === 'add') {
      const { operation } = change;
      if (!operation || typeof operation !== 'object') fail('INVALID_OPERATION', 'Expected a hypothetical operation.');
      const id = textId(operation.id);
      if (entries.has(id)) fail('DUPLICATE_OPERATION', 'Scenario operation ID is already in use.', { id });
      const date = day(operation.date);
      if (date < startDate || date > endDate) fail('OUTSIDE_HORIZON', 'Additional operation is outside the forecast horizon.', { id, date });
      const selected=operation.accountId==null?includeUnassigned:accountIds.includes(textId(operation.accountId));
      if (!selected || currencyCode(operation.currency) !== currency) {
        fail('OPERATION_OUT_OF_SCOPE', 'The additional operation does not belong to the selected account or currency.', { id });
      }
      if (!['in', 'out'].includes(operation.direction)) fail('INVALID_DIRECTION', 'Expected in or out.', { id });
      const added = {
        id, date, accountId: operation.accountId, currency, direction: operation.direction,
        amount: amount(operation.amount, { positive: true }), kind: 'hypothetical',
        ...(typeof operation.counterparty === 'string' && { counterparty: operation.counterparty }),
        ...(typeof operation.purpose === 'string' && { purpose: operation.purpose }),
      };
      entries.set(id, added);
      calculations.push({ code: 'SCENARIO_ADD', operationId: id, date, amount: added.amount, direction: added.direction });
      continue;
    }

    if (change?.type !== 'move' && change?.type !== 'resize') {
      fail('INVALID_SCENARIO', 'Change type must be add, move or resize.');
    }
    const id = textId(change.id);
    const original = entries.get(id);
    if (!original || original.kind === 'historical') {
      fail('UNKNOWN_OPERATION', 'Only identified known, recurring or hypothetical operations can be edited.', { id });
    }
    const date = change.type === 'move' ? day(change.date) : original.date;
    if (date < startDate) fail('OUTSIDE_HORIZON', 'The modeled operation cannot move before the analysis date.', { id, date });
    const revised = {
      ...original, date, kind: 'hypothetical', originalKind: original.originalKind ?? original.kind,
      amount: change.type === 'resize' ? amount(change.amount, { positive: true }) : original.amount,
    };
    entries.set(id, revised);
    calculations.push({
      code: change.type === 'move' ? 'SCENARIO_MOVE' : 'SCENARIO_RESIZE',
      operationId: id, direction: revised.direction,
      before: { date: original.date, amount: original.amount },
      after: { date, amount: revised.amount },
      ...(original.sourceIds && { sourceIds: original.sourceIds }),
      withinHorizon: date <= endDate,
    });
  }
  return { operations: [...entries.values()].filter(operation => operation.date <= endDate), calculations };
}
