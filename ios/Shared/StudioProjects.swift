import Foundation
import SwiftUI

struct StudioProjectThreadView: Codable, Hashable, Identifiable {
    let threadId: String
    let title: String
    let botId: String?
    let botName: String?
    let status: String
    let unread: Bool
    let updatedAt: Double
    let latest: String?
    let attachedAt: Double

    var id: String { threadId }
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
    let importableTagCount: Int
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

private struct StudioProjectImportTagsEnvelope: Codable {
    let created: Int
    let linkedItems: Int
}

private struct StudioProjectRefreshStatusEnvelope: Codable {
    let statusSummary: String
}

private struct StudioProjectLogWorkEnvelope: Codable {
    let entry: StudioProjectWorklogView
}

extension BBClient {
    func studioProjectsList(includeArchived: Bool = false) async throws -> (projects: [StudioProjectSummary], importableTagCount: Int) {
        let env: StudioProjectsListEnvelope = try await rpc("studio", "studio_projects_list", .object([
            "includeArchived": .bool(includeArchived),
        ]))
        return (env.projects, env.importableTagCount)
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

    func studioProjectsImportTags() async throws -> (created: Int, linkedItems: Int) {
        let env: StudioProjectImportTagsEnvelope = try await rpc("studio", "studio_projects_import_tags", .object([:]))
        return (env.created, env.linkedItems)
    }

    func studioProjectRefreshStatus(_ projectId: String) async throws -> String {
        let env: StudioProjectRefreshStatusEnvelope = try await rpc("studio", "studio_projects_refresh_status", .object([
            "projectId": .string(projectId),
        ]))
        return env.statusSummary
    }
}

@MainActor
final class StudioProjectsStore: ObservableObject {
    @Published private(set) var projects: [StudioProjectSummary] = []
    @Published private(set) var importableTagCount: Int = 0
    @Published private(set) var loaded = false
    @Published private(set) var error: String?

    func load(client: BBClient) async {
        do {
            let result = try await client.studioProjectsList(includeArchived: false)
            projects = result.projects
            importableTagCount = result.importableTagCount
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

    func importTags(client: BBClient) async {
        do {
            _ = try await client.studioProjectsImportTags()
            await load(client: client)
        } catch {
            self.error = error.localizedDescription
        }
    }
}
