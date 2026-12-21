import Foundation
import SwiftUI

public struct StudioProjectThreadView: Codable, Hashable, Sendable, Identifiable {
    public let threadId: String
    public let title: String
    public let botId: String?
    public let botName: String?
    public let status: String
    public let archived: Bool?
    public let unread: Bool
    public let updatedAt: Double
    public let latest: String?
    public let attachedAt: Double

    public var id: String { threadId }
    public var isArchived: Bool { archived ?? false }
}

public struct StudioProjectItemView: Codable, Hashable, Sendable, Identifiable {
    public let itemKey: String
    public let pluginId: String
    public let itemId: String
    public let title: String
    public let kind: String
    public let updatedAt: Double?
    public let attachedAt: Double

    public var id: String { itemKey }
}

public struct StudioProjectRepoView: Codable, Hashable, Sendable, Identifiable {
    public let bbProjectId: String
    public let repoName: String
    public let repoPath: String?
    public let attachedAt: Double

    public var id: String { bbProjectId }
}

public struct StudioProjectWorklogView: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let projectId: String
    public let threadId: String?
    public let botId: String?
    public let botName: String?
    public let summary: String
    public let createdAt: Double
}

public struct StudioProjectNoteView: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let projectId: String
    public let title: String
    public let body: String
    public let isTask: Bool
    public let done: Bool
    public let pinned: Bool
    public let linkedThreadId: String?
    public let createdAt: Double
    public let updatedAt: Double
}

public struct StudioProjectDigestEntry: Codable, Hashable, Sendable, Identifiable {
    public let time: Double
    public let summary: String
    public let kind: String

    public var id: String { "\(time)-\(summary.prefix(24))" }
}

public struct StudioProjectTranscriptMessage: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let role: String
    public let author: String
    public let text: String
    public let tools: [String]
    public let createdAt: Double
}

public struct StudioProjectThreadPreview: Codable, Hashable, Sendable {
    public let threadId: String
    public let status: String
    public let archived: Bool
    public let currentActivity: String?
    public let pendingPrompt: String?
    public let digest: [StudioProjectDigestEntry]
    public let messages: [StudioProjectTranscriptMessage]
}

public struct StudioProjectAutomationRow: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let kind: String
    public let name: String
    public let when: String
    public let lastRunAt: Double?
    public let lastRun: String?
    public let status: String
    public let threadId: String?
    public let studioProjectId: String?
}

public struct StudioProjectSummary: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let slug: String
    public let name: String
    public let icon: String?
    public let color: String?
    public let statusSummary: String
    public let briefPageId: String?
    public let defaultBotId: String?
    public let archivedAt: Double?
    public let createdAt: Double
    public let updatedAt: Double
    public let runningCount: Int
    public let needsYouCount: Int
    public let failedCount: Int
    public let unreadCount: Int
    public let threadCount: Int
    public let itemCount: Int
    public let repoCount: Int
    public let threads: [StudioProjectThreadView]
    public let groupIds: [String]
}

public struct StudioProjectDetail: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let slug: String
    public let name: String
    public let icon: String?
    public let color: String?
    public let statusSummary: String
    public let brief: String
    public let briefPageId: String?
    public let defaultBotId: String?
    public let archivedAt: Double?
    public let createdAt: Double
    public let updatedAt: Double
    public let runningCount: Int
    public let needsYouCount: Int
    public let failedCount: Int
    public let unreadCount: Int
    public let threadCount: Int
    public let itemCount: Int
    public let repoCount: Int
    public let threads: [StudioProjectThreadView]
    public let groupIds: [String]
    public let items: [StudioProjectItemView]
    public let repos: [StudioProjectRepoView]
    public let worklog: [StudioProjectWorklogView]
    public let notes: [StudioProjectNoteView]?
}

public struct StudioProjectRef: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let slug: String
    public let name: String
    public let icon: String?
    public let color: String?
}

private struct StudioProjectsListEnvelope: Codable {
    let projects: [StudioProjectSummary]
}

private struct StudioProjectDetailEnvelope: Codable {
    let project: StudioProjectDetail?
}

private struct StudioProjectCreatedEnvelope: Codable {
    let project: StudioProjectDetail
}

private struct StudioProjectsForThreadEnvelope: Codable {
    let projects: [StudioProjectRef]
}

private struct StudioProjectOkEnvelope: Codable {
    let ok: Bool
}

private struct StudioProjectRefreshStatusEnvelope: Codable {
    let statusSummary: String
}

private struct StudioProjectLogWorkEnvelope: Codable {
    let entry: StudioProjectWorklogView
}

private struct StudioProjectNoteEnvelope: Codable {
    let note: StudioProjectNoteView
}

private struct StudioProjectThreadPreviewEnvelope: Codable {
    let preview: StudioProjectThreadPreview
}

private struct StudioProjectAutomationTableEnvelope: Codable {
    let rows: [StudioProjectAutomationRow]
}

public extension BBClient {
    func studioProjectsList(includeArchived: Bool = false) async throws -> [StudioProjectSummary] {
        let env: StudioProjectsListEnvelope = try await rpc("studio", "studio_projects_list", .object([
            "includeArchived": .bool(includeArchived),
        ]))
        return env.projects
    }

    func studioProjectGet(_ projectId: String) async throws -> StudioProjectDetail? {
        let env: StudioProjectDetailEnvelope = try await rpc("studio", "studio_projects_get", .object([
            "projectId": .string(projectId),
        ]))
        return env.project
    }

    func studioProjectCreate(name: String, brief: String = "") async throws -> StudioProjectDetail {
        let env: StudioProjectCreatedEnvelope = try await rpc("studio", "studio_projects_create", .object([
            "name": .string(name),
            "brief": .string(brief),
        ]))
        return env.project
    }

    func studioProjectUpdate(_ projectId: String, name: String? = nil, brief: String? = nil, statusSummary: String? = nil, defaultBotId: String?? = nil) async throws -> StudioProjectDetail {
        var payload: [String: JSONValue] = ["projectId": .string(projectId)]
        if let name { payload["name"] = .string(name) }
        if let brief { payload["brief"] = .string(brief) }
        if let statusSummary { payload["statusSummary"] = .string(statusSummary) }
        if let defaultBotId {
            payload["defaultBotId"] = defaultBotId.map { .string($0) } ?? .null
        }
        let env: StudioProjectCreatedEnvelope = try await rpc("studio", "studio_projects_update", .object(payload))
        return env.project
    }

    func studioProjectAttachThread(projectId: String, threadId: String) async throws {
        let _: StudioProjectOkEnvelope = try await rpc("studio", "studio_projects_attach_thread", .object([
            "projectId": .string(projectId),
            "threadId": .string(threadId),
        ]))
    }

    func studioProjectDetachThread(projectId: String, threadId: String) async throws {
        let _: StudioProjectOkEnvelope = try await rpc("studio", "studio_projects_detach_thread", .object([
            "projectId": .string(projectId),
            "threadId": .string(threadId),
        ]))
    }

    func studioProjectsForThread(_ threadId: String) async throws -> [StudioProjectRef] {
        let env: StudioProjectsForThreadEnvelope = try await rpc("studio", "studio_projects_for_thread", .object([
            "threadId": .string(threadId),
        ]))
        return env.projects
    }

    func studioProjectLogWork(projectId: String, summary: String) async throws -> StudioProjectWorklogView {
        let env: StudioProjectLogWorkEnvelope = try await rpc("studio", "studio_projects_log_work", .object([
            "projectId": .string(projectId),
            "summary": .string(summary),
        ]))
        return env.entry
    }

    func studioProjectRefreshStatus(_ projectId: String) async throws -> String {
        let env: StudioProjectRefreshStatusEnvelope = try await rpc("studio", "studio_projects_refresh_status", .object([
            "projectId": .string(projectId),
        ]))
        return env.statusSummary
    }

    func studioProjectThreadPreview(projectId: String, threadId: String, limit: Int = 14) async throws -> StudioProjectThreadPreview {
        let env: StudioProjectThreadPreviewEnvelope = try await rpc("studio", "studio_projects_thread_preview", .object([
            "projectId": .string(projectId),
            "threadId": .string(threadId),
            "limit": .number(Double(limit)),
        ]))
        return env.preview
    }

    func studioProjectReplyThread(threadId: String, text: String) async throws {
        let _: StudioProjectOkEnvelope = try await rpc("studio", "studio_projects_reply_thread", .object([
            "threadId": .string(threadId),
            "text": .string(text),
        ]))
    }

    func studioProjectThreadArchive(threadId: String, archived: Bool) async throws {
        let _: StudioProjectOkEnvelope = try await rpc("studio", "studio_projects_thread_archive", .object([
            "threadId": .string(threadId),
            "archived": .bool(archived),
        ]))
    }

    func studioProjectThreadStop(threadId: String) async throws {
        let _: StudioProjectOkEnvelope = try await rpc("studio", "studio_projects_thread_stop", .object([
            "threadId": .string(threadId),
        ]))
    }

    func studioProjectNoteCreate(
        projectId: String,
        title: String,
        body: String = "",
        isTask: Bool = false,
        pinned: Bool = false,
        linkedThreadId: String? = nil
    ) async throws -> StudioProjectNoteView {
        var payload: [String: JSONValue] = [
            "projectId": .string(projectId),
            "title": .string(title),
            "body": .string(body),
            "isTask": .bool(isTask),
            "pinned": .bool(pinned),
        ]
        if let linkedThreadId { payload["linkedThreadId"] = .string(linkedThreadId) }
        let env: StudioProjectNoteEnvelope = try await rpc("studio", "studio_projects_note_create", .object(payload))
        return env.note
    }

    func studioProjectNoteUpdate(
        noteId: String,
        title: String? = nil,
        body: String? = nil,
        isTask: Bool? = nil,
        done: Bool? = nil,
        pinned: Bool? = nil,
        linkedThreadId: String?? = nil
    ) async throws -> StudioProjectNoteView {
        var payload: [String: JSONValue] = ["noteId": .string(noteId)]
        if let title { payload["title"] = .string(title) }
        if let body { payload["body"] = .string(body) }
        if let isTask { payload["isTask"] = .bool(isTask) }
        if let done { payload["done"] = .bool(done) }
        if let pinned { payload["pinned"] = .bool(pinned) }
        if let linkedThreadId {
            payload["linkedThreadId"] = linkedThreadId.map { .string($0) } ?? .null
        }
        let env: StudioProjectNoteEnvelope = try await rpc("studio", "studio_projects_note_update", .object(payload))
        return env.note
    }

    func studioProjectNoteDelete(noteId: String) async throws {
        let _: StudioProjectOkEnvelope = try await rpc("studio", "studio_projects_note_delete", .object([
            "noteId": .string(noteId),
        ]))
    }

    func studioProjectAutomations(botId: String? = nil) async throws -> [StudioProjectAutomationRow] {
        var payload: [String: JSONValue] = [:]
        if let botId { payload["botId"] = .string(botId) }
        let env: StudioProjectAutomationTableEnvelope = try await rpc("studio", "bot_automation_table", .object(payload))
        return env.rows
    }
}

@MainActor
public final class StudioProjectsStore: ObservableObject {
    @Published public private(set) var projects: [StudioProjectSummary] = []
    @Published public private(set) var loaded = false
    @Published public private(set) var error: String?

    public init() {}

    public func load(client: BBClient) async {
        do {
            projects = try await client.studioProjectsList(includeArchived: false)
            error = nil
            loaded = true
        } catch {
            self.error = error.localizedDescription
            loaded = true
        }
    }

    public func create(name: String, brief: String = "", client: BBClient) async -> StudioProjectDetail? {
        do {
            let created = try await client.studioProjectCreate(name: name, brief: brief)
            await load(client: client)
            return created
        } catch {
            self.error = error.localizedDescription
            return nil
        }
    }
}
