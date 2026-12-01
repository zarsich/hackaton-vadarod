import SwiftUI

@main
struct SaldoApp: App {
    @StateObject private var bank = BankClient()
    var body: some Scene {
        WindowGroup {
            MobileRoot().environmentObject(bank)
                .environment(\.locale, Locale(identifier:"ru_RU"))
                .tint(Style.violet)
                #if os(macOS)
                .frame(minWidth:360, idealWidth:400, maxWidth:540, minHeight:590)
                #endif
        }
        #if os(macOS)
        .defaultSize(width:400,height:780)
        .windowResizability(.contentSize)
        #endif
    }
}
enum Style {
    static let violet = Color(red:0.39,green:0.24,blue:0.75)
    static let lavender = Color(red:0.94,green:0.92,blue:0.99)
    static let mint = Color(red:0.84,green:0.95,blue:0.89)
    static let peach = Color(red:1,green:0.91,blue:0.84)
    static let ink = Color(red:0.14,green:0.12,blue:0.20)
}
struct Glyph: View {
    let name: String
    var color = Style.violet
    var fill = Style.lavender
    var body: some View {
        Image(systemName:name).font(.system(size:16,weight:.semibold)).foregroundStyle(color)
            .frame(width:36,height:36).background(fill,in:RoundedRectangle(cornerRadius:12))
    }
}
enum MobileTab: String, CaseIterable {
    case agent = "Ассистент", history = "Чаты", business = "Бизнес"
    var symbol: String {
        switch self { case .agent:return "sparkles";case .history:return "bubble.left.and.bubble.right";case .business:return "square.grid.2x2" }
    }
}
struct MobileRoot: View {
    @EnvironmentObject var bank: BankClient
    @State var tab = MobileTab.agent
    @State var settings = false
    @State var input = ""
    @FocusState var typing: Bool
    var body: some View {
        VStack(spacing:0) {
            HStack {
                Text("saldo.").font(.system(size:30,weight:.heavy,design:.rounded)).tracking(-2)
                Spacer()
                Text("Демо").font(.caption.weight(.medium)).padding(.horizontal,9).padding(.vertical,4)
                    .foregroundStyle(Style.violet).background(Style.lavender,in:Capsule())
                Button { settings = true } label: { Image(systemName:"slider.horizontal.3").frame(width:38,height:40) }
                    .accessibilityLabel("Подключение и компания")
            }.padding(.horizontal,19).padding(.vertical,5)
            Divider()
            if let ws = bank.workspace {
                switch tab {
                case .agent: agent(ws)
                case .history: history(ws)
                case .business: BusinessScreen()
                }
            } else {
                VStack(spacing:16) {
                    Image(systemName:"network").font(.largeTitle).foregroundStyle(Style.violet)
                    Text("Подключение к Saldo").font(.title2.bold())
                    if bank.busy { ProgressView() } else {
                        Text("Откройте локальный сервер вашего Mac.").foregroundStyle(.secondary)
                        Button("Настроить подключение") { settings = true }.buttonStyle(.borderedProminent)
                        Button("Повторить") { Task { await bank.perform { try await bank.refresh() } } }
                    }
                }.frame(maxWidth:.infinity,maxHeight:.infinity)
            }
            Divider()
            HStack {
                ForEach(MobileTab.allCases,id:\.self) { item in
                    Button { tab = item; typing = false } label: {
                        VStack(spacing:4) {
                            Image(systemName:item.symbol).font(.system(size:17,weight:.medium))
                            Text(item.rawValue).font(.caption2.weight(.semibold))
                        }.foregroundStyle(tab == item ? Style.violet : Color.secondary)
                            .frame(maxWidth:.infinity,minHeight:47).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
            }.padding(.vertical,4)
        }
        .buttonStyle(.plain)
        .disabled(bank.busy)
        .task {
            if bank.workspace == nil {
                if bank.server.isEmpty { settings = true }
                else { await bank.perform { try await bank.refresh() } }
            }
        }
        .sheet(isPresented:$settings) { ConnectionSheet() }
        .alert("Saldo",isPresented:Binding(get:{bank.issue != nil},set:{if !$0 { bank.issue = nil }})) {
            Button("Закрыть") { bank.issue = nil }
        } message:{Text(bank.issue ?? "")}
    }
    func send(_ text: String, expected: String? = nil) {
        let cleaned = text.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !cleaned.isEmpty,cleaned.count <= 2000 else { return }
        typing = false
        Task { await bank.perform {
            try await bank.send(cleaned,expected:expected)
            input = ""; tab = .agent
        } }
    }
    @ViewBuilder func agent(_ ws: Workspace) -> some View {
        if let chat = bank.chat {
            HStack {
                Text(chat.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                Spacer()
                Button { bank.chat = nil; input = "" } label: { Image(systemName:"square.and.pencil").frame(width:40,height:40) }
                    .accessibilityLabel("Новый чат")
            }.padding(.horizontal,16)
            ScrollViewReader { reader in
                ScrollView {
                    LazyVStack(alignment:.leading,spacing:15) {
                        ForEach(Array(chat.messages.enumerated()),id:\.offset) { index,msg in
                            ChatBubble(message:msg,pending:chat.pending?.id,send:send).id(index)
                        }
                    }.padding(16)
                }.onAppear { reader.scrollTo(chat.messages.count-1,anchor:.bottom) }
                    .onChange(of:chat.messages.count) { _, count in reader.scrollTo(count-1,anchor:.bottom) }
            }
        } else {
            ScrollView {
                VStack(alignment:.leading,spacing:18) {
                    ZStack(alignment:.leading) {
                        RoundedRectangle(cornerRadius:22).fill(LinearGradient(colors:[Style.lavender,Color(red:0.85,green:0.81,blue:0.97)],startPoint:.topLeading,endPoint:.bottomTrailing))
                        GeometryReader { g in
                            Image("Orbit").resizable().scaledToFit().frame(width:g.size.width*0.52,height:g.size.height)
                                .position(x:g.size.width*0.87,y:g.size.height*0.5).accessibilityHidden(true)
                        }
                        VStack(alignment:.leading,spacing:12) {
                            Label("Бизнес-ассистент",systemImage:"sparkles").font(.caption.bold()).foregroundStyle(Style.violet)
                            Text("Добрый день!").font(.system(size:30,weight:.bold,design:.rounded)).foregroundStyle(Style.ink)
                            Text(ws.client.displayName).font(.caption).foregroundStyle(Style.ink).frame(maxWidth:175,alignment:.leading)
                        }.padding(18)
                    }.frame(minHeight:152).clipShape(RoundedRectangle(cornerRadius:22))
                    Text("С чего начнём?").font(.title3.bold())
                    VStack(spacing:0) {
                        shortcut("arrow.triangle.2.circlepath","Повторить платёж","По реквизитам из истории",Style.lavender,Style.violet) {
                            send("Повтори последний платёж " + (ws.parties.first?.name ?? ""))
                        }
                        Divider()
                        shortcut("chart.line.uptrend.xyaxis","Прогноз на декабрь","Хватит ли денег до конца месяца",Style.mint,.green) {
                            send("Хватит ли денег до конца декабря?")
                        }
                        Divider()
                        shortcut("person.2","Сотрудники","Создать рабочую таблицу",Style.peach,.brown) {
                            send("Создай представление для сотрудников")
                        }
                    }.padding(.horizontal,12).overlay(RoundedRectangle(cornerRadius:16).stroke(.quaternary))
                }.padding(16)
            }
        }
        if bank.busy { ProgressView().controlSize(.small).padding(.vertical,4) }
        HStack(alignment:.bottom,spacing:10) {
            TextField("Спросите о финансах…",text:$input,axis:.vertical).lineLimit(1...4).textFieldStyle(.plain).focused($typing)
                .onSubmit { send(input,expected:bank.chat?.pending?.id?.text) }
            Button { send(input,expected:bank.chat?.pending?.id?.text) } label: {
                Image(systemName:"paperplane.fill").foregroundStyle(.white).frame(width:38,height:38).background(Style.violet,in:RoundedRectangle(cornerRadius:12))
            }.disabled(input.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty || input.count > 2000).accessibilityLabel("Отправить")
        }.padding(10).padding(.leading,4).overlay(RoundedRectangle(cornerRadius:17).stroke(Style.violet.opacity(0.35))).padding(.horizontal,14).padding(.vertical,8)
    }
    func shortcut(_ symbol: String,_ title: String,_ sub: String,_ fill: Color,_ color: Color,action:@escaping ()->Void) -> some View {
        Button(action:action) {
            HStack(spacing:12) {
                Glyph(name:symbol,color:color,fill:fill)
                VStack(alignment:.leading,spacing:2) { Text(title).font(.body.weight(.semibold));Text(sub).font(.caption).foregroundStyle(.secondary) }
                Spacer();Image(systemName:"chevron.right").font(.caption).foregroundStyle(.secondary)
            }.padding(.vertical,10).contentShape(Rectangle())
        }
    }
    func history(_ ws: Workspace) -> some View {
        List {
            Button { bank.chat = nil; input = ""; tab = .agent } label:{ Label("Новый чат",systemImage:"square.and.pencil") }
            Section("История чатов") {
                if ws.sessions.isEmpty { Text("Здесь появятся ваши диалоги").foregroundStyle(.secondary) }
                ForEach(ws.sessions) { s in Button {
                    Task { await bank.perform { try await bank.open(s.id); tab = .agent; input = "" } }
                } label:{Label(s.title,systemImage:"bubble.left").padding(.vertical,6)} }
            }
        }.refreshable { await bank.perform { try await bank.refresh() } }
    }
}
struct ChatBubble: View {
    let message: Message
    let pending: RecordKey?
    let send: (String,String?) -> Void
    var body: some View {
        VStack(alignment:.leading,spacing:8) {
            if message.role == "assistant" { Label("Saldo",systemImage:"sparkles").font(.caption.bold()).foregroundStyle(Style.violet) }
            Text(message.content).textSelection(.enabled)
            if let c = message.card {
                if let p = c.row {
                    Text(p.name ?? "Платёж").font(.headline)
                    Text(money(p.amount)).font(.title2.bold())
                    Group {
                        Text(p.purpose ?? "");Text("Документ № \(p.id) · \(p.date ?? "")")
                        Text("Получатель · \(p.to ?? "—")");Text("БИК / УНП · \(p.bic ?? "—") / \(p.unp ?? "—")")
                        Text("Счёт списания · \(p.from ?? "—")")
                    }.font(.caption).textSelection(.enabled)
                    if c.kind == "found" { Button("Повторить платёж") { send("Повтори платёж \(p.name ?? "") № \(p.id)",nil) }.buttonStyle(.bordered) }
                }
                if let left = c.left, let total = c.total, let spend = c.spend {
                    Text(money(left)).font(.title2.bold());Text("Расчётный остаток").font(.caption)
                    Text("Доступно \(money(total))\nРасходы по сценарию \(money(spend))").font(.subheadline)
                }
                if let balances = c.balances { ForEach(balances,id:\.accountNumber) { b in Text("•• \(b.accountNumber.suffix(4))  ·  \(b.balance) BYN") } }
                if let columns = c.columns { Text(columns.joined(separator:" · ")).font(.subheadline) }
                if let id = c.id, id == pending, ["payment","view"].contains(c.kind) {
                    HStack {
                        Button(c.kind == "payment" ? "Подтвердить" : "Создать") { send("Подтверждаю",id.text) }.buttonStyle(.borderedProminent)
                        Button("Отменить") { send("Отмена",id.text) }.buttonStyle(.bordered)
                    }
                }
            }
            if let reason = message.reason {
                DisclosureGroup("Основание ответа") { Text(reason).font(.caption).padding(.top,4) }.font(.caption)
            }
        }
        .padding(12)
        .background(message.role == "user" ? Style.violet.opacity(0.11) : Color.gray.opacity(0.07),in:RoundedRectangle(cornerRadius:15))
        .frame(maxWidth:.infinity,alignment:message.role == "user" ? .trailing : .leading)
    }
}
