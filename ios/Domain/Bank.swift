import Foundation

typealias Kopecks = Int

func rubles(_ amount: Int) -> Kopecks { amount * 100 }

struct Account: Codable, Identifiable {
    let id: String
    let name: String
    let suffix: String
    var balance: Kopecks
}

struct Recipient: Codable, Identifiable {
    let id: String
    let name: String
    let suffix: String
    let aliases: [String]
}

struct Operation: Codable, Identifiable {
    let id: UUID
    let day: Int
    let accountID: String
    let recipient: String
    let description: String
    let amount: Kopecks
}

struct Obligation: Codable, Identifiable {
    let id: String
    let recipientID: String
    let day: Int
    let description: String
    let amount: Kopecks
    var operationID: UUID?
}

struct Payment: Codable, Identifiable {
    enum Status: String, Codable { case draft, cancelled, paid }

    let id: UUID
    let recipient: Recipient
    let accountID: String
    let description: String
    let amount: Kopecks
    let obligationID: String?
    var status: Status = .draft
    var operationID: UUID?
}

struct Forecast: Codable {
    let start: Int
    let end: Int
    let balance: Kopecks
    let obligations: [Obligation]

    var due: Kopecks { obligations.reduce(0) { $0 + $1.amount } }
    var left: Kopecks { balance - due }
}

struct AmountCheck: Codable {
    let amount: Kopecks
    let account: Account
    var left: Kopecks { account.balance - amount }
}

struct Statement: Codable {
    let operations: [Operation]
    let title: String

    var received: Kopecks { operations.filter { $0.amount > 0 }.reduce(0) { $0 + $1.amount } }
    var spent: Kopecks { operations.filter { $0.amount < 0 }.reduce(0) { $0 - $1.amount } }
}

enum DemoBank {
    // Number of days relative to Monday, May 18, 2026.
    static let today = 0
    private static let anchor = Date(timeIntervalSince1970: 1_779_062_400)

    static func date(_ day: Int) -> Date { anchor.addingTimeInterval(Double(day) * 86_400) }

    static let recipients = [
        Recipient(id: "rent", name: "ООО «Контур»", suffix: "4902", aliases: ["контур", "аренд"]),
        Recipient(id: "print", name: "ООО «Пиксель»", suffix: "2617", aliases: ["пиксел", "типограф"]),
        Recipient(id: "north", name: "Студия «Север»", suffix: "0364", aliases: ["север"]),
        Recipient(id: "forma", name: "Бюро «Форма»", suffix: "7075", aliases: ["форма", "форме", "форму", "формы"]),
        Recipient(id: "atlas", name: "Атлас Кофе", suffix: "1186", aliases: ["атлас"]),
        Recipient(id: "tax", name: "Единый налоговый счёт", suffix: "1900", aliases: ["налог", "енс"]),
        Recipient(id: "team", name: "Команда", suffix: "2205", aliases: ["зарплат", "команд"]),
    ]

    static func fresh() -> BankData {
        let accounts = [
            Account(id: "operating", name: "Расчётный счёт", suffix: "1042", balance: rubles(142_800)),
            Account(id: "reserve", name: "Резервный счёт", suffix: "8319", balance: rubles(42_800)),
        ]
        let entries: [(Int, Int, Int, String)] = [
            (0, 1, -12_400, "Печать образцов"), (-3, 2, 40_000, "Аванс по счёту FP-104"),
            (-4, 4, 48_000, "Оплата счёта FP-102"), (-5, 1, -8_600, "Материалы для презентации"),
            (-6, 3, 22_000, "Оплата счёта FP-099"), (-7, 0, -48_500, "Аренда за апрель"),
        ]
        return BankData(accounts: accounts, operations: entries.map { day, party, amount, purpose in
            Operation(id: UUID(), day: day, accountID: "operating", recipient: recipients[party].name,
                      description: purpose, amount: rubles(amount))
        }, obligations: [
            Obligation(id: "rent-may", recipientID: "rent", day: 1, description: "Аренда студии за май", amount: rubles(48_500)),
            Obligation(id: "tax-may", recipientID: "tax", day: 3, description: "Налоговый платёж", amount: rubles(62_500)),
            Obligation(id: "team-may", recipientID: "team", day: 4, description: "Зарплата команды", amount: rubles(84_000)),
        ])
    }
}

struct BankData: Codable {
    var accounts: [Account]
    var operations: [Operation]
    var obligations: [Obligation]
    var payments: [Payment] = []
    var chat: [ChatEntry] = []
    var lastLookup: OperationFilter?
    var paymentRequest: PaymentRequest?
}

struct DemoSMS: Identifiable {
    let id: UUID
    let paymentID: UUID
    let code: String
    let sentAt: Date
    var attempts: Int = 3
    let sends: Int

    static let phone = "•• 42"
    var expiresAt: Date { sentAt.addingTimeInterval(120) }
    var resendAt: Date { sentAt.addingTimeInterval(15) }
}

enum BankError: LocalizedError {
    case missingDraft, closedObligation, insufficientFunds, missingCode, expiredCode
    case wrongCode(Int), locked, waitToResend, resendLimit, invalidAmount

    var errorDescription: String? {
        switch self {
        case .missingDraft: return "Этот черновик недоступен."
        case .closedObligation: return "Это обязательство уже закрыто."
        case .insufficientFunds: return "На выбранном счёте недостаточно средств. Выберите другой счёт или сумму."
        case .missingCode: return "Сначала одобрите черновик и получите код."
        case .expiredCode: return "Срок действия кода истёк. Запросите новый."
        case .wrongCode(let attempts): return "Неверный код. Осталось попыток: \(attempts)."
        case .locked: return "Попытки закончились. Запросите новый код."
        case .waitToResend: return "Новый код можно запросить через 15 секунд после отправки."
        case .resendLimit: return "Лимит отправок исчерпан. Закройте экран и снова одобрите черновик."
        case .invalidAmount: return "Введите положительную сумму в рублях, например 12 500 ₽."
        }
    }
}

struct BankingEngine {
    var data: BankData
    private(set) var sms: DemoSMS?

    init(data: BankData = DemoBank.fresh()) { self.data = data }

    func account(_ id: String) -> Account? { data.accounts.first { $0.id == id } }
    func payment(_ id: UUID) -> Payment? { data.payments.first { $0.id == id } }

    func forecast(start: Int = 0, end: Int = 6) -> Forecast {
        Forecast(start: start, end: end, balance: data.accounts.reduce(0) { $0 + $1.balance },
                 obligations: data.obligations.filter { $0.operationID == nil && (start...end).contains($0.day) })
    }

    mutating func draft(recipient: Recipient, accountID: String, amount: Kopecks, obligation: Obligation?) throws -> UUID {
        guard amount > 0 && amount <= rubles(999_999_999) else { throw BankError.invalidAmount }
        let description = obligation?.description ?? "Перевод контрагенту"
        if let existing = data.payments.first(where: {
            $0.status == .draft && $0.recipient.id == recipient.id && $0.accountID == accountID &&
            $0.amount == amount && $0.obligationID == obligation?.id
        }) { return existing.id }
        let payment = Payment(id: UUID(), recipient: recipient, accountID: accountID, description: description,
                              amount: amount, obligationID: obligation?.id)
        data.payments.append(payment)
        return payment.id
    }

    func canApprove(_ payment: Payment) -> Bool { (try? validation(payment.id)) != nil }

    private func validation(_ id: UUID) throws -> (paymentIndex: Int, accountIndex: Int, obligationIndex: Int?) {
        guard let paymentIndex = data.payments.firstIndex(where: { $0.id == id && $0.status == .draft }) else {
            throw BankError.missingDraft
        }
        let payment = data.payments[paymentIndex]
        var obligationIndex: Int?
        if let obligationID = payment.obligationID {
            guard let index = data.obligations.firstIndex(where: {
                $0.id == obligationID && $0.operationID == nil && $0.amount == payment.amount &&
                $0.recipientID == payment.recipient.id
            }) else { throw BankError.closedObligation }
            obligationIndex = index
        }
        guard let accountIndex = data.accounts.firstIndex(where: { $0.id == payment.accountID && $0.balance >= payment.amount }) else {
            throw BankError.insufficientFunds
        }
        return (paymentIndex, accountIndex, obligationIndex)
    }

    @discardableResult
    mutating func approve(_ id: UUID, now: Date = .now, code: () -> String = BankingEngine.code) throws -> DemoSMS {
        _ = try validation(id)
        if let sms, sms.paymentID == id { return sms }
        let next = DemoSMS(id: UUID(), paymentID: id, code: code(), sentAt: now, sends: 1)
        sms = next
        return next
    }

    mutating func resend(_ id: UUID, now: Date = .now, code: () -> String = BankingEngine.code) throws {
        _ = try validation(id)
        guard let current = sms, current.paymentID == id else { throw BankError.missingCode }
        guard current.sends < 3 else { throw BankError.resendLimit }
        guard now >= current.resendAt else { throw BankError.waitToResend }
        let candidate = code()
        let next = candidate == current.code ? String(candidate == "999999" ? 100000 : (Int(candidate) ?? 100000) + 1) : candidate
        sms = DemoSMS(id: UUID(), paymentID: id, code: next, sentAt: now, sends: current.sends + 1)
    }

    @discardableResult
    mutating func verify(_ id: UUID, submitted: String, now: Date = .now) throws -> Operation {
        guard let current = sms, current.paymentID == id else { throw BankError.missingCode }
        guard now < current.expiresAt else { throw BankError.expiredCode }
        guard current.attempts > 0 else { throw BankError.locked }
        guard submitted == current.code else {
            let remaining = current.attempts - 1
            sms?.attempts = remaining
            throw remaining > 0 ? BankError.wrongCode(remaining) : BankError.locked
        }
        let (paymentIndex, accountIndex, obligationIndex) = try validation(id)
        let payment = data.payments[paymentIndex]
        let operation = Operation(id: UUID(), day: DemoBank.today, accountID: payment.accountID, recipient: payment.recipient.name,
                                  description: payment.description, amount: -payment.amount)
        data.accounts[accountIndex].balance -= payment.amount
        data.payments[paymentIndex].status = .paid
        data.payments[paymentIndex].operationID = operation.id
        if let obligationIndex { data.obligations[obligationIndex].operationID = operation.id }
        data.operations.insert(operation, at: 0)
        sms = nil
        data.chat.append(.agent("Демо-платёж проведён. Операция появилась в выписке.", card: .receipt(id, data.accounts[accountIndex].balance),
                                checks: ["Банк: проверен код из СМС", "Банк: остаток проверен повторно; списание внесено в выписку"]))
        return operation
    }

    mutating func abandonVerification() { sms = nil }

    mutating func cancel(_ id: UUID) throws {
        guard let index = data.payments.firstIndex(where: { $0.id == id && $0.status == .draft }) else {
            throw BankError.missingDraft
        }
        if sms?.paymentID == id { sms = nil }
        data.payments[index].status = .cancelled
        data.chat.append(.agent("Черновик отменён. Денег со счёта не списано."))
    }

    mutating func showOperation(_ paymentID: UUID) {
        guard let id = payment(paymentID)?.operationID, let row = data.operations.first(where: { $0.id == id }) else { return }
        data.chat.append(.agent("Вот операция из выписки.", card: .statement(Statement(operations: [row], title: "Операция по платежу"))))
    }

    private static func code() -> String { String(Int.random(in: 100_000...999_999)) }
}
