import Foundation
import SwiftUI

struct Company: Decodable, Identifiable { let id: Int; let name: String
    var displayName: String { name.replacingOccurrences(of: "Индивидуальный предприниматель ", with: "ИП ") }
}
struct Account: Decodable { let account: String; let balance: Double? }
struct Party: Decodable { let name, unp, account: String }
struct Payment: Decodable, Identifiable {
    let id: Int
    let name, from, to, bic, unp, purpose, date, status: String?
    let amount: Double
}
struct TableRow: Decodable, Identifiable { let id: String; let cells: [String] }
struct BusinessTable: Decodable, Identifiable { let id, title, source: String; let columns: [String]; let rows: [TableRow] }
struct ChatSummary: Decodable, Identifiable { let id, title: String; let count: Int }
struct Workspace: Decodable {
    let client: Company
    let companies: [Company]
    let accounts: [Account]
    let documents: [Payment]
    let parties: [Party]
    let sessions: [ChatSummary]
    let views: [BusinessTable]
}
struct RecordKey: Decodable, Equatable {
    let text: String
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let n = try? c.decode(Int.self) { text = String(n) }
        else { text = try c.decode(String.self) }
    }
}
struct BalanceItem: Decodable { let accountNumber, balance: String }
struct AgentCard: Decodable {
    let kind: String
    let id: RecordKey?
    let row: Payment?
    let columns: [String]?
    let balances: [BalanceItem]?
    let total, spend, left: Double?
    let title: String?
}
struct Message: Decodable { let role, content: String; let reason: String?; let card: AgentCard? }
struct Chat: Decodable, Identifiable { let id, title: String; let messages: [Message]; let pending: AgentCard? }
struct ServerFailure: Decodable { let error: String }
struct AppFailure: LocalizedError { let message: String; var errorDescription: String? { message } }
func money(_ value: Double) -> String {
    value.formatted(.number.locale(Locale(identifier:"ru_RU")).precision(.fractionLength(2))) + " BYN"
}

@MainActor final class BankClient: ObservableObject {
    @Published var workspace: Workspace?
    @Published var chat: Chat?
    @Published var busy = false
    @Published var issue: String?
    @Published var server: String
    @Published var client: Int
    private var retry: (key: String, requestID: String)?
    init() {
        #if targetEnvironment(simulator) || os(macOS)
        let defaultServer = "http://127.0.0.1:4317"
        #else
        let defaultServer = ""
        #endif
        server = UserDefaults.standard.string(forKey:"saldo.server") ?? defaultServer
        client = UserDefaults.standard.object(forKey:"saldo.client") as? Int ?? 2000000020
    }

    private func request<T: Decodable>(_ path: String, body: [String:Any]? = nil) async throws -> T {
        guard let base = URL(string:server), let host = base.host,
              ["http","https"].contains(base.scheme?.lowercased()), base.user == nil, base.password == nil,
              host == "localhost" || host.hasSuffix(".local") || host == "127.0.0.1" ||
              Self.privateAddress(host) else {
            throw AppFailure(message:"Введите локальный адрес Mac, например http://mac.local:4318.")
        }
        var req = URLRequest(url:base.appendingPathComponent("api/" + path))
        req.timeoutInterval = 15
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.setValue(String(client), forHTTPHeaderField:"X-Client-Id")
        if let body {
            req.httpMethod = "POST"
            req.setValue("application/json",forHTTPHeaderField:"Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject:body)
        }
        let (data, response) = try await URLSession.shared.data(for:req)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw AppFailure(message:(try? JSONDecoder().decode(ServerFailure.self,from:data))?.error ?? "Сервис недоступен.")
        }
        return try JSONDecoder().decode(T.self,from:data)
    }
    private static func privateAddress(_ host: String) -> Bool {
        let parts = host.split(separator:".").compactMap { UInt8($0) }
        guard parts.count == 4 else { return false }
        return parts[0] == 10 || (parts[0] == 192 && parts[1] == 168) || (parts[0] == 172 && (16...31).contains(parts[1]))
    }
    func perform(_ work: () async throws -> Void) async {
        guard !busy else { return }
        busy = true; defer { busy = false }
        do { try await work() } catch { issue = error.localizedDescription }
    }
    func refresh() async throws { workspace = try await request("workspace") }
    func connect(to address: String, company: Int) async throws {
        let oldServer = server, oldClient = client
        server = address.trimmingCharacters(in:.whitespacesAndNewlines); client = company
        do { try await refresh() } catch { server = oldServer; client = oldClient; throw error }
        chat = nil; retry = nil
        UserDefaults.standard.set(server,forKey:"saldo.server")
        UserDefaults.standard.set(company,forKey:"saldo.client")
    }
    func open(_ id: String) async throws { chat = try await request("sessions/" + id); retry = nil }
    func send(_ text: String, expected: String? = nil) async throws {
        let key = [server,String(client),chat?.id ?? "",text,expected ?? ""].joined(separator:"\n")
        let requestID = retry?.key == key ? retry!.requestID : UUID().uuidString
        retry = (key,requestID)
        var body: [String:Any] = ["text":text,"requestId":requestID]
        if let id = chat?.id { body["sessionId"] = id }
        if let expected { body["expected"] = expected }
        chat = try await request("chat",body:body)
        retry = nil
        do { try await refresh() } catch { issue = "Ответ сохранён. Не удалось обновить обзор компании." }
    }
    func updateView(_ body: [String:Any]) async throws -> BusinessTable {
        let view: BusinessTable = try await request("views",body:body)
        try await refresh()
        return view
    }
}
