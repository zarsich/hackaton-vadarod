# Smart Payment Guard

`assessPaymentRisk(snapshot, payment, options)` is exported by `src/analytics/index.mjs`. Pass a normalized snapshot for the authenticated client, using `normalizeFinancialData` or the mock-bank adapter. The proposal is an additional, unbooked debit on one account. Keep already-booked or scheduled copies of the same payment out of the scenario input to avoid double counting.

```js
const risk = assessPaymentRisk(snapshot, {
  accountId: selectedAccount,
  currency: 'BYN',
  amount: 350_000,
  date: snapshot.asOf,
}, {
  horizon: 30,
  reserve: 100_000,
  alternatives: [{ amount: 250_000 }, { date: '2024-06-08' }],
});
```

Amounts and reserve are integers in minor units. Dates are ISO calendar dates. Set either `horizon` or `endDate`. The default horizon is 30 days and the default reserve is zero. Use up to eight alternatives with a different amount, date, or both. Each alternative independently replaces the proposed debit against the same snapshot and reserve. The date must be on or after the analysis date and inside the horizon. An account and its currency must match. Invalid inputs throw `FinancialError`.

| Level | Criteria in precedence order |
|---|---|
| `high` | Confirmed available funds fall below the amount for a payment today, or the payment forecast contains a negative daily balance. Gap fields show whether the deficit is new, worsened, or already present. |
| `insufficient_data` | Neither high-risk condition is established and a verified ledger balance, a verified available balance, or sufficient projected outflow coverage is missing. Outflow coverage requires usable historical expense modeling or complete known obligations. |
| `medium` | The assessed payment has no projected deficit, and its minimum falls below the requested reserve or its amount exceeds projected availability on a future payment date. |
| `low` | The available data supports the estimate, and no higher criterion applies. |

`availableNow` compares the confirmed current available balance with the amount. For future dates, use it as present-day information. Future availability and `safeSpending` are estimates. Review `warnings` and `missingData` because predicted flows depend on the snapshot.

`baselineForecast` and `paymentForecast` contain the same daily model before and after the debit. `delta` expresses the change in ending balance, minimum, first deficit date and maximum deficit. `cashGap.before` and `cashGap.after` include first negative day, maximum deficit, minimum balance and recovery dates. `safeSpending.amount` is the maximum additional debit on the proposed date against the baseline and requested reserve. A null forecast or amount means the estimate was unavailable. Recommendations are advisory.

## Proposed payment confirmation integration

The banking/UI team can apply this server-side wiring in `src/agent.mjs` after the validated draft revision has been computed in `prepare`, and before returning `explainable` with the payment card. Use the same resolved account, currency, amount and execution date that appear on the card. The demo currently permits approval for the current date only.

```js
// Module imports
import { assessPaymentRisk, FinancialError } from './analytics/index.mjs';
import { normalizeMockBankSnapshot } from './analytics/mock-bank-adapter.mjs';

// In prepare, after payment.presented, with id and fingerprint in scope
const riskCard = { type: 'payment_risk', paymentId: id, revision: fingerprint };
try {
  const profile = bank.profile();
  const snapshot = normalizeMockBankSnapshot({
    asOf: dataset.today,
    profile: { ...profile, accounts: profile.accounts.filter(account => account === payer.id) },
    balances: [bank.balance(payer.id)],
    documents: bank.documents({ docType: 'PAYDOCBY', statusId: STATUS.executed })
      .filter(document => fields(document)[DOC.payer] === payer.id),
  });
  const assessment = assessPaymentRisk(snapshot, {
    accountId: payer.id, currency: 'BYN', date: dataset.today, amount,
  }, { horizon: 30 });
  const { riskLevel, paymentAmount, currency, availableBalance, cashGap, delta,
    recommendations, facts, assumptions, warnings, missingData } = assessment;
  Object.assign(riskCard, {
    riskLevel, paymentAmount, currency, availableBalance, delta, recommendations,
    facts, assumptions, warnings, missingData, alternatives: assessment.alternatives,
    cashGap: cashGap && {
      newGap: cashGap.newGap, worsened: cashGap.worsened,
      firstNegativeDate: cashGap.after.firstNegativeDate, maxDeficit: cashGap.after.maxDeficit,
    },
    safeSpending: assessment.safeSpending.amount,
    baselineDaily: assessment.baselineForecast?.daily.map(({ date, balance }) => ({ date, balance })),
    paymentDaily: assessment.paymentForecast?.daily.map(({ date, balance }) => ({ date, balance })),
  });
} catch (error) {
  if (!(error instanceof BankError || error instanceof FinancialError)) throw error;
  Object.assign(riskCard, {
    riskLevel: 'insufficient_data', paymentAmount: amount, currency: 'BYN',
    availableBalance: null, baselineDaily: null, paymentDaily: null,
    cashGap: null, safeSpending: null, recommendations: [], facts: [], assumptions: [],
    warnings: [{ code: 'ASSESSMENT_UNAVAILABLE' }], missingData: ['riskAssessment'],
  });
}
// Return cards: [riskCard, { type: 'payment', id, revision: fingerprint }]
```

In `src/session.mjs`, add `revision: payment.revision` to each payment view returned by `snapshot`. In `public/cards.js`, render `payment_risk` immediately before the confirmation controls for its matching `paymentId` and `revision`. Show the risk level, proposed amount, current available balance, first deficit date and maximum deficit if present, and the alternative dates or amounts if requested. Show a missing-data message when inputs are unknown. Treat the current balance and the projected deficit as distinct values. An alternative is a comparison only. An explicit user edit must create or refresh the corresponding payment revision, recalculate the assessment, and require a new confirmation and challenge bound to that revision. Keep funds validation and OTP in `src/session.mjs`. Use an authoritative available-balance field when the bank provides it. The current mock supplies a ledger balance only and must display insufficient data unless the forecast establishes high risk.

## Demo fixture

With a verified available balance of 4,800 BYN and a ledger balance of 5,000 BYN, an additional payment of 3,500 BYN followed by a scheduled debit of 2,500 BYN creates a projected shortage of 1,000 BYN. A later receipt of 1,500 BYN restores the balance to 500 BYN. The risk remains high because of the temporary deficit. The automated test verifies the dates, deficit, baseline limit and separately simulated alternatives.
