import Foundation
import SwiftUI

struct CouncilMemberSpec: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var name: String
    var providerId: String
    var model: String?
    var reasoningLevel: String?
    var instructions: String?

    init(
        id: String = UUID().uuidString,
        name: String,
        providerId: String,
        model: String? = nil,
        reasoningLevel: String? = nil,
        instructions: String? = nil
    ) {
        self.id = id
        self.name = name
        self.providerId = providerId
        self.model = model
        self.reasoningLevel = reasoningLevel
        self.instructions = instructions
    }

    func toJSON() -> JSONValue {
        .object(omittingNil: [
            "id": .string(id),
            "name": .string(name),
            "providerId": .string(providerId),
            "model": model.flatMap { $0.isEmpty ? nil : .string($0) },
            "reasoningLevel": reasoningLevel.flatMap { $0.isEmpty ? nil : .string($0) },
            "instructions": instructions.flatMap { $0.isEmpty ? nil : .string($0) },
        ])
    }
}

struct CouncilPreset: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var name: String
    var description: String
    var members: [CouncilMemberSpec]
    var isDefault: Bool
    var createdAt: Double
    var updatedAt: Double
}

struct CouncilProviderOption: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var name: String
    var models: [String]
}

struct CouncilPresetsResponse: Codable, Hashable, Sendable {
    var presets: [CouncilPreset]
    var providers: [CouncilProviderOption]
}

struct CouncilSynthesis: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var councilId: String
    var roundKey: String
    var status: String
    var content: String?
    var threadId: String?
    var createdAt: Double
    var updatedAt: Double
}

struct CouncilMemberState: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var councilId: String
    var position: Int
    var name: String
    var providerId: String
    var model: String?
    var reasoningLevel: String?
    var instructions: String?
    var threadId: String?
    var status: String
    var latestText: String?
    var updatedAt: Double
    var pendingInteractions: Int?

    var isRunning: Bool { status == "running" }
    var needsInput: Bool { status == "needs_input" || (pendingInteractions ?? 0) > 0 }
}

struct CouncilSummaryMember: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var name: String
    var providerId: String
    var model: String?
    var status: String
}

struct CouncilSummary: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var title: String
    var presetId: String?
    var projectId: String?
    var botId: String?
    var archivedAt: Double?
    var createdAt: Double
    var updatedAt: Double
    var memberCount: Int
    var runningCount: Int
    var needsInputCount: Int
    var members: [CouncilSummaryMember]
}

struct CouncilDetail: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var title: String
    var presetId: String?
    var projectId: String?
    var botId: String?
    var archivedAt: Double?
    var createdAt: Double
    var updatedAt: Double
    var members: [CouncilMemberState]
    var syntheses: [CouncilSynthesis]?

    var runningMembers: [CouncilMemberState] { members.filter(\.isRunning) }
    var anyRunning: Bool { !runningMembers.isEmpty }
    var latestSynthesis: CouncilSynthesis? { syntheses?.last }
}

private struct CouncilsListEnvelope: Codable, Sendable {
    var councils: [CouncilSummary]
}

private struct CouncilDetailEnvelope: Codable, Sendable {
    var council: CouncilDetail?
}

private struct CouncilPresetEnvelope: Codable, Sendable {
    var preset: CouncilPreset
}

private struct CouncilOkEnvelope: Codable, Sendable {
    var ok: Bool
}

extension BBClient {
    func councilPresets() async throws -> CouncilPresetsResponse {
        try await rpc("studio", "councils.presets", .object([:]))
    }

    func councilPresetSave(id: String? = nil, name: String, members: [CouncilMemberSpec]) async throws -> CouncilPreset {
        let input: JSONValue = .object(omittingNil: [
            "id": id.map(JSONValue.string),
            "name": .string(name),
            "members": .array(members.map { $0.toJSON() }),
        ])
        let res: CouncilPresetEnvelope = try await rpc("studio", "councils.presetSave", input)
        return res.preset
    }

    func councilsList(archived: Bool = false) async throws -> [CouncilSummary] {
        let res: CouncilsListEnvelope = try await rpc("studio", "councils.list", .object(["archived": .bool(archived)]))
        return res.councils
    }

    func councilGet(_ councilId: String) async throws -> CouncilDetail? {
        let res: CouncilDetailEnvelope = try await rpc("studio", "councils.get", .object(["councilId": .string(councilId)]))
        return res.council
    }

    func councilConvene(
        prompt: String,
        title: String? = nil,
        presetId: String? = nil,
        members: [CouncilMemberSpec]? = nil,
        projectId: String? = nil,
        botId: String? = nil
    ) async throws -> CouncilDetail {
        let input: JSONValue = .object(omittingNil: [
            "prompt": .string(prompt),
            "title": title.flatMap { $0.isEmpty ? nil : .string($0) },
            "presetId": presetId.flatMap { $0.isEmpty ? nil : .string($0) },
            "members": members.map { .array($0.map { $0.toJSON() }) },
            "projectId": projectId.flatMap { $0.isEmpty ? nil : .string($0) },
            "botId": botId.flatMap { $0.isEmpty ? nil : .string($0) },
        ])
        let res: CouncilDetailEnvelope = try await rpc("studio", "councils.convene", input)
        guard let council = res.council else { throw BBError(status: 0, message: "Council was not returned.") }
        return council
    }

    func councilMessage(_ councilId: String, text: String, mode: String = "auto") async throws -> CouncilDetail {
        let input: JSONValue = .object([
            "councilId": .string(councilId),
            "text": .string(text),
            "mode": .string(mode),
        ])
        let res: CouncilDetailEnvelope = try await rpc("studio", "councils.message", input)
        guard let council = res.council else { throw BBError(status: 0, message: "Council not found.") }
        return council
    }

    func councilCrossCheck(_ councilId: String, prompt: String? = nil) async throws -> CouncilDetail {
        let input: JSONValue = .object(omittingNil: [
            "councilId": .string(councilId),
            "prompt": prompt.flatMap { $0.isEmpty ? nil : .string($0) },
        ])
        let res: CouncilDetailEnvelope = try await rpc("studio", "councils.crossCheck", input)
        guard let council = res.council else { throw BBError(status: 0, message: "Council not found.") }
        return council
    }

    func councilSynthesize(_ councilId: String, force: Bool = true) async throws -> CouncilDetail {
        let input: JSONValue = .object([
            "councilId": .string(councilId),
            "force": .bool(force),
        ])
        let res: CouncilDetailEnvelope = try await rpc("studio", "councils.synthesize", input)
        guard let council = res.council else { throw BBError(status: 0, message: "Council not found.") }
        return council
    }

    func councilMemberAdd(_ councilId: String, member: CouncilMemberSpec) async throws -> CouncilDetail {
        let input: JSONValue = .object([
            "councilId": .string(councilId),
            "member": member.toJSON(),
        ])
        let res: CouncilDetailEnvelope = try await rpc("studio", "councils.memberAdd", input)
        guard let council = res.council else { throw BBError(status: 0, message: "Council not found.") }
        return council
    }

    func councilMemberRemove(_ councilId: String, memberId: String) async throws -> CouncilDetail {
        let input: JSONValue = .object([
            "councilId": .string(councilId),
            "memberId": .string(memberId),
        ])
        let res: CouncilDetailEnvelope = try await rpc("studio", "councils.memberRemove", input)
        guard let council = res.council else { throw BBError(status: 0, message: "Council not found.") }
        return council
    }

    func councilStop(_ councilId: String) async throws -> CouncilDetail {
        let res: CouncilDetailEnvelope = try await rpc("studio", "councils.stop", .object(["councilId": .string(councilId)]))
        guard let council = res.council else { throw BBError(status: 0, message: "Council not found.") }
        return council
    }

    func councilArchive(_ councilId: String, archived: Bool = true) async throws {
        let _: CouncilOkEnvelope = try await rpc("studio", "councils.archive", .object([
            "councilId": .string(councilId),
            "archived": .bool(archived),
        ]))
    }

    func councilDelete(_ councilId: String) async throws {
        let _: CouncilOkEnvelope = try await rpc("studio", "councils.delete", .object([
            "councilId": .string(councilId),
        ]))
    }
}

@MainActor
final class CouncilsStore: ObservableObject {
    @Published private(set) var councils: [CouncilSummary] = []
    @Published private(set) var loaded = false
    @Published private(set) var error: String?

    func load(client: BBClient) async {
        do {
            councils = try await client.councilsList(archived: false)
            error = nil
            loaded = true
        } catch {
            self.error = error.localizedDescription
            loaded = true
        }
    }

    func archive(_ councilId: String, client: BBClient) async {
        let previous = councils
        councils.removeAll { $0.id == councilId }
        error = nil
        do {
            try await client.councilArchive(councilId, archived: true)
            await load(client: client)
        } catch {
            councils = previous
            self.error = error.localizedDescription
        }
    }

    func delete(_ councilId: String, client: BBClient) async {
        let previous = councils
        councils.removeAll { $0.id == councilId }
        error = nil
        do {
            try await client.councilDelete(councilId)
            await load(client: client)
        } catch {
            councils = previous
            self.error = error.localizedDescription
        }
    }
}
