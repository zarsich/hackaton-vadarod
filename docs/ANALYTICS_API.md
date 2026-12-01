# FinPilot Financial Intelligence API

Подключение начинается с `src/analytics/index.mjs`. Функции синхронные, детерминированные и работают с переданным снимком. Имена инструментов и карточек ниже предлагаются для интеграции с агентом и веб-клиентом.

## Вход и результат

`normalizeFinancialData(input)` возвращает снимок для остальных функций. Передавайте один снимок одного авторизованного клиента. Для mock-bank можно использовать `normalizeMockBankSnapshot` из `src/analytics/mock-bank-adapter.mjs`, передав ответы GET профиля, балансов и документов. Вызывающая сторона отвечает за получение и авторизацию этого снимка.

```ts
type DateOnly = string // YYYY-MM-DD
type Minor = number // Number.isSafeInteger
type Scope = { accountId?: string; currency?: string }
type Operation = {
  id: string; accountId: string; currency: string; date: DateOnly
  direction: 'in' | 'out'; amount: Minor; counterparty?: string; purpose?: string
}
type SnapshotInput = {
  asOf: DateOnly; clientId: string
  accounts: { id: string; clientId: string; currency: string
    balance: Minor | null; availableBalance?: Minor | null; source?: string }[]
  transactions?: (Operation & { clientId: string; executionDate: DateOnly
    status: 'executed' | 17041; sourceId?: string; category?: string })[]
  obligations?: (Operation & { clientId: string; status: 'scheduled'
    sourceId?: string; category?: string })[]
  coverage?: { historyFrom?: DateOnly; historyTo?: DateOnly
    expensesComplete?: boolean; incomeComplete?: boolean; obligationsComplete?: boolean }
  warnings?: { code: string; message: string; id?: string }[]
  missingData?: string[]
}
type ForecastOptions = Scope & {
  horizon?: number | 'month-end'; endDate?: DateOnly
  variant?: 'base' | 'optimistic' | 'pessimistic'; operations?: Operation[]
}
type Change = { type: 'add'; operation: Operation }
  | { type: 'move'; id: string; date: DateOnly }
  | { type: 'resize'; id: string; amount: Minor }
type Alternative = { id: string; name?: string; variant?: ForecastOptions['variant']; changes?: Change[] }
```

Для операции сумма положительная, знак задаётся направлением. Остатки могут быть отрицательными. Даты операций должны быть реальными календарными датами. Для истории выполняется `date <= executionDate <= asOf`. У обязательства должно быть `date >= asOf`. Признаки полноты ставятся по известному охвату источника. Пропущенный остаток передаётся как `null`.

Для прогноза при нескольких валютах укажите счёт или валюту. Если указаны оба, они должны совпадать. Параметры `horizon` и `endDate` взаимоисключающие. Допустимы 0–366 дней, стандартный горизонт 30. Стартовая строка включена даже при нулевом горизонте. Гипотетические операции входят в область счёта или валюты, попадают в горизонт и имеют уникальные ID. У `move` и `resize` ID берётся из `forecast.operations`. При переносе за горизонт исходная дата исключается из расчёта, а перенос остаётся в пояснениях.

Прогноз возвращает `startDate`, `endDate`, `horizon`, `currency`, `accountIds`, `variant`, `initialBalance`, `expectedIncome`, `expectedExpenses`, `finalBalance`, `minimumBalance`, `minimumDate`, `daily`, `operations` и `quality`. Дневная точка имеет поля `date`, `income`, `expenses`, `balance`, `operations`. Возможные виды операции — `known`, `recurring`, `historical`, `hypothetical`. Для изменённой операции `originalKind` показывает происхождение, а `sourceIds` сохраняет ссылки на данные. Подтверждённое расписание и статистические оценки различаются полем `kind`.

`facts`, `assumptions`, `calculations`, `sources`, `warnings` и `missingData` передаются потребителю вместе с числовым результатом. `explainFinancialResult(result)` формирует пояснение из сохранённого прогноза, симуляции или результата лимита с вложенным прогнозом. Чтение банка при повторном пояснении не требуется.

## Инструменты AI Agent Engine

Агент берёт снимок из доверенного контекста сессии. В таблице приведены параметры инструмента помимо снимка. Транспорт определяется интеграцией. Ошибки `FinancialError` передаются как `{ code, message, details? }`. Общие ошибки для операций со счётом и прогнозом включают `INVALID_OPTIONS`, `INVALID_DATE`, `INVALID_AMOUNT`, `UNKNOWN_ACCOUNT`, `CURRENCY_REQUIRED`, `CURRENCY_MISMATCH`, `MISSING_BALANCE` и `AMOUNT_OVERFLOW`. Приёмы проверки по инструментам указаны ниже.

| Инструмент | Вызов библиотеки | Обязательные параметры | Необязательные параметры | Результат и специальные проверки |
|---|---|---|---|---|
| `financial_forecast` | `forecastCashflow(snapshot, options)` | — | `ForecastOptions` | Прогноз с дневным рядом и пояснениями. При неверном диапазоне `INVALID_HORIZON`, при неверном варианте `INVALID_VARIANT`, при ошибке в операции `DUPLICATE_OPERATION`, `OUTSIDE_HORIZON` или `OPERATION_OUT_OF_SCOPE`. Нет подтверждённого остатка → `MISSING_BALANCE`. |
| `detect_recurring_payments` | `detectRecurringTransactions(snapshot, scope)` | — | `Scope`, без фильтров анализируются все счета по отдельности | Массив серий с `id`, `direction`, `accountId`, `currency`, `counterparty`, `amount`, `nextDate`, `periodicity`, `observationCount`, `transactionIds`, `confidence` и `explanation`. Проверяются форматы фильтров, несовпадающий фильтр даёт пустой результат. `weak` не включается в прогноз. |
| `simulate_expense` | `simulateFinancialDecision(snapshot, { forecastOptions, changes })` | `id: string`, `accountId: string`, `currency: string`, `amount: Minor`, `date: DateOnly` | `name: string`, `forecastOptions: ForecastOptions`, `counterparty: string`, `purpose: string` | Обёртка добавляет `Change` с `type: 'add'` и `direction: 'out'`. Возвращает исходный и изменённый прогноз, разрывы, `delta`, `newRisks`, изменения и рекомендации. Ошибки те же, что у дополнительных операций прогноза, плюс `INVALID_SCENARIO`. |
| `simulate_income` | `simulateFinancialDecision(snapshot, { forecastOptions, changes })` | Те же поля суммы, счёта, валюты, даты и ID, что у `simulate_expense` | Те же параметры, что у `simulate_expense` | Создаёт операцию сценария с `direction: 'in'`. Поля результата и проверки совпадают с `simulate_expense`. Поступление помечается как гипотетическое. |
| `compare_scenarios` | `compareFinancialScenarios(snapshot, scenarios, options)` | — | `scenarios: Alternative[]`, `options: ForecastOptions` | `{ baseline, scenarios: [{ id, name, forecast, cashGaps, delta, recommendations }], warnings }`. По умолчанию три варианта. Список заданных вариантов должен быть непустым. Уникальные ID, известные цели переноса и допустимые даты. Возможны `DUPLICATE_SCENARIO`, `UNKNOWN_OPERATION`, `INVALID_SCENARIO` и ошибки прогноза. |
| `calculate_safe_spending` | `calculateSafeSpending(snapshot, options)` | `accountId`, если без него выбирается несколько счетов | `ForecastOptions`, `date: DateOnly` по умолчанию `asOf`, `reserve: Minor` по умолчанию 0, `allowIncomplete: boolean` | `{ amount, status, date, reserve, availableCap, minimumFromDate, minimumDate, accountId, currency, forecast, cashGaps, … }`. Только один счёт, иначе `ACCOUNT_REQUIRED`. Дата должна быть внутри прогноза. Возможные статусы `estimated`, `already-deficit` с 0 и `insufficient-data` с `null`. |
| `get_financial_risks` | `detectFinancialRisks(snapshot, options)` | — | `ForecastOptions`, `reserve: Minor`, `largePayment: Minor`, `lookaheadDays: number`, `simulation` как ранее вычисленный результат | Массив предупреждений с `id`, `type`, `severity`, `title`, `description`, `relevantDate`, `amount`, `currency`, `evidence`, `suggestedAction`, `assumptions`. Размер резерва неотрицателен, порог платежа положителен, окно 0–366 дней. Несовместимый сценарий → `INVALID_SIMULATION`. При отсутствии остатка возвращается предупреждение о неполноте данных. |
| `analyze_expenses` | `analyzeExpenses(snapshot, options)` | — | `Scope`, `days: number` по умолчанию 30, `endDate: DateOnly` по умолчанию день перед `asOf` | `{ currency, accountIds, current, previous, delta, byCounterparty, byCategory, largest, outliers, recurring, … }`. Окна равной длины. `current` и `previous` содержат `startDate`, `endDate`, `total`, `count`, `complete`. `recurring` содержит `amount`, `otherAmount`, `shareBps`. Период 1–366 дней, конечная дата не позже `asOf`, иначе `INVALID_PERIOD`. При неполных окнах `delta` равно `null`. |

`detectCashGaps(forecast)` дополнительно возвращает `hasGap`, `firstNegativeDate`, `minimumBalance`, `minimumDate`, `maxDeficit`, `totalDeficitDays`, `longestDeficitDays`, `recoveryDate`, `positiveRecoveryDate` и `periods` с вероятными факторами разрыва. `generateRecommendations(forecastOrSimulation, { reserve })` возвращает элементы с `type`, `priority`, `reason`, `metrics`, `expectedEffect`, `limitations` и `assumptions`.

### Примеры вызовов и ответов

Это сокращённые примеры на искусственных данных. Для прогноза и сценариев используется снимок на 1 июня 2024 года с начальным остатком 500 000, доступным 420 000 и известным расходом `rent` на 250 000 от 4 июня. Реестр явных обязательств заявлен полным для выбранного сценария. Примеры регулярности и структуры расходов используют собственную историю.

| Инструмент | Параметры | Фрагмент ответа |
|---|---|---|
| `financial_forecast` | `{ "accountId": "checking", "horizon": 7 }` | `{ "endDate": "2024-06-08", "initialBalance": 500000, "expectedExpenses": 250000, "finalBalance": 250000 }` |
| `detect_recurring_payments` | `{ "accountId": "checking" }` | `[{ "periodicity": "weekly", "amount": 10000, "nextDate": "2024-06-04", "observationCount": 3, "confidence": "medium" }]` |
| `simulate_expense` | `{ "id": "stock", "accountId": "checking", "currency": "BYN", "date": "2024-06-01", "amount": 300000 }` | `{ "delta": { "finalBalance": -300000, "minimumBalance": -300000 }, "modifiedGaps": { "firstNegativeDate": "2024-06-04", "maxDeficit": 50000 } }` |
| `simulate_income` | `{ "id": "sale", "accountId": "checking", "currency": "BYN", "date": "2024-06-07", "amount": 150000 }` | `{ "modified": { "finalBalance": 400000, "minimumBalance": 250000 }, "delta": { "finalBalance": 150000, "minimumBalance": 0 } }` |
| `compare_scenarios` | `{ "options": { "horizon": 7 }, "scenarios": [{ "id": "later", "changes": [{ "type": "move", "id": "rent", "date": "2024-06-10" }] }] }` | `{ "scenarios": [{ "id": "later", "forecast": { "finalBalance": 500000 }, "cashGaps": { "hasGap": false }, "delta": { "finalBalance": 250000 } }] }` |
| `calculate_safe_spending` | `{ "accountId": "checking", "horizon": 7, "reserve": 50000 }` | `{ "status": "estimated", "amount": 200000, "availableCap": 420000, "minimumFromDate": 250000 }` |
| `get_financial_risks` | `{ "accountId": "checking", "reserve": 300000, "horizon": 7 }` | `[{ "type": "reserve", "severity": "medium", "relevantDate": "2024-06-04", "amount": 50000, "currency": "BYN" }]` |
| `analyze_expenses` | `{ "accountId": "checking", "days": 14, "endDate": "2024-05-31" }` | `{ "current": { "total": 10000, "complete": true }, "previous": { "total": 8000, "complete": true }, "delta": 2000 }` |

## Карточки Frontend

Отправляйте суммы в минимальных единицах, даты в `YYYY-MM-DD` и готовые точки ряда. Вывод в валюте и построение графика выполняет клиент. Дефицит, итоговые значения, рекомендации и доли берутся из результата сервера.

| `type` | Предлагаемые поля |
|---|---|
| `cash` | Существующие `from`, `through`, `until`, `count`, `horizon`, `available`, `spent`, `projected`, `remaining`, `currency`, `facts`, `assumptions`. `available` — подтверждённый остаток по прежнему контракту, `spent` — исторические расходы за 30 дней, `projected = Math.round(spent × horizon / 30)`, `remaining = available − projected`. |
| `cashflow` | `{ type, currency, accountIds, startDate, endDate, initialBalance, expectedIncome, expectedExpenses, finalBalance, minimumBalance, minimumDate, daily, cashGaps, facts, assumptions, warnings, missingData }` |
| `simulation` | `{ type, currency, baseline: { daily, finalBalance, minimumBalance }, modified: { daily, finalBalance, minimumBalance }, delta, baselineGaps, modifiedGaps, newRisks, recommendations }` |
| `risk` | `{ type, alerts: FinancialRisk[] }`. Тип причины внутри каждого предупреждения хранится в `alerts[i].type`. |
| `recurring` | `{ type, series: RecurringSeries[] }`. Дата, сумма и уровень надёжности выводятся из каждого элемента. |
| `recommendations` | `{ type, currency, items: Recommendation[] }`. `expectedEffect` может быть `null`. |
| `expense_breakdown` | `{ type, currency, current, previous, delta, byCounterparty, byCategory, largest, outliers, recurring, warnings }`. |

Оставьте построение `cash` на существующем маршруте. Для новой модели добавьте отдельную карточку `cashflow`, когда команда согласует схему. Для сравнения вариантов возьмите `daily` каждого варианта и сопоставьте точки по `date`.

## Подключение

1. В `src/agent.mjs`, в `answer()`, разместите разбор аналитических намерений перед общими ветками прогноза и платежа. Разрешайте счета в рамках сессии. Для mock-bank получите `bank.profile()`, `bank.balance(accountId)` по счетам профиля и `bank.documents({ docType: 'PAYDOCBY', statusId: STATUS.executed })`. Передайте `{ asOf: dataset.today, profile, balances, documents }` в `normalizeMockBankSnapshot`. Указывайте `historyFrom`, `historyTo` и `outgoingComplete: true` только если источник подтверждает полноту после пагинации и фильтров. Передавайте `obligations` только из источника с подтверждённым расписанием.
2. Вызывайте экспорт по таблице инструментов. Для намерения «что будет, если» собирайте `changes` и передавайте их в `simulateFinancialDecision`. Обрабатывайте `FinancialError` в аналитической ветке. Используйте существующий `POST /api/chat` в `server.mjs`; отдельный HTTP-маршрут для модуля не требуется.
3. Сохраните последний результат аналитики в серверном контексте сессии. При смене профиля используется новая сессия через `newSession()` в `src/session.mjs`. Для «Почему?» вызывайте `explainFinancialResult` на сохранённом результате. Оставьте полные структурированные доказательства в серверном контексте, а в текущие `reply.facts` и `reply.assumptions` передавайте строки для `evidence()` в `public/app.js`. Если нужны интерактивные детали, добавьте отдельное отображение структурированных полей на клиенте.
4. В `public/cards.js` зарегистрируйте новые типы в `renderers`. Обычные карточки можно передавать существующим массивом `reply.cards`. Для графика берите пары `{ date, balance }` из `daily`, для сравнения — те же пары из `baseline.daily` и `modified.daily`. Покажите `cashGaps`, предупреждения о полноте данных и статус лимита рядом с цифрами. Если новые карточки будут закрепляемыми виджетами, добавьте их в `widgets` файла `public/shared.js` и сохраните выбранные данные в `state.view`. Действующая карточка `cash` остаётся на прежнем контуре.

### Минимальный исполняемый пример

Код выполняется из корня проекта через `node --input-type=module`. В нём используются искусственные данные и суммы в копейках.

```js
import {
  detectFinancialRisks, explainFinancialResult, forecastCashflow,
  normalizeFinancialData, simulateFinancialDecision,
} from './src/analytics/index.mjs';

const clientId = 'demo';
const asOf = '2024-06-01';
const scope = { accountId: 'checking', currency: 'BYN' };
const data = normalizeFinancialData({
  asOf, clientId,
  accounts: [{ id: scope.accountId, clientId, currency: scope.currency, balance: 500_000 }],
  obligations: [{ ...scope, clientId, id: 'rent', date: '2024-06-04',
    direction: 'out', amount: 250_000, status: 'scheduled' }],
  coverage: { obligationsComplete: true },
});
const forecastOptions = { ...scope, horizon: 7 };
const forecast = forecastCashflow(data, forecastOptions);
const simulation = simulateFinancialDecision(data, {
  forecastOptions,
  changes: [{ type: 'add', operation: {
    ...scope, id: 'purchase', date: asOf, direction: 'out', amount: 300_000,
  } }],
});
const risks = detectFinancialRisks(data, { ...forecastOptions, simulation });
const explanation = explainFinancialResult(simulation);

console.log(forecast.finalBalance, simulation.modified.finalBalance); // 250000, -50000
console.log(risks.find(risk => risk.type === 'simulation-impact')?.relevantDate); // 2024-06-04
console.log(explanation.summary);
```

### Проверка на Windows

Если чистый checkout воспроизводит сбой `assert.ok(missing)` в исходном `test/api.test.mjs`, включите UTF-8 для Python перед запуском. Импортёр базовой версии читает DOCX через `python3`, а Node декодирует его вывод как UTF-8. Настройка действует в текущем сеансе PowerShell.

```powershell
$env:PYTHONUTF8 = '1'
npm.cmd test
```

[Математические методы и воспроизводимый демонстрационный пример](ANALYTICS_METHODS.md)
