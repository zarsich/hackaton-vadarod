import Foundation

enum AgentCard: Codable {
    case accounts([Account])
    case forecast(Forecast)
    case funds(AmountCheck)
    case statement(Statement)
    case draft(UUID)
    case receipt(UUID, Kopecks)
}

struct ChatEntry: Codable, Identifiable {
    let id: UUID
    let user: Bool
    let text: String
    var card: AgentCard?
    var checks: [String] = []
    var suggestions: [String] = []

    static func user(_ text: String) -> Self { Self(id: UUID(), user: true, text: text) }

    static func agent(_ text: String, card: AgentCard? = nil, checks: [String] = [], suggestions: [String] = []) -> Self {
        Self(id: UUID(), user: false, text: text, card: card, checks: checks, suggestions: suggestions)
    }
}

struct OperationFilter: Codable {
    var first: Int?
    var last: Int?
    var accountID: String?
    var recipientIDs: [String] = []
    var outgoing: Bool?
    var amount: Kopecks?
    var search: String?
}

struct PaymentRequest: Codable {
    var recipient: Recipient?
    var accountID: String?
    var amount: Kopecks?
}

extension String {
    fileprivate var normalized: String { lowercased().replacingOccurrences(of: "ё", with: "е") }

    fileprivate func matches(_ pattern: String) -> Bool { range(of: pattern, options: .regularExpression) != nil }

    fileprivate func captures(_ pattern: String) -> [String]? {
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: self, range: NSRange(startIndex..., in: self)) else { return nil }
        return (0..<match.numberOfRanges).map { index in Range(match.range(at: index), in: self).map { String(self[$0]) } ?? "" }
    }

    fileprivate func hasPrefixWord(_ word: String) -> Bool {
        matches("(?<![а-яa-z0-9])\(NSRegularExpression.escapedPattern(for: word))[а-яa-z0-9]*")
    }
}

private func requestAmount(_ text: String, bare: Bool = false) -> Kopecks? {
    let number = #"(?<![\d.,+\-a-z])(-?\d{1,3}(?:[ \u00a0\u202f]\d{3})+|-?\d+)([.,]\d{1,2})?"#
    let amount = text.captures(number + #"\s*(тыс[а-я]*\.?|₽|руб[а-я]*\.?)(?![а-я\d])"#) ??
        (bare ? text.captures(number + #"(?![\d.,\-–])"#) : nil)
    guard let amount else { return nil }
    guard let whole = Int(amount[1].filter { !$0.isWhitespace }), whole >= 0, whole <= 999_999_999,
          !amount[1].hasPrefix("-") else { return 0 }
    let decimals = amount[2].dropFirst()
    let fraction = (Int(decimals) ?? 0) * (decimals.count == 1 ? 10 : 1)
    return (rubles(whole) + fraction) * (amount.count > 3 && amount[3].hasPrefix("тыс") ? 1000 : 1)
}

private func period(_ text: String, future: Bool) -> (Int, Int)? {
    if text.contains("послезавтра") { return (2, 2) }
    if text.contains("позавчера") { return (-2, -2) }
    if text.contains("вчера") { return (-1, -1) }
    if text.contains("завтра") { return (1, 1) }
    if text.contains("сегодня") { return (0, 0) }
    if text.matches(#"(?:прошл|предыдущ)[а-я]* недел"#) { return (-7, -1) }
    if text.matches(#"следующ[а-я]* недел"#) { return (7, 13) }
    if text.matches(#"эт[а-я]+ недел"#) { return (0, future ? 6 : 0) }
    if text.contains("месяц") { return future ? (0, 29) : (-29, 0) }
    if let digits = text.captures(#"(?<!\d)(\d{1,2})\s*(?:дней|дня|день)"#), let count = Int(digits[1]), count > 0 {
        return future ? (0, count - 1) : (1 - count, 0)
    }
    if text.contains("недел") { return future ? (0, 6) : (-6, 0) }
    if let digits = text.captures(#"(?<!\d)(\d{1,2}) мая"#), let day = Int(digits[1]), (1...31).contains(day) {
        return (day - 18, day - 18)
    }
    return nil
}

private func selectedAccount(_ text: String) -> String? {
    if text.matches("резервн|накопительн|8319") { return "reserve" }
    if text.matches("расчетн|основн|1042") { return "operating" }
    return nil
}

private func recipients(in text: String) -> [Recipient] {
    DemoBank.recipients.filter { party in party.aliases.contains { text.hasPrefixWord($0) } }
}

extension BankingEngine {
    mutating func submit(_ input: String) {
        let content = String(input.trimmingCharacters(in: .whitespacesAndNewlines).prefix(1000))
        guard !content.isEmpty else { return }
        data.chat.append(.user(content))
        let response = reply(to: content.normalized)
        data.chat.append(response)
    }

    private mutating func reply(to text: String) -> ChatEntry {
        // The text router never sees or verifies an SMS challenge.
        let codeInChat = text.matches(#"(?:смс|код)[, :—-]*(?:\d[ \u00a0\u202f-]*){6}|^\s*(?:\d[ \u00a0\u202f-]*){6}$"#)
        if codeInChat || text.matches(#"^\s*(?:подтвержда[юй]|одобряю|проведи платеж|отмени платеж|отмени черновик)"#) {
            if codeInChat { data.chat.removeLast() }
            return .agent("Для подтверждения используйте кнопку в карточке. Вводите код только на отдельном экране банка.")
        }
        let moneyQuestion = text.matches("хватит|достаточн|доступность средств")
        let forecastQuestion = text.matches("обязательств|предстоящ[а-я]* платеж|кассов[а-я]* разрыв|прогноз|что.*оплатить|платеж[аи]* на недел")
        let history = text.matches("операци|транзакци|выписк|поступлени|списани|доход|расход")
        let balances = text.matches("остат[ко]|баланс|сколько.*(?:денег|средств)|деньги на счет")
        let payment = text.matches(#"подготов[а-я]*.*(?:платеж|платежк|перевод|оплат)|(?:оплати|заплати|переведи|хочу перевести)\s|(?:черновик|поручение) платеж"#) &&
            !text.matches(#"не\s+(?:подготов|оплати|заплати|переведи)"#)

        if payment { data.paymentRequest = nil; return preparePayment(text, followup: false) }
        if !moneyQuestion && !forecastQuestion && !history && !balances && data.paymentRequest != nil &&
            (requestAmount(text, bare: true) != nil || !recipients(in: text).isEmpty) {
            return preparePayment(text, followup: true)
        }
        data.paymentRequest = nil
        if moneyQuestion, let amount = requestAmount(text) {
            guard amount > 0 else { return .agent(BankError.invalidAmount.localizedDescription) }
            let account = selectedAccount(text).flatMap { self.account($0) } ??
                Account(id: "all", name: "Оба счёта", suffix: "", balance: forecast().balance)
            let check = AmountCheck(amount: amount, account: account)
            return .agent(check.left < 0 ? "Для этой суммы средств не хватит." : "Доступного остатка достаточно.",
                          card: .funds(check), checks: ["Банк: сумма сопоставлена с доступным остатком"])
        }
        if moneyQuestion || forecastQuestion {
            let (start, end) = period(text, future: true) ?? (0, 6)
            let report = forecast(start: start, end: end)
            let next = report.obligations.first?.description
            return .agent(report.left < 0 ? "Без новых поступлений денег на все обязательные платежи не хватит." :
                "Текущих остатков хватает на обязательные платежи за этот период.", card: .forecast(report),
                checks: ["Банк: получены доступные остатки", "Банк: проверены открытые обязательства за период"],
                suggestions: next.map { ["Подготовь платёж: \($0)"] } ?? [])
        }
        let followup = text.matches("^(?:а |только |теперь )") && (period(text, future: false) != nil || selectedAccount(text) != nil)
        if history || (followup && data.lastLookup != nil) { return lookup(text, followup: followup) }
        if balances {
            let accountID = selectedAccount(text)
            let rows = data.accounts.filter { accountID == nil || $0.id == accountID }
            return .agent("Показываю доступный остаток.", card: .accounts(rows), checks: ["Банк: получены доступные остатки"],
                          suggestions: ["Покажи выписку", "Хватит ли денег на обязательные платежи на неделю?"])
        }
        return .agent("Могу проверить остатки или обязательные платежи, найти операцию либо подготовить платёж. С чего начнём?",
                      suggestions: ["Покажи остатки", "Покажи операции с Пикселем", "Подготовь платёж за аренду"])
    }

    private mutating func lookup(_ text: String, followup: Bool) -> ChatEntry {
        var filter = followup ? data.lastLookup ?? OperationFilter() : OperationFilter()
        if let (first, last) = period(text, future: false) { filter.first = first; filter.last = last }
        filter.accountID = selectedAccount(text) ?? filter.accountID
        let parties = recipients(in: text)
        if !parties.isEmpty { filter.recipientIDs = parties.map(\.id); filter.search = nil }
        if text.matches("списани|расход|исходящ") { filter.outgoing = true }
        if text.matches("поступлени|доход|входящ") { filter.outgoing = false }
        if let value = requestAmount(text) {
            guard value > 0 else { return .agent(BankError.invalidAmount.localizedDescription) }
            filter.amount = value
        }
        if let query = text.captures(#"[«“"]([^»”"]+)[»”"]"#)?[1] {
            filter.search = query
        } else if let query = text.captures(#"(?:fp|фп)[ -]?(\d{3})"#)?[1] {
            filter.search = "fp-\(query)"
        } else if parties.isEmpty, let word = text.captures(#"(?:операци[а-я]*|транзакци[а-я]*|поступлени[а-я]*|расход[а-я]*)\s+(?:от|для|с)\s+(?:(?:ооо|ип|ао)\s+)?([а-яa-z]+)"#)?[1],
                  !word.matches("счет|расчетн|резервн|прошл|начал|вчера|сегодня|понедельник|дата") {
            filter.search = word
        }
        data.lastLookup = filter
        let names = DemoBank.recipients.filter { filter.recipientIDs.contains($0.id) }.map(\.name)
        let rows = data.operations.filter { row in
            let periodMatches = row.day >= (filter.first ?? Int.min) && row.day <= (filter.last ?? Int.max)
            let partyMatches = names.isEmpty || names.contains(row.recipient)
            let accountMatches = filter.accountID == nil || filter.accountID == row.accountID
            let directionMatches = filter.outgoing == nil || filter.outgoing == (row.amount < 0)
            let amountMatches = filter.amount == nil || filter.amount == abs(row.amount)
            let searchMatches = filter.search.map { "\(row.recipient) \(row.description)".normalized.contains($0) } ?? true
            return periodMatches && partyMatches && accountMatches && directionMatches && amountMatches && searchMatches
        }
        return .agent(rows.isEmpty ? "По этим условиям операций не нашлось." : "Нашёл операции в банковской выписке.",
                      card: .statement(Statement(operations: rows, title: "Банковская выписка")),
                      checks: ["Банк: выписка отфильтрована по условиям запроса"])
    }

    private mutating func preparePayment(_ text: String, followup: Bool) -> ChatEntry {
        if text.matches(#"завтра|по расписанию|ежемесячно|следующ[а-я]* недел|\d{1,2}\s+мая"#) {
            return .agent("Демо-платёж проводится сразу после ввода кода. Платежи по расписанию пока недоступны.")
        }
        let options = recipients(in: text)
        guard options.count <= 1 else { return .agent("Уточните одного получателя для черновика.") }
        let previous = followup ? data.paymentRequest : nil
        let previousRecipient = previous?.recipient
        let recipient = options.first ?? previousRecipient
        let accountID = selectedAccount(text) ?? previous?.accountID ?? "operating"
        let withoutSuffix = text.replacingOccurrences(of: #"(?:счет[а-я]*\s*(?:№|номер|[*•. ])*\s*|\*\*)(?:1042|8319)(?!\d)"#,
                                                       with: " ", options: .regularExpression)
        let amount = requestAmount(withoutSuffix, bare: true) ?? previous?.amount
        if let amount, amount <= 0 { return .agent(BankError.invalidAmount.localizedDescription) }
        guard let recipient else {
            data.paymentRequest = PaymentRequest(accountID: accountID, amount: amount)
            return .agent("Кому подготовить платёж? Например, «Контур» или «Пиксель».")
        }
        let obligation = data.obligations.first { $0.recipientID == recipient.id && $0.operationID == nil }
        if obligation == nil && text.matches("аренд|налог|зарплат") {
            data.paymentRequest = nil
            return .agent("Подходящего открытого обязательства не нашлось.", suggestions: ["Покажи предстоящие платежи"])
        }
        if let obligation, let amount, amount != obligation.amount {
            return .agent("Эта сумма не совпадает с обязательством. Подготовьте платёж по обязательству без ручной суммы.")
        }
        guard let value = obligation?.amount ?? amount else {
            data.paymentRequest = PaymentRequest(recipient: recipient, accountID: accountID)
            return .agent("Какую сумму перевести получателю \(recipient.name)?")
        }
        do {
            let id = try draft(recipient: recipient, accountID: accountID, amount: value, obligation: obligation)
            data.paymentRequest = nil
            let sufficient = (account(accountID)?.balance ?? 0) >= value
            return .agent(sufficient ? "Подготовил черновик. Проверьте сумму и реквизиты." :
                            "Черновик готов, но средств на выбранном счёте недостаточно.", card: .draft(id),
                          checks: [obligation == nil ? "Банк: получатель найден в демо-справочнике" : "Банк: найдено открытое обязательство",
                                   sufficient ? "Банк: средств на выбранном счёте достаточно" : "Банк: средств на выбранном счёте недостаточно"])
        } catch {
            return .agent(error.localizedDescription)
        }
    }
}
