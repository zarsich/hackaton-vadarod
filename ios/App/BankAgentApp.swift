import SwiftUI
import UIKit

@MainActor
final class BankModel: ObservableObject {
    @Published private(set) var engine: BankingEngine
    @Published var issue: String?

    private let defaults: UserDefaults
    private let storageKey = "vadarod.bank-agent.v1"

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let saved = defaults.data(forKey: storageKey).flatMap { try? JSONDecoder().decode(BankData.self, from: $0) }
        engine = saved.map { BankingEngine(data: $0) } ?? BankingEngine()
    }

    func submit(_ text: String) {
        engine.submit(text)
        persist()
    }

    func approve(_ id: UUID) -> Bool {
        do {
            try engine.approve(id)
            return true
        } catch {
            issue = error.localizedDescription
            return false
        }
    }

    func resend(_ id: UUID) throws { try engine.resend(id) }

    func verify(_ id: UUID, code: String) throws {
        try engine.verify(id, submitted: code)
        persist()
    }

    func abandon() { engine.abandonVerification() }

    func cancel(_ id: UUID) {
        do {
            try engine.cancel(id)
            persist()
        } catch {
            issue = error.localizedDescription
        }
    }

    func showOperation(_ id: UUID) {
        engine.showOperation(id)
        persist()
    }

    private func persist() {
        do {
            let value = try JSONEncoder().encode(engine.data)
            defaults.set(value, forKey: storageKey)
        } catch {
            issue = "Не удалось сохранить состояние демосессии."
        }
    }
}

enum BankTheme {
    static let tint = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark ?
            UIColor(red: 0.39, green: 0.84, blue: 0.59, alpha: 1) :
            UIColor(red: 0.03, green: 0.43, blue: 0.24, alpha: 1)
    })
    static let background = Color(uiColor: .systemGroupedBackground)
    static let surface = Color(uiColor: .secondarySystemGroupedBackground)
    static let warning = Color(uiColor: UIColor { traits in
        traits.userInterfaceStyle == .dark ?
            UIColor(red: 1, green: 0.73, blue: 0.34, alpha: 1) :
            UIColor(red: 0.51, green: 0.29, blue: 0.04, alpha: 1)
    })
}

enum BankTab: Hashable { case home, payments, agent, more }

@main
struct BankAgentApp: App {
    @StateObject private var model = BankModel()
    @State private var selection = BankTab.home

    var body: some Scene {
        WindowGroup {
            TabView(selection: $selection) {
                NavigationStack {
                    BankMock(tab: .home) { selection = .agent }
                }
                .tabItem { Label("Главная", systemImage: "house") }.tag(BankTab.home)
                NavigationStack {
                    BankMock(tab: .payments) { selection = .agent }
                }
                .tabItem { Label("Платежи", systemImage: "arrow.left.arrow.right") }.tag(BankTab.payments)
                NavigationStack {
                    AgentView(model: model)
                }
                .tabItem { Label("Агент", systemImage: "sparkles") }.tag(BankTab.agent)
                NavigationStack {
                    BankMock(tab: .more) { selection = .agent }
                }
                .tabItem { Label("Ещё", systemImage: "ellipsis") }.tag(BankTab.more)
            }
            .tint(BankTheme.tint)
        }
    }
}

struct DemoBadge: View {
    var body: some View {
        Text("Демо")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(BankTheme.background, in: Capsule())
    }
}

struct BankMock: View {
    let tab: BankTab
    let openAgent: () -> Void

    private var title: String {
        switch tab {
        case .home: return "СберБизнес"
        case .payments: return "Платежи"
        default: return "Ещё"
        }
    }

    var body: some View {
        List {
            if tab == .home {
                Section("Студия Маяк") {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("На счетах").font(.subheadline).foregroundStyle(.secondary)
                        Text(bankMoney(rubles(185_600))).font(.largeTitle.bold()).monospacedDigit()
                    }
                    .padding(.vertical, 5)
                    LabeledContent("Расчётный · •• 1042", value: bankMoney(rubles(142_800)))
                    LabeledContent("Резервный · •• 8319", value: bankMoney(rubles(42_800)))
                }
                Section("Быстрый доступ") {
                    Label("Платежи", systemImage: "arrow.left.arrow.right")
                    Label("Выписка", systemImage: "list.bullet.rectangle")
                }
            } else if tab == .payments {
                Section("Раздел банка") {
                    Label("Платёж контрагенту", systemImage: "doc.text")
                    Label("Предстоящие платежи", systemImage: "calendar")
                }
            } else {
                Section("О демонстрации") {
                    Text("Вымышленные данные. Сценарии выполняются во вкладке «Агент».")
                        .foregroundStyle(.secondary)
                }
            }
            Section {
                Button(action: openAgent) { Label("Открыть агента", systemImage: "sparkles") }
            } footer: {
                Text("Макет мобильного банка")
            }
        }
        .navigationTitle(title)
        .toolbar { ToolbarItem(placement: .topBarTrailing) { DemoBadge() } }
    }
}

private let ru = Locale(identifier: "ru_RU")

func bankMoney(_ amount: Kopecks) -> String {
    (Decimal(amount) / 100).formatted(.currency(code: "RUB").locale(ru).precision(.fractionLength(0...2)))
}

func bankDay(_ day: Int) -> String {
    DemoBank.date(day).formatted(.dateTime.day().month(.wide).locale(ru).timeZone(.gmt))
}
