import SwiftTerm
import SwiftUI

/// A terminal's socket: URLSession's, or a test's.
protocol TerminalSocket: AnyObject {
    var closeCode: URLSessionWebSocketTask.CloseCode { get }
    func resume()
    func receive(completionHandler: @escaping @Sendable (Result<URLSessionWebSocketTask.Message, any Error>) -> Void)
    func send(_ message: URLSessionWebSocketTask.Message, completionHandler: @escaping @Sendable ((any Error)?) -> Void)
    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?)
}

extension URLSessionWebSocketTask: TerminalSocket {}

/// Streams one BB terminal over its socket into a SwiftTerm view, and sends
/// keystrokes and size changes back. It runs only while live (its tab shown,
/// the app active): `live(false)` closes the socket and its pings, and
/// `live(true)` reopens it from `nextSeq`, so only missed output replays.
@MainActor
final class TerminalConnection: NSObject, ObservableObject, TerminalViewDelegate {
    /// Why the connection stopped for good, until asked again.
    enum Halt: Equatable {
        /// The server has no such terminal (`terminal_not_found`): closed elsewhere, or gone with its host.
        case gone
        /// The server closed the socket as a policy violation (1008), with its reason.
        case refused(String)
    }

    @Published private(set) var session: TerminalSession?
    @Published private(set) var connected = false
    @Published private(set) var halted: Halt?
    @Published var error: String?

    let terminalId: String
    private let client: BBClient
    private let open: (URL) -> TerminalSocket
    weak var view: SwiftTerm.TerminalView?
    private var task: TerminalSocket?
    /// The next output chunk to show, so a reconnect replays only what was missed.
    private(set) var nextSeq = 0
    private(set) var running = false
    private var retryDelay: Double = 1
    private var retry: Task<Void, Never>?
    private var pingTimer: Timer?
    private var pendingSize: (cols: Int, rows: Int)?
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    /// A socket is open and pinging (tests).
    var isOpen: Bool { task != nil && pingTimer != nil }
    /// A reconnect is waiting (tests).
    var isRetrying: Bool { retry != nil }

    init(terminalId: String, client: BBClient,
         open: @escaping (URL) -> TerminalSocket = { URLSession.shared.webSocketTask(with: $0) }) {
        self.terminalId = terminalId
        self.client = client
        self.open = open
    }

    isolated deinit { stop() }

    /// Runs while its tab shows and the app is active; pauses otherwise.
    func live(_ on: Bool) { on ? start() : stop() }

    /// Tries again after a refusal (`Halt.refused`); a gone terminal stays gone.
    func reconnect() {
        guard halted != .gone else { return }
        halted = nil
        error = nil
        start()
    }

    private func start() {
        guard !running, halted == nil else { return }
        running = true
        retryDelay = 1
        connect()
    }

    private func stop() {
        running = false
        retry?.cancel()
        retry = nil
        closeSocket()
    }

    private func closeSocket() {
        pingTimer?.invalidate()
        pingTimer = nil
        task?.cancel(with: .normalClosure, reason: nil)
        task = nil
        connected = false
    }

    private func connect() {
        guard running, task == nil else { return }
        let task = open(client.terminalSocketURL(terminalId, sinceSeq: nextSeq))
        self.task = task
        task.resume()
        receive(on: task)
        pingTimer?.invalidate()
        pingTimer = Timer.scheduledTimer(withTimeInterval: 25, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.write(["type": "ping"]) }
        }
        pingTimer?.tolerance = 5
    }

    private func receive(on task: TerminalSocket) {
        task.receive { [weak self] result in
            Task { @MainActor in
                guard let self, self.task === task else { return }
                switch result {
                case .success(let message):
                    self.handle(message)
                    // A halt closed the socket; nothing more to read.
                    if self.task === task { self.receive(on: task) }
                case .failure:
                    self.dropped(closeCode: task.closeCode)
                }
            }
        }
    }

    private func dropped(closeCode: URLSessionWebSocketTask.CloseCode) {
        closeSocket()
        if closeCode == .policyViolation, halted == nil { halt(.refused(error ?? "The server closed the terminal's connection.")) }
        // An exited or halted terminal has nothing more to say.
        guard running, halted == nil, session?.status != "exited" else { return }
        let delay = retryDelay
        retryDelay = min(retryDelay * 2, 30)
        retry?.cancel()
        retry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self else { return }
            self.retry = nil
            self.connect()
        }
    }

    private func halt(_ why: Halt) {
        halted = why
        stop()
    }

    private func handle(_ message: URLSessionWebSocketTask.Message) {
        let data: Data? =
            switch message {
            case .string(let text): text.data(using: .utf8)
            case .data(let bytes): bytes
            @unknown default: nil
            }
        guard let data, let json = try? decoder.decode(JSONValue.self, from: data) else { return }
        switch json["type"]?.stringValue {
        case "attached":
            connected = true
            error = nil
            retryDelay = 1
            session = json["session"]?.decoded()
            if let size = pendingSize ?? view.map({ ($0.getTerminal().cols, $0.getTerminal().rows) }) {
                resize(cols: size.cols, rows: size.rows)
            }
        case "output":
            guard let chunk = json["chunk"], let seq = chunk["seq"]?.numberValue.map(Int.init),
                let base64 = chunk["dataBase64"]?.stringValue, let bytes = Data(base64Encoded: base64)
            else { return }
            guard seq >= nextSeq else { return }
            nextSeq = seq + 1
            view?.feed(byteArray: ArraySlice([UInt8](bytes)))
        case "session-updated":
            session = json["session"]?.decoded() ?? session
        case "exited":
            session = json["session"]?.decoded() ?? session
            let code = session?.exitCode.map { " with code \($0)" } ?? ""
            view?.feed(text: "\r\n\u{1B}[2m[Process exited\(code)]\u{1B}[0m\r\n")
        case "error":
            if json["code"]?.stringValue == "terminal_not_found" {
                error = nil
                halt(.gone)
            } else {
                error = json["message"]?.stringValue
            }
        default:
            break
        }
    }

    private func write(_ value: JSONValue) {
        guard let task, let data = try? encoder.encode(value), let text = String(data: data, encoding: .utf8)
        else { return }
        task.send(.string(text)) { [weak self] error in
            guard error != nil else { return }
            Task { @MainActor in
                guard let self, self.task === task else { return }
                self.dropped(closeCode: task.closeCode)
            }
        }
    }

    func send(_ bytes: [UInt8]) {
        guard session?.status != "exited" else { return }
        // The server takes at most 64 KB per message.
        var index = 0
        while index < bytes.count {
            let end = min(index + 48 * 1024, bytes.count)
            write(["type": "input", "dataBase64": .string(Data(bytes[index..<end]).base64EncodedString())])
            index = end
        }
    }

    func send(text: String) { send(Array(text.utf8)) }

    private func resize(cols: Int, rows: Int) {
        guard cols > 0, rows > 0 else { return }
        pendingSize = (cols, rows)
        guard connected else { return }
        write(["type": "resize", "cols": .number(Double(min(cols, 500))), "rows": .number(Double(min(rows, 200)))])
    }

    // MARK: TerminalViewDelegate

    nonisolated func send(source: SwiftTerm.TerminalView, data: ArraySlice<UInt8>) {
        let bytes = Array(data)
        MainActor.assumeIsolated { send(bytes) }
    }

    nonisolated func sizeChanged(source: SwiftTerm.TerminalView, newCols: Int, newRows: Int) {
        MainActor.assumeIsolated { resize(cols: newCols, rows: newRows) }
    }

    nonisolated func requestOpenLink(source: SwiftTerm.TerminalView, link: String, params: [String: String]) {
        guard let url = URL(string: link), url.scheme == "http" || url.scheme == "https" else { return }
        MainActor.assumeIsolated { UIApplication.shared.open(url) }
    }

    nonisolated func clipboardCopy(source: SwiftTerm.TerminalView, content: Data) {
        guard let text = String(data: content, encoding: .utf8) else { return }
        MainActor.assumeIsolated { UIPasteboard.general.string = text }
    }

    nonisolated func clipboardRead(source: SwiftTerm.TerminalView) -> Data? { nil }
    nonisolated func setTerminalTitle(source: SwiftTerm.TerminalView, title: String) {}
    nonisolated func hostCurrentDirectoryUpdate(source: SwiftTerm.TerminalView, directory: String?) {}
    nonisolated func scrolled(source: SwiftTerm.TerminalView, position: Double) {}
    nonisolated func bell(source: SwiftTerm.TerminalView) {}
    nonisolated func iTermContent(source: SwiftTerm.TerminalView, content: ArraySlice<UInt8>) {}
    nonisolated func rangeChanged(source: SwiftTerm.TerminalView, startY: Int, endY: Int) {}
}

/// SwiftTerm's view, which draws the screen and brings its own key bar (Esc, Ctrl, Tab, arrows).
private struct TerminalCanvas: UIViewRepresentable {
    let connection: TerminalConnection
    let fontSize: Double
    /// A kept tab behind the shown one (`workbenchTabHidden`).
    let hidden: Bool

    /// The terminal sits in a plain view of its own: SwiftUI owns the root
    /// view's hiding, and its opacity and hit testing stop at UIKit's edge.
    func makeUIView(context: Context) -> UIView {
        let terminal = SwiftTerm.TerminalView(frame: .zero)
        terminal.terminalDelegate = connection
        terminal.nativeBackgroundColor = UIColor(white: 0.07, alpha: 1)
        terminal.nativeForegroundColor = UIColor(white: 0.9, alpha: 1)
        terminal.font = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        // A steady cursor: a blinking one animates for good, in a kept tab too. A program can still ask for a blink.
        terminal.getTerminal().setCursorStyle(.steadyBlock)
        // Named by its terminal: each tab shows its own.
        terminal.accessibilityIdentifier = "terminal-\(connection.terminalId)"
        connection.view = terminal
        let container = UIView()
        container.addSubview(terminal)
        apply(hidden, to: terminal, in: container)
        terminal.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            terminal.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            terminal.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            terminal.topAnchor.constraint(equalTo: container.topAnchor),
            terminal.bottomAnchor.constraint(equalTo: container.bottomAnchor),
        ])
        return container
    }

    func updateUIView(_ container: UIView, context: Context) {
        guard let terminal = connection.view else { return }
        apply(hidden, to: terminal, in: container)
        if terminal.font.pointSize != fontSize {
            terminal.font = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        }
    }

    /// Behind the shown tab: out of reach of touches, VoiceOver and the keyboard.
    private func apply(_ hidden: Bool, to terminal: SwiftTerm.TerminalView, in container: UIView) {
        terminal.isHidden = hidden
        container.isUserInteractionEnabled = !hidden
        if hidden, terminal.isFirstResponder { _ = terminal.resignFirstResponder() }
    }
}

/// One terminal in its Workbench tab, under the conversation's bar: its
/// actions go up to the conversation's ⋯. Restarting starts a new session
/// (a new id), renaming retitles it and closing ends it; the tab follows each.
struct TerminalScreen: View {
    let terminalId: String
    let tab: TerminalTabEvents
    @EnvironmentObject private var app: AppModel
    private let operation = ServerOperation()
    private var client: BBClient { operation.client }
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.workbenchTabHidden) private var hidden
    @StateObject private var connection: TerminalConnection
    @AppStorage("terminalFontSize") private var fontSize = 12.0
    @State private var renaming = false
    @State private var newTitle = ""
    @State private var confirmingClose = false
    @State private var restarting = false

    private var live: Bool { !hidden && scenePhase == .active }

    init(terminalId: String, tab: TerminalTabEvents) {
        self.terminalId = terminalId
        self.tab = tab
        _connection = StateObject(wrappedValue: TerminalConnection(terminalId: terminalId, client: AppModel.shared.client))
    }

    var body: some View {
        TerminalCanvas(connection: connection, fontSize: fontSize, hidden: hidden)
            .background(Color(white: 0.07))
            .overlay(alignment: .top) {
                TerminalBanner(connection: connection, restart: { Task { await restart() } }, closeTab: tab.closed)
            }
            .screenActions(actions)
            // The server keeps the PTY; the socket runs only while the tab shows
            // and the app is active, and catches up when it comes back.
            .onAppear { connection.live(live) }
            .onDisappear { connection.live(false) }
            .onChange(of: live) { _, on in connection.live(on) }
            .alert("Rename terminal", isPresented: $renaming) {
                TextField("Title", text: $newTitle)
                Button("Cancel", role: .cancel) {}
                Button("Rename") { Task { await rename() } }
            }
            .confirmationDialog("Close this terminal?", isPresented: $confirmingClose, titleVisibility: .visible) {
                Button("Close Terminal", role: .destructive) { Task { await close() } }
            } message: {
                Text("Whatever is running in it stops.")
            }
    }

    private var actions: [ScreenAction] {
        [
            ScreenAction(id: "paste", title: "Paste", systemImage: "doc.on.clipboard") {
                UIPasteboard.general.string.map(connection.send(text:))
            },
            ScreenAction(id: "copyOutput", title: "Copy Output", systemImage: "doc.on.doc") { copyScreen() },
            ScreenAction(id: "ctrlC", title: "Send Ctrl-C", systemImage: "xmark.octagon") { connection.send([0x03]) },
            ScreenAction(id: "textSize", title: "Text Size", systemImage: "textformat.size", children: [
                ScreenAction(id: "larger", title: "Larger Text", systemImage: "textformat.size.larger") { fontSize = min(fontSize + 1, 24) },
                ScreenAction(id: "smaller", title: "Smaller Text", systemImage: "textformat.size.smaller") { fontSize = max(fontSize - 1, 8) },
            ]),
            ScreenAction(id: "rename", title: "Rename", systemImage: "pencil") {
                newTitle = connection.session?.title ?? ""
                renaming = true
            },
            ScreenAction(id: "restart", title: "Restart", systemImage: "arrow.clockwise") { Task { await restart() } },
            ScreenAction(id: "close", title: "Close Terminal", systemImage: "xmark", role: .destructive) { confirmingClose = true },
        ]
    }

    private func copyScreen() {
        guard let terminal = connection.view?.getTerminal() else { return }
        let data = terminal.getBufferAsData()
        UIPasteboard.general.string = String(data: data, encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func rename() async {
        let title = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return }
        do {
            try await client.renameTerminal(terminalId, title: title)
            guard app.serverURL == client.baseURL else { return }
            try await tab.renamed(title)
        } catch {
            connection.error = BBClient.describe(error, server: client.baseURL)
        }
    }

    /// One at a time: each restart makes a new session.
    private func restart() async {
        guard !restarting else { return }
        restarting = true
        defer { restarting = false }
        do {
            let id = try await client.restartTerminal(terminalId).id
            guard app.serverURL == client.baseURL else { return }
            try await tab.restarted(id)
        } catch {
            connection.error = BBClient.describe(error, server: client.baseURL)
        }
    }

    /// A terminal the server no longer has (404) is closed already: the tab goes too.
    private func close() async {
        do {
            try await client.closeTerminal(terminalId)
        } catch let error as BBError where error.status == 404 {
        } catch {
            connection.error = BBClient.describe(error, server: client.baseURL)
            return
        }
        guard app.serverURL == client.baseURL else { return }
        tab.closed()
    }
}

/// What the terminal's tab does when the terminal changes. Restart and
/// rename update the tab in Studio and throw when it didn't take.
struct TerminalTabEvents {
    var restarted: (String) async throws -> Void
    var renamed: (String) async throws -> Void
    var closed: () -> Void
}

/// Over the terminal: why it is stopped, or that it is connecting.
private struct TerminalBanner: View {
    @ObservedObject var connection: TerminalConnection
    let restart: () -> Void
    let closeTab: () -> Void

    var body: some View {
        if connection.halted == .gone {
            card("This terminal no longer exists", symbol: "xmark.circle", action: ("Close tab", closeTab))
        } else if case .refused(let reason) = connection.halted {
            card(reason, symbol: "exclamationmark.triangle", action: ("Reconnect", connection.reconnect))
        } else if let error = connection.error {
            notice(error, symbol: "exclamationmark.triangle")
        } else if let session = connection.session, session.status == "exited" {
            card(session.statusLabel, symbol: "stop.circle", action: ("Restart", restart))
        } else if !connection.connected {
            notice("Connecting…", symbol: "antenna.radiowaves.left.and.right")
        }
    }

    private func card(_ text: String, symbol: String, action: (String, () -> Void)) -> some View {
        HStack {
            Label(text, systemImage: symbol)
            Spacer()
            Button(action.0, action: action.1).buttonStyle(.borderedProminent).controlSize(.small)
        }
        .font(.footnote)
        .padding(10)
        .background(.regularMaterial, in: .rect(cornerRadius: 12))
        .padding(8)
    }

    private func notice(_ text: String, symbol: String) -> some View {
        Label(text, systemImage: symbol)
            .font(.footnote)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(.regularMaterial, in: .capsule)
            .padding(8)
    }
}
