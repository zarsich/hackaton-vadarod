import SwiftUI

struct ConnectionSheet: View {
    @EnvironmentObject var bank: BankClient
    @Environment(\.dismiss) var dismiss
    @State private var address = ""
    @State private var company = 2000000020
    @State private var message = ""
    var body: some View {
        VStack(alignment:.leading,spacing:18) {
            HStack { Text("Подключение").font(.title2.bold()); Spacer(); Button("Закрыть") { dismiss() } }
            Text("Сервер Saldo на Mac").font(.headline)
            TextField("http://mac.local:4318",text:$address).textFieldStyle(.roundedBorder)
                #if os(iOS)
                .textInputAutocapitalization(.never).keyboardType(.URL).autocorrectionDisabled()
                #endif
            Text("Для iPhone используйте адрес Mac в той же сети Wi-Fi.").font(.caption).foregroundStyle(.secondary)
            if let ws = bank.workspace { Picker("Компания",selection:$company) { ForEach(ws.companies) { c in Text(c.displayName).tag(c.id) } } }
            if !message.isEmpty { Text(message).font(.caption).foregroundStyle(.red) }
            Button("Подключиться") {
                Task { await bank.perform {
                    do { try await bank.connect(to:address,company:company); dismiss() }
                    catch { message = error.localizedDescription }
                } }
            }.buttonStyle(.borderedProminent).disabled(bank.busy)
        }.padding(22).onAppear { address = bank.server; company = bank.client }
        #if os(iOS)
        .presentationDetents([.medium,.large])
        #else
        .frame(minWidth:340)
        #endif
    }
}

struct BusinessScreen: View {
    @EnvironmentObject var bank: BankClient
    @State private var create = false
    @State private var importSource: String?
    var body: some View {
        NavigationStack {
            List {
                if let ws = bank.workspace {
                    Section("Финансы") {
                        NavigationLink { List(ws.accounts,id:\.account) { a in
                            VStack(alignment:.leading) { Text(a.balance.map(money) ?? "Остаток неизвестен").font(.headline); Text(a.account).font(.caption).textSelection(.enabled) }
                        }.navigationTitle("Счета") } label:{Label("Счета и остатки",systemImage:"wallet.bifold")}
                        NavigationLink { List(ws.documents) { p in
                            VStack(alignment:.leading,spacing:4) { Text(p.name ?? "Платёж").font(.headline);Text(money(p.amount));Text([p.date,p.status,p.purpose].compactMap{$0}.joined(separator:" · ")).font(.caption).foregroundStyle(.secondary) }
                        }.navigationTitle("Операции") } label:{Label("Операции",systemImage:"arrow.left.arrow.right")}
                        NavigationLink { List(ws.parties,id:\.unp) { p in
                            VStack(alignment:.leading) { Text(p.name).font(.headline);Text("УНП "+p.unp);Text(p.account).font(.caption).textSelection(.enabled) }
                        }.navigationTitle("Контрагенты") } label:{Label("Контрагенты",systemImage:"person.2")}
                    }
                    Section("Мои представления") {
                        ForEach(ws.views) { v in NavigationLink { TableScreen(id:v.id) } label:{Label(v.title,systemImage:"tablecells")} }
                        Button { create = true } label:{Label("Создать представление",systemImage:"plus.circle")}
                    }
                    Section("Демо-интеграции") {
                        ForEach([("bitrix","Bitrix24"),("onec","1С")],id:\.0) { source,name in
                            if let existing = ws.views.first(where:{$0.source == source}) {
                                NavigationLink { TableScreen(id:existing.id) } label:{Label(name,systemImage:"link")}
                            } else {
                                Button { importSource = source } label:{Label("Импорт из "+name,systemImage:"square.and.arrow.down")}
                            }
                        }
                    }
                }
            }.navigationTitle("Бизнес")
                .refreshable { await bank.perform { try await bank.refresh() } }
        }
        .sheet(isPresented:$create) { TableEditor() }
        .confirmationDialog("Импортировать три демо-записи?",isPresented:Binding(get:{importSource != nil},set:{if !$0 { importSource = nil }})) {
            if let source = importSource { Button("Импортировать") { Task { await bank.perform { _ = try await bank.updateView(["action":"import","source":source]) } } } }
        }
    }
}
struct TableScreen: View {
    @EnvironmentObject var bank: BankClient
    let id: String
    @State private var editor = false
    @State private var selected: TableRow?
    var body: some View {
        if let v = bank.workspace?.views.first(where:{$0.id == id}) {
            List {
                Button { selected = nil; editor = true } label:{Label("Добавить запись",systemImage:"plus")}
                ForEach(v.rows) { r in
                    Button { selected = r; editor = true } label:{
                        VStack(alignment:.leading,spacing:5) {
                            ForEach(v.columns.indices,id:\.self) { i in
                                Text(v.columns[i]+" · "+(i < r.cells.count ? r.cells[i] : "")).font(i == 0 ? .headline : .subheadline)
                            }
                        }.padding(.vertical,4)
                    }
                }
            }.navigationTitle(v.title).sheet(isPresented:$editor) { TableEditor(table:v,row:selected) }
        }
    }
}
struct TableEditor: View {
    @EnvironmentObject var bank: BankClient
    @Environment(\.dismiss) var dismiss
    var table: BusinessTable?
    var row: TableRow?
    @State private var title = ""
    @State private var columns = ""
    @State private var cells: [String] = []
    @State private var issue = ""
    var body: some View {
        ScrollView {
            VStack(alignment:.leading,spacing:16) {
                HStack { Text(table == nil ? "Новое представление" : "Запись").font(.title2.bold()); Spacer(); Button("Закрыть") { dismiss() } }
                if let v = table {
                    ForEach(cells.indices,id:\.self) { i in TextField(v.columns[i],text:$cells[i]).textFieldStyle(.roundedBorder) }
                } else {
                    TextField("Название представления",text:$title).textFieldStyle(.roundedBorder)
                    TextField("Колонки через запятую",text:$columns).textFieldStyle(.roundedBorder)
                }
                if !issue.isEmpty { Text(issue).font(.caption).foregroundStyle(.red) }
                Button("Сохранить") {
                    Task { await bank.perform {
                        var body: [String:Any]
                        if let v = table {
                            body = ["action":"row","id":v.id,"cells":cells]
                            if let row { body["rowId"] = row.id }
                        } else { body = ["action":"create","title":title,"columns":columns.split(separator:",").map{$0.trimmingCharacters(in:.whitespaces)}] }
                        do { _ = try await bank.updateView(body); dismiss() } catch { issue = error.localizedDescription }
                    } }
                }.buttonStyle(.borderedProminent).disabled(bank.busy)
            }.padding(20)
        }.onAppear { cells = row?.cells ?? Array(repeating:"",count:table?.columns.count ?? 0) }
        #if os(macOS)
        .frame(minWidth:330,minHeight:320)
        #endif
    }
}
