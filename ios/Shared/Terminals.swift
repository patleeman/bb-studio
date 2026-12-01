import Foundation

// MARK: Terminals

/// A persistent PTY on a machine, scoped to a thread, an environment, or a machine path.
public struct TerminalSession: Decodable, Identifiable, Hashable, Sendable {
    public var id: String
    public var threadId: String?
    public var environmentId: String?
    public var hostId: String
    public var title: String
    public var initialCwd: String
    public var cols: Int
    public var rows: Int
    /// starting, running, disconnected or exited.
    public var status: String
    public var exitCode: Int?
    public var closeReason: String?
    public var createdAt: Double
    public var updatedAt: Double
    public var lastUserInputAt: Double?

    public var statusLabel: String {
        switch status {
        case "exited": exitCode.map { "Exited (\($0))" } ?? "Exited"
        case "disconnected": "Disconnected"
        case "starting": "Starting"
        default: "Running"
        }
    }
}

/// Why a terminal didn't start, in words that say what to do. The server
/// answers 502 when the conversation's host is offline, 504 when it didn't
/// answer in time, and 409 when the conversation has no workspace yet.
public enum TerminalStartError {
    public static func describe(_ error: Error, server: URL) -> String {
        guard let error = error as? BBError else { return BBClient.describe(error, server: server) }
        switch error.status {
        case 502: return "The conversation's machine isn't connected to BB."
        case 504: return "The conversation's machine didn't answer in time."
        case 409 where error.message.localizedCaseInsensitiveContains("environment"): return "This conversation has no workspace yet."
        default: return error.message
        }
    }
}

extension BBClient {
    /// A new shell in the conversation's workspace, on its host.
    public func createTerminal(threadId: String, cols: Int, rows: Int) async throws -> TerminalSession {
        try await post("/api/v1/terminals", [
            "target": ["kind": "thread", "threadId": .string(threadId)],
            "cols": .number(Double(min(max(cols, 1), 500))),
            "rows": .number(Double(min(max(rows, 1), 200))),
        ])
    }

    public func renameTerminal(_ id: String, title: String) async throws {
        let _: TerminalSession = try await patch("/api/v1/terminals/\(id)", ["title": .string(String(title.prefix(200)))])
    }

    /// Replaces it with a fresh shell; the new session has a new id.
    public func restartTerminal(_ id: String) async throws -> TerminalSession {
        try await post("/api/v1/terminals/\(id)/restart", .object([:]))
    }

    public func closeTerminal(_ id: String) async throws {
        let _: TerminalSession = try await post("/api/v1/terminals/\(id)/close", ["mode": "force", "reason": "user"])
    }

    /// The socket that streams a terminal's output from `sinceSeq` and takes its input.
    public func terminalSocketURL(_ id: String, sinceSeq: Int) -> URL {
        var components = URLComponents(url: webSocketURL, resolvingAgainstBaseURL: false)!
        components.path = "/ws/terminals/\(id)"
        components.queryItems = [URLQueryItem(name: "sinceSeq", value: String(sinceSeq))]
        return components.url!
    }
}
