import Foundation
import os

public struct BBError: LocalizedError, Sendable {
    public var status: Int
    public var message: String
    public var errorDescription: String? { message }

    public init(status: Int, message: String) {
        self.status = status
        self.message = message
    }
}

extension BBClient {
    /// A message that says what to do, for errors that mean "the server is unreachable".
    public static func describe(_ error: Error, server: URL = storedServerURL) -> String {
        guard let urlError = error as? URLError else { return error.localizedDescription }
        switch urlError.code {
        case .notConnectedToInternet, .dataNotAllowed:
            return "You're offline."
        case .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .timedOut, .networkConnectionLost,
            .secureConnectionFailed:
            return "Can't reach BB at \(server.host() ?? server.absoluteString). Is Tailscale connected?"
        default:
            return urlError.localizedDescription
        }
    }

    /// A superseded request, such as a reload replaced by a newer one. Not worth showing.
    public static func isCancellation(_ error: Error) -> Bool {
        error is CancellationError || (error as? URLError)?.code == .cancelled
    }

    /// Describes `error` for display, returning `nil` for cancelled requests that shouldn't be shown.
    public static func userFacingError(_ error: Error, server: URL? = nil, plugin: String? = nil) -> String? {
        guard !isCancellation(error) else { return nil }
        let resolvedServer = server ?? storedServerURL
        if let plugin { return describe(error, plugin: plugin, server: resolvedServer) }
        return describe(error, server: resolvedServer)
    }

    /// The plugin isn't installed or running, or has no such RPC method: BB answers
    /// 404 (`unknown plugin`, `unknown_method`) or 503 (not running). Handler
    /// failures are 400 or 500, and network errors aren't `BBError`s.
    public static func isMissingRPC(_ error: Error) -> Bool {
        guard let error = error as? BBError else { return false }
        return error.status == 404 || error.status == 503
    }

    /// The RPC does not exist. Unlike 503, this does not mean Studio is temporarily unavailable.
    public static func isUnknownRPC(_ error: Error) -> Bool {
        (error as? BBError)?.status == 404
    }

    /// What a screen says when the plugin it needs isn't installed or running.
    public static func missingPluginMessage(_ plugin: String) -> String { "Install \(plugin) to use this." }

    /// A failed load, as a screen backed by `plugin` shows it: an install prompt
    /// when the plugin is missing, instead of BB's raw 404 or 503 text.
    public static func describe(_ error: Error, plugin: String, server: URL) -> String {
        isMissingRPC(error) ? missingPluginMessage(plugin) : describe(error, server: server)
    }

    /// The request never left the phone or never reached BB, so sending again can't duplicate it.
    /// Timeouts and dropped connections don't count: BB may have acted before the reply was lost.
    public static func neverArrived(_ error: Error) -> Bool {
        guard let code = (error as? URLError)?.code else { return false }
        return [
            .notConnectedToInternet, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed, .dataNotAllowed,
            .internationalRoamingOff, .callIsActive,
        ].contains(code)
    }
}

/// Talks to a BB server over its public API. BB has no client auth: over
/// Tailscale Serve the tailnet is the boundary. Requests send no `Origin`
/// header, which is what BB's browser-request guard expects from native clients.
public final class BBClient: @unchecked Sendable {
    public static var defaultServerURL: URL { ServerScope.defaultURL }
    private static let serverURLKey = "serverURL"

    /// Kept in the app group so the widgets and share extension use the same server.
    public static var storedServerURL: URL {
        get {
            (ServerScope.launchArgument ?? AppGroup.defaults.string(forKey: serverURLKey) ?? UserDefaults.standard.string(forKey: serverURLKey))
                .flatMap(URL.init(string:)) ?? defaultServerURL
        }
        set { AppGroup.defaults.set(newValue.absoluteString, forKey: serverURLKey) }
    }

    public typealias Transport = @Sendable (_ method: String, _ path: String, _ body: Data?) async throws -> (Int, Data)

    public let baseURL: URL
    private let transportLock = OSAllocatedUnfairLock<Transport?>(initialState: nil)
    /// Replaces the network for every request. The watch sets this to relay through the phone.
    public var transport: Transport? {
        get { transportLock.withLock { $0 } }
        set { transportLock.withLock { $0 = newValue } }
    }
    #if DEBUG
    /// Debug fixtures (`StateDemo`): answers for every client without its own `transport`.
    nonisolated(unsafe) public static var demoTransport: Transport?
    /// `-qaEnergyProbe` counts every request by path.
    nonisolated(unsafe) public static var requestProbe: (@Sendable (String) -> Void)?
    #endif
    fileprivate let session: URLSession
    /// Short-lived per-client cache of `/api/v1/system/execution-options` (static
    /// provider/model catalog), keyed by providerId, so opening or swiping between
    /// threads doesn't re-fetch it on every switch.
    private let executionOptionsCache = OSAllocatedUnfairLock<[String: (at: ContinuousClock.Instant, value: ExecutionOptions)]>(initialState: [:])

    private static let defaultSession: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 30
        config.waitsForConnectivity = false
        return URLSession(configuration: config)
    }()

    public init(baseURL: URL = BBClient.storedServerURL, session: URLSession? = nil) {
        self.baseURL = baseURL
        self.session = session ?? Self.defaultSession
    }

    // MARK: Transport

    /// One raw request. Also the unit the Watch relay forwards through the phone.
    public func raw(method: String, path: String, body: Data?) async throws -> (Int, Data) {
        #if DEBUG
        Self.requestProbe?(path)
        #endif
        if let transport { return try await transport(method, path, body) }
        #if DEBUG
        if let demo = Self.demoTransport { return try await demo(method, path, body) }
        #endif
        guard let url = URL(string: path, relativeTo: baseURL) else {
            throw BBError(status: 0, message: "Bad path \(path)")
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("mobile", forHTTPHeaderField: "x-bb-app-surface")
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await session.data(for: request)
        return ((response as? HTTPURLResponse)?.statusCode ?? 0, data)
    }

    private func request<T: Decodable>(_ method: String, _ path: String, body: JSONValue?) async throws -> T {
        let data = try body.map { try JSONEncoder().encode($0) }
        let (status, responseData) = try await raw(method: method, path: path, body: data)
        guard (200..<300).contains(status) else {
            throw BBError(status: status, message: Self.errorMessage(responseData) ?? "HTTP \(status) for \(path)")
        }
        return try JSONDecoder().decode(T.self, from: responseData)
    }

    public func get<T: Decodable>(_ path: String) async throws -> T {
        try await request("GET", path, body: nil)
    }

    public func post<T: Decodable>(_ path: String, _ body: JSONValue? = nil) async throws -> T {
        try await request("POST", path, body: body)
    }

    public func patch<T: Decodable>(_ path: String, _ body: JSONValue) async throws -> T {
        try await request("PATCH", path, body: body)
    }

    public func put<T: Decodable>(_ path: String, _ body: JSONValue) async throws -> T {
        try await request("PUT", path, body: body)
    }

    private struct RPCStatus: Decodable { var ok: Bool }

    private struct RPCResponse<T: Decodable>: Decodable {
        var ok: Bool
        var result: T?
        private enum CodingKeys: String, CodingKey { case ok, result }
        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            ok = try container.decode(Bool.self, forKey: .ok)
            if ok {
                // Even optional results require a result key. Only explicit null means no data.
                result = try container.decode(T.self, forKey: .result)
            } else {
                result = nil
            }
        }
    }

    private struct RPCOptionalResponse<T: Decodable>: Decodable {
        var ok: Bool
        var result: T?
        private enum CodingKeys: String, CodingKey { case ok, result }
        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            ok = try container.decode(Bool.self, forKey: .ok)
            if ok {
                result = try container.decode(T?.self, forKey: .result)
            } else {
                result = nil
            }
        }
    }

    /// Raw RPC call returning HTTP-checked response bytes.
    private func rawRPC(_ pluginId: String, _ method: String, body data: Data) async throws -> (Int, Data) {
        let (status, responseData) = try await raw(
            method: "POST", path: "/api/v1/plugins/\(pluginId)/rpc/\(method)", body: data)
        guard (200..<300).contains(status) else {
            throw BBError(status: status, message: Self.errorMessage(responseData) ?? "\(pluginId).\(method) failed (HTTP \(status))")
        }
        return (status, responseData)
    }

    /// Shared status boundary for ordered RPC results.
    public func rpcData(_ pluginId: String, _ method: String, _ input: JSONValue) async throws -> Data {
        try await rpcData(pluginId, method, body: try JSONEncoder().encode(input))
    }

    /// The same, for an input already encoded as JSON.
    public func rpcData(_ pluginId: String, _ method: String, body data: Data) async throws -> Data {
        let (status, responseData) = try await rawRPC(pluginId, method, body: data)
        let envelope = try JSONDecoder().decode(RPCStatus.self, from: responseData)
        guard envelope.ok else {
            throw BBError(status: status, message: Self.errorMessage(responseData) ?? "\(pluginId).\(method) failed (HTTP \(status))")
        }
        return responseData
    }

    /// Calls a plugin's `bb.rpc` method: `POST /api/v1/plugins/<id>/rpc/<method>` with the raw input as the body.
    /// Decodes `ok` and `result` in a single pass.
    public func rpc<T: Decodable>(_ pluginId: String, _ method: String, _ input: JSONValue = .null) async throws -> T {
        let (status, data) = try await rawRPC(pluginId, method, body: try JSONEncoder().encode(input))
        let envelope = try JSONDecoder().decode(RPCResponse<T>.self, from: data)
        guard envelope.ok, let result = envelope.result else {
            throw BBError(status: status, message: Self.errorMessage(data) ?? "\(pluginId).\(method) failed (HTTP \(status))")
        }
        return result
    }

    /// For methods whose result can be `null`.
    public func rpcIfPresent<T: Decodable>(_ pluginId: String, _ method: String, _ input: JSONValue = .null) async throws -> T? {
        let (status, data) = try await rawRPC(pluginId, method, body: try JSONEncoder().encode(input))
        let envelope = try JSONDecoder().decode(RPCOptionalResponse<T>.self, from: data)
        guard envelope.ok else {
            throw BBError(status: status, message: Self.errorMessage(data) ?? "\(pluginId).\(method) failed (HTTP \(status))")
        }
        return envelope.result
    }

    /// Calls a plugin RPC method whose result payload is discarded.
    public func rpcVoid(_ pluginId: String, _ method: String, _ input: JSONValue = .null) async throws {
        _ = try await rpcData(pluginId, method, input)
    }

    /// Calls a plugin RPC method whose result is an object with a single required field.
    public func rpcField<T: Decodable>(_ pluginId: String, _ method: String, _ input: JSONValue = .null, field: String) async throws -> T {
        let (status, data) = try await rawRPC(pluginId, method, body: try JSONEncoder().encode(input))
        let decoder = JSONDecoder()
        decoder.userInfo[RPCFieldKey.userInfoKey] = field
        let envelope = try decoder.decode(RPCResponse<RPCFieldBox<T>>.self, from: data)
        guard envelope.ok, let result = envelope.result else {
            throw BBError(status: status, message: Self.errorMessage(data) ?? "\(pluginId).\(method) failed (HTTP \(status))")
        }
        return result.value
    }

    /// Calls a plugin RPC method whose result is an object with a single optional field (may be null or absent).
    public func rpcOptionalField<T: Decodable>(_ pluginId: String, _ method: String, _ input: JSONValue = .null, field: String) async throws -> T? {
        let (status, data) = try await rawRPC(pluginId, method, body: try JSONEncoder().encode(input))
        let decoder = JSONDecoder()
        decoder.userInfo[RPCFieldKey.userInfoKey] = field
        let envelope = try decoder.decode(RPCResponse<RPCOptionalFieldBox<T>>.self, from: data)
        guard envelope.ok, let result = envelope.result else {
            throw BBError(status: status, message: Self.errorMessage(data) ?? "\(pluginId).\(method) failed (HTTP \(status))")
        }
        return result.value
    }

    static func errorMessage(_ data: Data) -> String? {
        guard let json = try? JSONDecoder().decode(JSONValue.self, from: data) else {
            return String(data: data, encoding: .utf8).map { String($0.prefix(200)) }
        }
        let error = json["error"]
        return error?["message"]?.stringValue ?? error?.stringValue ?? json["message"]?.stringValue
    }

    // MARK: URLs

    public func webURL(forThread thread: ThreadEntry) -> URL {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        components?.path = "/projects/\(thread.projectId)/threads/\(thread.id)"
        return components?.url ?? baseURL
    }

    public var webSocketURL: URL {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) ?? URLComponents()
        components.scheme = components.scheme == "https" ? "wss" : "ws"
        components.path = "/ws"
        // The thread list's "events appended" (several a second per running
        // agent) only for threads this phone subscribes to; BB Studio's
        // server honours it (`list-quiet.fork.ts`), others ignore it.
        components.queryItems = [URLQueryItem(name: "listEvents", value: "status")]
        return components.url ?? baseURL
    }
}

// MARK: Threads

extension BBClient {
    public func threads(limit: Int = 200) async throws -> [ThreadEntry] {
        try await get("/api/v1/threads?archived=false&limit=\(limit)")
    }

    /// The threads the web sidebar shows, grouped by project.
    public func sidebar() async throws -> SidebarBootstrap {
        try await get("/api/v1/sidebar-bootstrap")
    }

    /// BB's own Thread List's layout choices, which the web sidebar follows.
    public func sidebarPreferences() async throws -> SidebarPreferences {
        struct Envelope: Decodable { var preferences: SidebarPreferences }
        let envelope: Envelope = try await rpc("thread-list", "listPreferences")
        return envelope.preferences
    }

    public func thread(_ id: String) async throws -> ThreadEntry {
        try await get("/api/v1/threads/\(id)")
    }

    public func projects() async throws -> [Project] {
        try await get("/api/v1/projects")
    }

    /// `afterTag` asks for a delta against the snapshot with that `tag`; the server
    /// answers with a full page when it no longer has that snapshot.
    public func timeline(_ threadId: String, before cursor: TimelineCursor? = nil, afterTag: String? = nil, segments: Int = 8)
        async throws -> TimelinePage
    {
        var parts = URLComponents()
        parts.path = "/api/v1/threads/\(threadId)/timeline"
        parts.queryItems = [URLQueryItem(name: "segmentLimit", value: String(segments))]
        if let afterTag, !afterTag.isEmpty {
            parts.queryItems?.append(URLQueryItem(name: "afterTag", value: afterTag))
        }
        if let cursor {
            parts.queryItems?.append(URLQueryItem(name: "beforeAnchorSeq", value: String(cursor.anchorSeq)))
            parts.queryItems?.append(URLQueryItem(name: "beforeAnchorId", value: cursor.anchorId))
        }
        // Some servers decode + as a form space; preserve literal plus signs.
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let path = parts.string else {
            throw BBError(status: 0, message: "Bad timeline path for \(threadId)")
        }
        return try await get(path)
    }

    public struct TurnSummaryDetailsResponse: Codable, Sendable {
        public var rows: [TimelineRow]
    }

    /// Hydrates a collapsed `kind == "turn"` timeline row's child tool calls and thinking steps.
    public func turnSummaryDetails(
        threadId: String,
        turnId: String,
        sourceSeqStart: Int,
        sourceSeqEnd: Int
    ) async throws -> [TimelineRow] {
        var parts = URLComponents()
        parts.path = "/api/v1/threads/\(threadId)/timeline/turn-summary-details"
        parts.queryItems = [
            URLQueryItem(name: "turnId", value: turnId),
            URLQueryItem(name: "sourceSeqStart", value: String(sourceSeqStart)),
            URLQueryItem(name: "sourceSeqEnd", value: String(sourceSeqEnd)),
        ]
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let path = parts.string else {
            throw BBError(status: 0, message: "Bad turn-summary-details path for \(threadId)")
        }
        let response: TurnSummaryDetailsResponse = try await get(path)
        return response.rows
    }

    @discardableResult
    public func send(_ threadId: String, text: String, mentions: [Mention] = []) async throws -> SendResult {
        try await send(threadId, text: text, attachments: [], mentions: mentions)
    }

    /// The newest assistant message in a thread.
    /// The newest assistant reply; `skippingPass` passes over `[PASS]` ones (see SilentOutput).
    public func latestReply(_ threadId: String, skippingPass: Bool = false) async throws -> TimelineRow? {
        try await timeline(threadId, segments: 2).rows.last { $0.isConversation && $0.role == "assistant" && !(skippingPass && $0.isPassReply) }
    }

    /// Polls until the thread stops running with an assistant reply newer than `baselineId`.
    /// Returns nil on timeout.
    public func waitForReply(_ threadId: String, after baselineId: String?, timeout: Duration) async throws -> String? {
        let deadline = ContinuousClock.now + timeout
        try await Task.sleep(for: .seconds(1))
        while ContinuousClock.now < deadline {
            if try await !thread(threadId).isRunning, let reply = try await latestReply(threadId),
                reply.id != baselineId, let text = reply.text
            {
                return text
            }
            try await Task.sleep(for: .seconds(2))
        }
        return nil
    }

    public func stop(_ threadId: String) async throws {
        let _: JSONValue = try await post("/api/v1/threads/\(threadId)/stop")
    }

    public func queuedMessages(_ threadId: String) async throws -> [QueuedMessage] {
        try await get("/api/v1/threads/\(threadId)/queued-messages")
    }

    public func deleteQueued(_ threadId: String, _ id: String) async throws {
        let (status, data) = try await raw(method: "DELETE", path: "/api/v1/threads/\(threadId)/queued-messages/\(id)", body: nil)
        guard (200..<300).contains(status) else {
            throw BBError(status: status, message: Self.errorMessage(data) ?? "HTTP \(status) removing the queued message")
        }
    }

    /// Rewrites a queued message's text. Attachments stay; @-mentions stay
    /// when their text is still there. Fails if it was sent or changed meanwhile.
    /// `original` is the text the editor opened with.
    public func editQueued(_ threadId: String, _ id: String, from original: String, to text: String) async throws {
        let rows: JSONValue = try await get("/api/v1/threads/\(threadId)/queued-messages")
        guard let row = rows.arrayValue?.first(where: { $0["id"]?.stringValue == id }),
            case .number(let updatedAt)? = row["updatedAt"], let content = row["content"]?.arrayValue
        else { throw BBError(status: 404, message: "That message already sent.") }
        let current = content.compactMap { $0["type"]?.stringValue == "text" ? $0["text"]?.stringValue : nil }.joined(separator: "\n")
        guard current == original else { throw BBError(status: 409, message: "That message changed while you were editing it.") }

        // Every old mention's text, in order.
        var mentions: [(label: String, resource: JSONValue)] = []
        for item in content where item["type"]?.stringValue == "text" {
            let itemText = item["text"]?.stringValue ?? ""
            for mention in item["mentions"]?.arrayValue ?? [] {
                guard case .number(let start)? = mention["start"], case .number(let end)? = mention["end"],
                    let resource = mention["resource"], start >= 0, end <= Double(itemText.utf16.count), start < end
                else { continue }
                mentions.append((String(decoding: Array(itemText.utf16)[Int(start)..<Int(end)], as: UTF16.self), resource))
            }
        }
        // Keep each mention whose text still appears, in order.
        var kept: [JSONValue] = [], cursor = text.startIndex
        for mention in mentions {
            guard let range = text.range(of: mention.label, range: cursor..<text.endIndex) else { continue }
            let start = text.utf16.distance(from: text.startIndex, to: range.lowerBound)
            kept.append(["start": .number(Double(start)), "end": .number(Double(start + mention.label.utf16.count)), "resource": mention.resource])
            cursor = range.upperBound
        }
        let textItem: JSONValue = ["type": "text", "text": .string(text), "mentions": .array(kept)]
        var input: [JSONValue] = [], placed = false
        for item in content {
            if item["type"]?.stringValue == "text" {
                if !placed, !text.isEmpty { input.append(textItem) }
                placed = true
            } else {
                input.append(item)
            }
        }
        if !placed, !text.isEmpty { input.insert(textItem, at: 0) }
        guard !input.isEmpty else { throw BBError(status: 400, message: "A queued message can't be empty.") }
        let _: JSONValue = try await patch("/api/v1/threads/\(threadId)/queued-messages/\(id)",
            ["expectedUpdatedAt": .number(updatedAt), "input": .array(input)])
    }

    /// Moves a queued message between two neighbours in the thread's queue.
    public func reorderQueued(_ threadId: String, _ id: String, previous: String?, next: String?) async throws {
        let _: JSONValue = try await patch("/api/v1/threads/\(threadId)/queued-messages/\(id)/order", [
            "previousQueuedMessageId": previous.map(JSONValue.string) ?? .null,
            "nextQueuedMessageId": next.map(JSONValue.string) ?? .null,
        ])
    }

    /// Sends a queued message now. `steer` puts it into the running turn;
    /// `auto` waits for the turn to end if one is running.
    public func sendQueuedNow(_ threadId: String, _ id: String, mode: String = "steer") async throws {
        let _: JSONValue = try await post("/api/v1/threads/\(threadId)/queued-messages/\(id)/send", ["mode": .string(mode)])
    }

    public func clearGoal(_ threadId: String) async throws {
        let _: JSONValue = try await post("/api/v1/threads/\(threadId)/goal/clear")
    }

    public func exitPlanMode(_ threadId: String) async throws {
        let _: JSONValue = try await post("/api/v1/threads/\(threadId)/plan/cancel")
    }

    /// A file attached to a message, as BB's web client loads it. Web URLs pass through.
    public func attachmentURL(projectId: String, path: String) -> URL? {
        if path.hasPrefix("http:") || path.hasPrefix("https:") || path.hasPrefix("data:") { return URL(string: path) }
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        components?.path = "/api/v1/projects/\(projectId)/attachments/content"
        components?.queryItems = [URLQueryItem(name: "path", value: path)]
        return components?.url
    }

    public func markRead(_ threadId: String) async throws {
        let _: JSONValue = try await post("/api/v1/threads/\(threadId)/read")
    }

    public func createThread(projectId: String, text: String, attachments: [JSONValue] = [], options: ExecutionChoice? = nil)
        async throws -> ThreadEntry
    {
        var body: [String: JSONValue] = [
            "projectId": .string(projectId),
            "origin": "app",
            "input": Self.input(text, attachments),
            "environment": ["type": "project-default"],
        ]
        if let options {
            if let providerId = options.providerId { body["providerId"] = .string(providerId) }
            if let model = options.model { body["model"] = .string(model) }
            if let reasoning = options.reasoningLevel { body["reasoningLevel"] = .string(reasoning) }
            if let permissionMode = options.permissionMode { body["permissionMode"] = .string(permissionMode) }
        }
        return try await post("/api/v1/threads", .object(body))
    }

    @discardableResult
    /// `agentNote` goes along as an agent-only item: the agent reads it, the transcript doesn't show it.
    public func send(_ threadId: String, text: String, attachments: [JSONValue], mentions: [Mention] = [], agentNote: String? = nil)
        async throws -> SendResult
    {
        var body: [String: JSONValue] = ["input": Self.input(text, attachments, mentions, agentNote: agentNote), "mode": "queue-if-active"]
        PermissionMode.apply(threadId, to: &body, serverURL: baseURL)
        let result: SendResult = try await post("/api/v1/threads/\(threadId)/send", .object(body))
        PermissionMode.sent(threadId, body, serverURL: baseURL)
        // A turn the user started from the phone: the Bot Live Activity follows it.
        PhoneTurns.record(threadId, serverURL: baseURL)
        return result
    }

    static func input(_ text: String, _ attachments: [JSONValue], _ mentions: [Mention] = [], agentNote: String? = nil) -> JSONValue {
        var input = attachments
        if !text.isEmpty {
            input.append(["type": "text", "text": .string(text), "mentions": .array(Mention.ranges(in: text, mentions))])
        }
        if let agentNote, !agentNote.isEmpty {
            input.append(["type": "text", "text": .string(agentNote), "mentions": [], "visibility": "agent-only"])
        }
        return .array(input)
    }

    // MARK: Thread management

    public func archive(_ threadId: String) async throws {
        let _: JSONValue = try await post("/api/v1/threads/\(threadId)/archive-all")
    }

    /// Permanent. BB refuses when the thread has child threads, and the error says so.
    public func delete(_ threadId: String, withChildren: Bool = false) async throws {
        let body = try JSONEncoder().encode(["childThreadsConfirmed": .bool(withChildren)] as JSONValue)
        let (status, data) = try await raw(method: "DELETE", path: "/api/v1/threads/\(threadId)", body: body)
        guard (200..<300).contains(status) else {
            throw BBError(status: status, message: Self.errorMessage(data) ?? "HTTP \(status) deleting the thread")
        }
    }

    public func unarchive(_ threadId: String) async throws {
        let _: JSONValue = try await post("/api/v1/threads/\(threadId)/unarchive")
    }

    public func rename(_ threadId: String, title: String?) async throws {
        let _: JSONValue = try await patch("/api/v1/threads/\(threadId)", ["title": .from(title)])
    }

    /// Title and message search; needs at least two non-space characters.
    public func search(_ query: String, limit: Int = 20) async throws -> ThreadSearchResults {
        var parts = URLComponents()
        parts.path = "/api/v1/threads/search"
        parts.queryItems = [URLQueryItem(name: "query", value: query), URLQueryItem(name: "limitPerGroup", value: String(limit))]
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let path = parts.string else {
            throw BBError(status: 0, message: "Bad search query")
        }
        return try await get(path)
    }

    // MARK: New-thread options

    /// Fetches `/api/v1/system/execution-options`. Pickers omit `cachedFor` so
    /// permission ceiling, sign-in state, and custom models are always fresh;
    /// display-only labels (e.g. `ThreadView`'s model chip) opt into a TTL cache.
    public func executionOptions(providerId: String? = nil, cachedFor maxAge: Duration? = nil) async throws -> ExecutionOptions {
        let key = providerId ?? ""
        if let maxAge {
            let now = ContinuousClock.now
            if let hit = executionOptionsCache.withLock({ $0[key] }), now - hit.at < maxAge {
                return hit.value
            }
        }
        var path = "/api/v1/system/execution-options"
        if let providerId {
            var parts = URLComponents()
            parts.path = path
            parts.queryItems = [URLQueryItem(name: "providerId", value: providerId)]
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            path = parts.string ?? path
        }
        let fetched: ExecutionOptions = try await get(path)
        executionOptionsCache.withLock { $0[key] = (ContinuousClock.now, fetched) }
        return fetched
    }

    public func projectDefaults(_ projectId: String) async throws -> ExecutionChoice? {
        if let resolved: ExecutionChoice = try? await get("/api/v1/projects/\(projectId)/new-thread-execution"),
           let providerId = resolved.providerId, !providerId.isEmpty {
            return resolved
        }
        return try await get("/api/v1/projects/\(projectId)/default-execution-options")
    }

    // MARK: Attachments

    private static func sanitizedHeaderParam(_ value: String) -> String {
        value
            .replacingOccurrences(of: "\"", with: "")
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")
    }

    private func uploadRequest(projectId: String, boundary: String) throws -> URLRequest {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        components?.path = "/api/v1/projects/\(projectId)/attachments"
        guard let url = components?.url else {
            throw BBError(status: 0, message: "Bad upload URL for project \(projectId)")
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 120
        request.setValue("mobile", forHTTPHeaderField: "x-bb-app-surface")
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        return request
    }

    private func decodeUploadResponse(_ responseData: Data, response: URLResponse, fallbackName: String) throws -> JSONValue {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw BBError(status: status, message: Self.errorMessage(responseData) ?? "Upload failed (HTTP \(status))")
        }
        let uploaded = try JSONDecoder().decode(JSONValue.self, from: responseData)
        guard let type = uploaded["type"]?.stringValue, let path = uploaded["path"]?.stringValue else {
            throw BBError(status: status, message: "Unexpected upload response")
        }
        if type == "localImage" { return ["type": "localImage", "path": .string(path)] }
        var file: [String: JSONValue] = ["type": "localFile", "path": .string(path), "name": uploaded["name"] ?? .string(fallbackName)]
        if let size = uploaded["sizeBytes"] { file["sizeBytes"] = size }
        if let mime = uploaded["mimeType"] { file["mimeType"] = mime }
        return .object(file)
    }

    /// Uploads one file to a project; returns the prompt input that references it.
    /// Must be the project of the thread the message goes to. HEIC is rejected, so send JPEG.
    public func upload(projectId: String, data: Data, name: String, mimeType: String) async throws -> JSONValue {
        let boundary = "bbgo-\(UUID().uuidString)"
        let safeName = Self.sanitizedHeaderParam(name)
        let safeMime = Self.sanitizedHeaderParam(mimeType)
        var body = Data()
        body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(safeName)\"\r\n".utf8))
        body.append(Data("Content-Type: \(safeMime)\r\n\r\n".utf8))
        body.append(data)
        body.append(Data("\r\n--\(boundary)--\r\n".utf8))
        let request = try uploadRequest(projectId: projectId, boundary: boundary)
        let (responseData, response) = try await session.upload(for: request, from: body)
        return try decodeUploadResponse(responseData, response: response, fallbackName: name)
    }

    /// Streams a file from disk into a temporary multipart body file and uploads it
    /// without buffering the entire payload in RAM (important for Share Extension memory limits).
    public func upload(projectId: String, fileURL: URL, name: String, mimeType: String) async throws -> JSONValue {
        let boundary = "bbgo-\(UUID().uuidString)"
        let safeName = Self.sanitizedHeaderParam(name)
        let safeMime = Self.sanitizedHeaderParam(mimeType)
        let tempURL = FileManager.default.temporaryDirectory.appendingPathComponent("bbgo-upload-\(UUID().uuidString).multipart")
        defer { try? FileManager.default.removeItem(at: tempURL) }

        FileManager.default.createFile(atPath: tempURL.path, contents: nil)
        let writer = try FileHandle(forWritingTo: tempURL)
        do {
            try writer.write(contentsOf: Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(safeName)\"\r\nContent-Type: \(safeMime)\r\n\r\n".utf8))
            let reader = try FileHandle(forReadingFrom: fileURL)
            defer { try? reader.close() }
            while let chunk = try reader.read(upToCount: 256 * 1024), !chunk.isEmpty {
                try writer.write(contentsOf: chunk)
            }
            try writer.write(contentsOf: Data("\r\n--\(boundary)--\r\n".utf8))
            try writer.close()
        } catch {
            try? writer.close()
            throw error
        }

        let request = try uploadRequest(projectId: projectId, boundary: boundary)
        let (responseData, response) = try await session.upload(for: request, fromFile: tempURL)
        return try decodeUploadResponse(responseData, response: response, fallbackName: name)
    }
}

// MARK: Talk
//
// Talk is built into Studio (`recordings.*`).

extension BBClient {
    public func createRecording(kind: String, threadId: String?, projectId: String?) async throws -> Recording {
        let input: JSONValue = ["kind": .string(kind), "projectId": .from(projectId), "threadId": .from(threadId)]
        return try await self.rpc("studio", Studio.Method.recordings_recording_create, input)
    }

    public func putSegment(
        recordingId: String, sessionId: String, index: Int, startedAt: Int, durationMs: Int, mimeType: String,
        audio: Data
    ) async throws {
        let input: JSONValue = [
            "recordingId": .string(recordingId), "sessionId": .string(sessionId), "index": .from(index),
            "startedAt": .from(startedAt), "durationMs": .from(durationMs), "mimeType": .string(mimeType),
            "audioBase64": .string(audio.base64EncodedString()),
        ]
        try await rpcVoid("studio", Studio.Method.recordings_segment_put, input)
    }

    @discardableResult
    public func setRecordingState(_ id: String, _ status: String) async throws -> Recording {
        let input: JSONValue = ["id": .string(id), "status": .string(status)]
        return try await self.rpc("studio", Studio.Method.recordings_recording_state, input)
    }

    public func heartbeat(_ id: String) async throws {
        try await rpcVoid("studio", Studio.Method.recordings_recording_heartbeat, ["id": .string(id)])
    }

    public func recording(_ id: String) async throws -> RecordingDetail {
        let input: JSONValue = ["id": .string(id)]
        return try await self.rpc("studio", Studio.Method.recordings_recording_get, input)
    }

    /// One segment's audio, as it was recorded: WebM/Opus from a browser, MP4/AAC from the phone.
    public func recordingAudio(_ id: String, segment: String) async throws -> Data {
        var query = URLComponents()
        query.queryItems = [URLQueryItem(name: "recording", value: id), URLQueryItem(name: "segment", value: segment)]
        let root = "/api/v1/plugins/studio/http/recordings/audio"
        let path = root + "?" + (query.percentEncodedQuery ?? "")
        let (status, data) = try await raw(method: "GET", path: path, body: nil)
        guard (200..<300).contains(status) else {
            throw BBError(status: status, message: Self.errorMessage(data) ?? "HTTP \(status) for the segment's audio")
        }
        return data
    }

    public func recordings(limit: Int = 50) async throws -> [Recording] {
        try await rpcField("studio", Studio.Method.recordings_recordings_list, ["limit": .from(limit)], field: "recordings")
    }
}

private enum RPCFieldKey {
    static let userInfoKey = CodingUserInfoKey(rawValue: "BBClient.rpcField")!

    struct DynamicKey: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }
        init?(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }
}

private struct RPCFieldBox<T: Decodable>: Decodable {
    let value: T

    init(from decoder: Decoder) throws {
        guard let field = decoder.userInfo[RPCFieldKey.userInfoKey] as? String,
              let key = RPCFieldKey.DynamicKey(stringValue: field) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Missing RPC field key"))
        }
        let container = try decoder.container(keyedBy: RPCFieldKey.DynamicKey.self)
        value = try container.decode(T.self, forKey: key)
    }
}

private struct RPCOptionalFieldBox<T: Decodable>: Decodable {
    let value: T?

    init(from decoder: Decoder) throws {
        guard let field = decoder.userInfo[RPCFieldKey.userInfoKey] as? String,
              let key = RPCFieldKey.DynamicKey(stringValue: field) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Missing RPC field key"))
        }
        let container = try decoder.container(keyedBy: RPCFieldKey.DynamicKey.self)
        value = try container.decodeIfPresent(T.self, forKey: key)
    }
}

extension PermissionMode {
    /// Adds the pending mode to a send body.
    static func apply(_ threadId: String, to body: inout [String: JSONValue], serverURL: URL) {
        guard let mode = pending(threadId, serverURL: serverURL) else { return }
        body["permissionMode"] = .string(mode)
        body["executionInputSources"] = ["permissionMode": "explicit"]
    }

    /// The message carried it; from now on the thread has it.
    static func sent(_ threadId: String, _ body: [String: JSONValue], serverURL: URL) {
        if case .string(let mode)? = body["permissionMode"], pending(threadId, serverURL: serverURL) == mode { setPending(nil, for: threadId, serverURL: serverURL) }
    }
}
