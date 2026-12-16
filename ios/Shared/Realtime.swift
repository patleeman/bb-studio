import Foundation

public enum RealtimeEvent: Sendable {
    /// `{type:"changed", entity, id, changes}` — refetch what changed.
    case changed(entity: String, id: String?, changes: [String])
    /// `{type:"plugin-signal", pluginId, channel, payload}` from `bb.realtime.publish`.
    case pluginSignal(pluginId: String, channel: String, payload: JSONValue)
    /// The socket (re)connected; state may have been missed while it was down.
    case connected
}

/// BB's `/ws` hub. It only says *what* changed; the app refetches over HTTP.
/// Subscriptions are replayed after every reconnect.
@MainActor
public final class BBRealtime {
    private let client: BBClient
    private var task: URLSessionWebSocketTask?
    private var reconnectTask: Task<Void, Never>?
    private var subscriptions: [String: JSONValue] = [:]
    private var listeners: [UUID: (RealtimeEvent) -> Void] = [:]
    private var backoff = ReconnectBackoff()
    /// When the current socket was opened, to tell a stable connection from one that drops at once.
    private var connectedAt: Date?
    /// The socket failed or dropped since `start`: its next open says "connected".
    private var dropped = false
    private var pingTimer: Timer?
    private var running = false
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    public init(client: BBClient) {
        self.client = client
    }

    deinit {
        reconnectTask?.cancel()
        pingTimer?.invalidate()
        task?.cancel(with: .goingAway, reason: nil)
    }

    public func start() {
        guard !running else { return }
        running = true
        reconnectTask?.cancel()
        reconnectTask = nil
        backoff = ReconnectBackoff()
        dropped = false
        connect()
        // Launch and every return to the front (the socket closes in the
        // background): everyone catches up once, socket or not.
        emit(.connected)
    }

    public func stop() {
        running = false
        reconnectTask?.cancel()
        reconnectTask = nil
        pingTimer?.invalidate()
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
    }

    @discardableResult
    public func listen(_ handler: @escaping (RealtimeEvent) -> Void) -> UUID {
        let id = UUID()
        listeners[id] = handler
        return id
    }

    public func removeListener(_ id: UUID) {
        listeners[id] = nil
    }

    public func subscribeThreadList() { subscribe(key: "thread-list", target: ["kind": "thread-list"]) }

    /// Every thread's changes, including "events appended" up to twice a
    /// second for each running agent: on a busy Mac a steady stream that keeps
    /// the radio awake. While nobody touches the phone the list's socket
    /// subscription rests (an open thread keeps its own); back in use it
    /// subscribes again and tells the list's listeners to catch up.
    public func pauseThreadList(_ paused: Bool) {
        let key = "thread-list"
        if paused {
            guard let target = subscriptions.removeValue(forKey: key) else { return }
            write(["type": "unsubscribe", "target": target])
        } else {
            guard subscriptions[key] == nil else { return }
            subscribeThreadList()
            emit(.changed(entity: "thread", id: nil, changes: []))
        }
    }

    public func subscribeThread(_ threadId: String) {
        subscribe(key: "thread:\(threadId)", target: ["kind": "thread-detail", "threadId": .string(threadId)])
    }

    public func unsubscribeThread(_ threadId: String) {
        guard let target = subscriptions.removeValue(forKey: "thread:\(threadId)") else { return }
        write(["type": "unsubscribe", "target": target])
    }

    private func subscribe(key: String, target: JSONValue) {
        subscriptions[key] = target
        write(["type": "subscribe", "target": target])
    }

    private func connect() {
        // A reconnect that was waiting when the socket was stopped and restarted.
        guard running, task == nil else { return }
        let task = URLSession.shared.webSocketTask(with: client.webSocketURL)
        self.task = task
        connectedAt = Date()
        task.resume()
        for target in subscriptions.values { write(["type": "subscribe", "target": target]) }
        receive(on: task)
        pingTimer?.invalidate()
        pingTimer = Timer.scheduledTimer(withTimeInterval: 25, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.write(["type": "ping"]) }
        }
        pingTimer?.tolerance = 5
        // A retry says "connected" once the socket is open again (its first
        // pong), for what the gap missed; not when an attempt starts. Every
        // listener refetches on it, and while the Mac couldn't be reached
        // (asleep, no network) each retry, every 15-30 s, had every screen
        // reload everything. `start` already caught everyone up.
        task.sendPing { [weak self] error in
            Task { @MainActor in
                guard let self, self.task === task else { return }
                if error != nil {
                    task.cancel(with: .abnormalClosure, reason: nil)
                    self.scheduleReconnect()
                    return
                }
                guard self.dropped else { return }
                self.dropped = false
                self.emit(.connected)
            }
        }
    }

    private func receive(on task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            Task { @MainActor in
                guard let self, self.task === task else { return }
                switch result {
                case .success(let message):
                    self.handle(message)
                    self.receive(on: task)
                case .failure:
                    self.scheduleReconnect()
                }
            }
        }
    }

    private func scheduleReconnect() {
        task?.cancel(with: .abnormalClosure, reason: nil)
        task = nil
        dropped = true
        pingTimer?.invalidate()
        pingTimer = nil
        guard running else { return }
        // A socket that connects and drops at once keeps backing off; only one
        // that stayed up a while starts over from a short wait.
        let delay = backoff.delay(afterUptime: connectedAt.map { Date().timeIntervalSince($0) })
        connectedAt = nil
        reconnectTask?.cancel()
        reconnectTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self else { return }
            self.reconnectTask = nil
            self.connect()
        }
    }

    private func handle(_ message: URLSessionWebSocketTask.Message) {
        let data: Data?
        switch message {
        case .string(let text): data = text.data(using: .utf8)
        case .data(let bytes): data = bytes
        @unknown default: data = nil
        }
        guard let data, let json = try? decoder.decode(JSONValue.self, from: data) else { return }
        switch json["type"]?.stringValue {
        case "changed":
            let changes = json["changes"]?.arrayValue?.compactMap(\.stringValue) ?? []
            emit(.changed(entity: json["entity"]?.stringValue ?? "", id: json["id"]?.stringValue, changes: changes))
        case "plugin-signal":
            emit(
                .pluginSignal(
                    pluginId: json["pluginId"]?.stringValue ?? "", channel: json["channel"]?.stringValue ?? "",
                    payload: json["payload"] ?? .null))
        default:
            break
        }
    }

    private func emit(_ event: RealtimeEvent) {
        for listener in listeners.values { listener(event) }
    }

    private func write(_ value: JSONValue) {
        guard let task, let data = try? encoder.encode(value), let text = String(data: data, encoding: .utf8)
        else { return }
        task.send(.string(text)) { [weak self] error in
            guard error != nil else { return }
            Task { @MainActor in
                guard let self, self.task === task else { return }
                task.cancel(with: .abnormalClosure, reason: nil)
                self.scheduleReconnect()
            }
        }
    }
}

/// How long to wait before reconnecting: doubling from 1s up to 30s, with
/// jitter, and starting over only after a connection stayed up for 30s.
struct ReconnectBackoff {
    static let base: TimeInterval = 1
    static let cap: TimeInterval = 30
    static let stableAfter: TimeInterval = 30

    private(set) var attempt = 0

    /// The wait before the next connect, after a connection that lasted
    /// `uptime` (nil if it never opened). `jitter` in 0...1 picks a point in
    /// the upper half of the step.
    mutating func delay(afterUptime uptime: TimeInterval?, jitter: Double = .random(in: 0...1)) -> TimeInterval {
        if let uptime, uptime >= Self.stableAfter { attempt = 0 }
        let step = min(Self.cap, Self.base * pow(2, Double(min(attempt, 16))))
        attempt += 1
        return step / 2 + step / 2 * min(1, max(0, jitter))
    }
}
