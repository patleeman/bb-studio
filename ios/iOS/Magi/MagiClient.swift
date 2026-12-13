import Foundation
import BBShared

enum MagiUnitId: String, Codable, CaseIterable, Hashable, Identifiable, Sendable {
    case melchior
    case balthasar
    case casper

    var id: String { rawValue }

    var shortCode: String {
        switch self {
        case .melchior: "MELCHIOR-1"
        case .balthasar: "BALTHASAR-2"
        case .casper: "CASPER-3"
        }
    }
}

enum MagiVote: String, Codable, Hashable, Sendable {
    case approve = "APPROVE"
    case reject = "REJECT"
    case conditional = "CONDITIONAL"
    case pending = "PENDING"
    case error = "ERROR"

    var jpLabel: String {
        switch self {
        case .approve: "承認"
        case .reject: "否決"
        case .conditional: "条件付"
        case .error: "異常"
        case .pending: "審議中"
        }
    }
}

enum MagiDecision: String, Codable, Hashable, Sendable {
    case deliberating = "DELIBERATING"
    case approvedUnanimous = "APPROVED_UNANIMOUS"
    case approvedMajority = "APPROVED_MAJORITY"
    case rejectedUnanimous = "REJECTED_UNANIMOUS"
    case rejectedMajority = "REJECTED_MAJORITY"
    case deadlock = "DEADLOCK"
    case conditional = "CONDITIONAL"

    var jpLabel: String {
        switch self {
        case .approvedUnanimous: "全会一致承認"
        case .approvedMajority: "過半数承認"
        case .rejectedUnanimous: "全会一致否決"
        case .rejectedMajority: "過半数否決"
        case .deadlock: "非常事態"
        case .conditional: "条件付保留"
        case .deliberating: "審議中"
        }
    }

    var shortLabel: String {
        switch self {
        case .approvedUnanimous: "APPROVED 3/3"
        case .approvedMajority: "APPROVED 2/3"
        case .rejectedUnanimous: "REJECTED 3/3"
        case .rejectedMajority: "REJECTED 2/3"
        case .deadlock: "DEADLOCK"
        case .conditional: "CONDITIONAL"
        case .deliberating: "DELIBERATING"
        }
    }
}

struct MagiUnitConfig: Codable, Hashable, Identifiable, Sendable {
    var id: MagiUnitId
    var code: String
    var aspect: String
    var persona: String
    var providerId: String
    var model: String?
}

struct MagiRoundEntry: Codable, Hashable, Sendable {
    var round: Int
    var kind: String
    var prompt: String
    var vote: MagiVote
    var confidence: Int?
    var position: String
    var riskOrCondition: String
    var raw: String
    var completedAt: Double?
    var error: String?

    var cleanPosition: String {
        let base = position.isEmpty ? raw : position
        return base.replacingOccurrences(of: #"\s*\bKEY\s*$"#, with: "", options: [.regularExpression, .caseInsensitive])
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

struct MagiUnitSessionState: Codable, Hashable, Identifiable, Sendable {
    var id: MagiUnitId { unitId }
    var unitId: MagiUnitId
    var code: String
    var aspect: String
    var providerId: String
    var model: String?
    var threadId: String?
    var status: String
    var vote: MagiVote
    var confidence: Int?
    var rounds: [MagiRoundEntry]
}

struct MagiUnitsTriad: Codable, Hashable, Sendable {
    var melchior: MagiUnitSessionState
    var balthasar: MagiUnitSessionState
    var casper: MagiUnitSessionState

    var all: [MagiUnitSessionState] { [melchior, balthasar, casper] }

    subscript(_ id: MagiUnitId) -> MagiUnitSessionState {
        switch id {
        case .melchior: melchior
        case .balthasar: balthasar
        case .casper: casper
        }
    }
}

struct MagiCouncilSession: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var motion: String
    var context: String
    var createdAt: Double
    var updatedAt: Double
    var currentRound: Int
    var autoCrossExamine: Bool
    var decision: MagiDecision
    var units: MagiUnitsTriad
}

struct MagiProviderOption: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var name: String
    var models: [String]
}

struct MagiState: Codable, Hashable, Sendable {
    var config: [MagiUnitConfig]
    var providers: [MagiProviderOption]
    var sessions: [MagiCouncilSession]
}

private struct MagiSessionEnvelope: Codable, Sendable {
    var session: MagiCouncilSession
}

private struct MagiConfigEnvelope: Codable, Sendable {
    var config: [MagiUnitConfig]
}

private struct MagiOkEnvelope: Codable, Sendable {
    var ok: Bool
}

extension BBClient {
    func magiState() async throws -> MagiState {
        try await rpc("magi", "get_state", .object([:]))
    }

    func magiConvene(motion: String, context: String?, autoCrossExamine: Bool) async throws -> MagiCouncilSession {
        var input: [String: JSONValue] = [
            "motion": .string(motion),
            "autoCrossExamine": .bool(autoCrossExamine),
        ]
        if let context, !context.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            input["context"] = .string(context)
        }
        let response: MagiSessionEnvelope = try await rpc("magi", "convene", .object(input))
        return response.session
    }

    func magiCrossExamine(sessionId: String) async throws -> MagiCouncilSession {
        let response: MagiSessionEnvelope = try await rpc("magi", "cross_examine", .object([
            "sessionId": .string(sessionId),
        ]))
        return response.session
    }

    func magiInterrogate(sessionId: String, target: String, message: String) async throws -> MagiCouncilSession {
        let response: MagiSessionEnvelope = try await rpc("magi", "interrogate", .object([
            "sessionId": .string(sessionId),
            "target": .string(target),
            "message": .string(message),
        ]))
        return response.session
    }

    func magiUpdateConfig(units: [MagiUnitConfig]) async throws -> [MagiUnitConfig] {
        let encoded = units.map { u -> JSONValue in
            var obj: [String: JSONValue] = [
                "id": .string(u.id.rawValue),
                "code": .string(u.code),
                "aspect": .string(u.aspect),
                "persona": .string(u.persona),
                "providerId": .string(u.providerId),
            ]
            if let model = u.model, !model.isEmpty {
                obj["model"] = .string(model)
            }
            return .object(obj)
        }
        let response: MagiConfigEnvelope = try await rpc("magi", "update_config", .object([
            "units": .array(encoded),
        ]))
        return response.config
    }

    func magiDeleteSession(sessionId: String) async throws {
        let _: MagiOkEnvelope = try await rpc("magi", "delete_session", .object([
            "sessionId": .string(sessionId),
        ]))
    }
}
