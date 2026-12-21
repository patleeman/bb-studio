import Foundation
import SwiftUI

struct StudioProjectThreadView: Codable, Hashable, Identifiable {
    let threadId: String
    let title: String
    let botId: String?
    let botName: String?
    let status: String
    let archived: Bool?
    let unread: Bool
    let updatedAt: Double
    let latest: String?
    let attachedAt: Double

    var id: String { threadId }
    var isArchived: Bool { archived ?? false }
}

struct StudioProjectItemView: Codable, Hashable, Identifiable {
    let itemKey: String
    let pluginId: String
    let itemId: String
    let title: String
    let kind: String
    let updatedAt: Double?
    let attachedAt: Double

    var id: String { itemKey }
}

struct StudioProjectRepoView: Codable, Hashable, Identifiable {
    let bbProjectId: String
    let repoName: String
    let repoPath: String?
    let attachedAt: Double

    var id: String { bbProjectId }
}

struct StudioProjectWorklogView: Codable, Hashable, Identifiable {
    let id: String
    let projectId: String
    let threadId: String?
    let botId: String?
    let botName: String?
    let summary: String
    let createdAt: Double
}

struct StudioProjectNoteView: Codable, Hashable, Identifiable {
    let id: String
    let projectId: String
    let title: String
    let body: String
    let isTask: Bool
    let done: Bool
    let pinned: Bool
    let linkedThreadId: String?
    let createdAt: Double
    let updatedAt: Double
}

struct StudioProjectDigestEntry: Codable, Hashable, Identifiable {
    let time: Double
    let summary: String
    let kind: String

    var id: String { "\(time)-\(summary.prefix(24))" }
}

struct StudioProjectTranscriptMessage: Codable, Hashable, Identifiable {
    let id: String
    let role: String
    let author: String
    let text: String
    let tools: [String]
    let createdAt: Double
}

struct StudioProjectThreadPreview: Codable, Hashable {
    let threadId: String
    let status: String
    let archived: Bool
    let currentActivity: String?
    let pendingPrompt: String?
    let digest: [StudioProjectDigestEntry]
    let messages: [StudioProjectTranscriptMessage]
}

struct StudioProjectAutomationRow: Codable, Hashable, Identifiable {
    let id: String
    let kind: String
    let name: String
    let when: String
    let lastRunAt: Double?
    let lastRun: String?
    let status: String
    let threadId: String?
}

struct StudioProjectSummary: Codable, Hashable, Identifiable {
    let id: String
    let slug: String
    let name: String
    let icon: String?
    let color: String?
    let statusSummary: String
    let briefPageId: String?
    let archivedAt: Double?
    let createdAt: Double
    let updatedAt: Double
    let runningCount: Int
    let needsYouCount: Int
    let failedCount: Int
    let unreadCount: Int
    let threadCount: Int
    let itemCount: Int
    let repoCount: Int
    let threads: [StudioProjectThreadView]
    let groupIds: [String]
}

struct StudioProjectDetail: Codable, Hashable, Identifiable {
    let id: String
    let slug: String
    let name: String
    let icon: String?
    let color: String?
    let statusSummary: String
    let brief: String
    let briefPageId: String?
    let archivedAt: Double?
    let createdAt: Double
    let updatedAt: Double
    let runningCount: Int
    let needsYouCount: Int
    let failedCount: Int
    let unreadCount: Int
    let threadCount: Int
    let itemCount: Int
    let repoCount: Int
    let threads: [StudioProjectThreadView]
    let groupIds: [String]
    let items: [StudioProjectItemView]
    let repos: [StudioProjectRepoView]
    let worklog: [StudioProjectWorklogView]
    let notes: [StudioProjectNoteView]?
}

struct StudioProjectRef: Codable, Hashable, Identifiable {
    let id: String
    let slug: String
    let name: String
    let icon: String?
    let color: String?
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

extension BBClient {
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

    func studioProjectUpdate(_ projectId: String, name: String? = nil, brief: String? = nil, statusSummary: String? = nil) async throws -> StudioProjectDetail {
        var payload: [String: JSONValue] = ["projectId": .string(projectId)]
        if let name { payload["name"] = .string(name) }
        if let brief { payload["brief"] = .string(brief) }
        if let statusSummary { payload["statusSummary"] = .string(statusSummary) }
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

    func studioProjectAutomations() async throws -> [StudioProjectAutomationRow] {
        let env: StudioProjectAutomationTableEnvelope = try await rpc("studio", "bot_automation_table", .object([:]))
        return env.rows
    }
}

@MainActor
final class StudioProjectsStore: ObservableObject {
    @Published private(set) var projects: [StudioProjectSummary] = []
    @Published private(set) var loaded = false
    @Published private(set) var error: String?

    func load(client: BBClient) async {
        do {
            projects = try await client.studioProjectsList(includeArchived: false)
            error = nil
            loaded = true
        } catch {
            self.error = error.localizedDescription
            loaded = true
        }
    }

    func create(name: String, brief: String = "", client: BBClient) async -> StudioProjectDetail? {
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
