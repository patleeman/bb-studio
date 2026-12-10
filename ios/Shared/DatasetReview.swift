import Foundation

// MARK: Dataset Review Models

public enum DatasetStage: String, Codable, Hashable, Sendable {
    case pair
    case transcript
    case single
    case custom
}

public enum GradingMode: String, Codable, Hashable, Sendable {
    case pairwise
    case binary
    case rubric
}

public enum ContentKind: String, Codable, Hashable, Sendable {
    case image
    case html
    case markdown
    case code
    case text
}

public struct CandidateView: Codable, Hashable, Sendable {
    public var label: String?
    public var kind: ContentKind
    public var text: String?
    public var assetUrl: String?
    public var html: String?
    public var meta: [String: JSONValue]?

    public init(
        label: String? = nil,
        kind: ContentKind,
        text: String? = nil,
        assetUrl: String? = nil,
        html: String? = nil,
        meta: [String: JSONValue]? = nil
    ) {
        self.label = label
        self.kind = kind
        self.text = text
        self.assetUrl = assetUrl
        self.html = html
        self.meta = meta
    }
}

public struct TranscriptStep: Codable, Hashable, Sendable, Identifiable {
    public var index: Int
    public var role: String
    public var name: String?
    public var text: String?
    public var args: String?
    public var output: String?
    public var error: String?
    public var latencyMs: Double?

    public var id: Int { index }

    public init(
        index: Int,
        role: String,
        name: String? = nil,
        text: String? = nil,
        args: String? = nil,
        output: String? = nil,
        error: String? = nil,
        latencyMs: Double? = nil
    ) {
        self.index = index
        self.role = role
        self.name = name
        self.text = text
        self.args = args
        self.output = output
        self.error = error
        self.latencyMs = latencyMs
    }
}

public struct JudgeInfo: Codable, Hashable, Sendable {
    public var verdict: String?
    public var score: Double?
    public var rationale: String?
    public var label: String?

    public init(
        verdict: String? = nil,
        score: Double? = nil,
        rationale: String? = nil,
        label: String? = nil
    ) {
        self.verdict = verdict
        self.score = score
        self.rationale = rationale
        self.label = label
    }
}

public struct DatasetRow: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var label: String
    public var prompt: String?
    public var a: CandidateView?
    public var b: CandidateView?
    public var output: CandidateView?
    public var reference: CandidateView?
    public var steps: [TranscriptStep]?
    public var raw: [String: JSONValue]?
    public var judge: JudgeInfo?
    public var meta: [String: JSONValue]?

    public init(
        id: String,
        label: String,
        prompt: String? = nil,
        a: CandidateView? = nil,
        b: CandidateView? = nil,
        output: CandidateView? = nil,
        reference: CandidateView? = nil,
        steps: [TranscriptStep]? = nil,
        raw: [String: JSONValue]? = nil,
        judge: JudgeInfo? = nil,
        meta: [String: JSONValue]? = nil
    ) {
        self.id = id
        self.label = label
        self.prompt = prompt
        self.a = a
        self.b = b
        self.output = output
        self.reference = reference
        self.steps = steps
        self.raw = raw
        self.judge = judge
        self.meta = meta
    }
}

public struct StepComment: Codable, Hashable, Sendable {
    public var stepIndex: Int
    public var text: String
    public var createdAt: Double

    public init(stepIndex: Int, text: String, createdAt: Double) {
        self.stepIndex = stepIndex
        self.text = text
        self.createdAt = createdAt
    }
}

public struct VerdictRecord: Codable, Hashable, Sendable {
    public var rowId: String
    public var verdict: String?
    public var tags: [String]
    public var comment: String
    public var stepComments: [StepComment]
    public var updatedAt: Double

    public init(
        rowId: String,
        verdict: String? = nil,
        tags: [String] = [],
        comment: String = "",
        stepComments: [StepComment] = [],
        updatedAt: Double = 0
    ) {
        self.rowId = rowId
        self.verdict = verdict
        self.tags = tags
        self.comment = comment
        self.stepComments = stepComments
        self.updatedAt = updatedAt
    }
}

public struct DatasetReview: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var stage: DatasetStage
    public var gradingMode: GradingMode
    public var blind: Bool
    public var sourcePath: String?
    public var threadId: String?
    public var tags: [String]
    public var rendererHtml: String?
    public var rows: [DatasetRow]
    public var verdicts: [String: VerdictRecord]
    public var createdAt: Double
    public var updatedAt: Double

    public init(
        id: String,
        title: String,
        stage: DatasetStage,
        gradingMode: GradingMode,
        blind: Bool,
        sourcePath: String? = nil,
        threadId: String? = nil,
        tags: [String] = [],
        rendererHtml: String? = nil,
        rows: [DatasetRow] = [],
        verdicts: [String: VerdictRecord] = [:],
        createdAt: Double = 0,
        updatedAt: Double = 0
    ) {
        self.id = id
        self.title = title
        self.stage = stage
        self.gradingMode = gradingMode
        self.blind = blind
        self.sourcePath = sourcePath
        self.threadId = threadId
        self.tags = tags
        self.rendererHtml = rendererHtml
        self.rows = rows
        self.verdicts = verdicts
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Untitled review" : trimmed
    }

    public var href: String { "/plugins/studio/studio/reviews/\(id)" }

    /// `rev_` and 16 lowercase hex digits.
    public static func isId(_ value: String) -> Bool {
        let utf8 = value.utf8
        guard utf8.count == 20, value.hasPrefix("rev_") else { return false }
        return utf8.dropFirst(4).allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }
    }
}

public struct DatasetReviewSummary: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var stage: DatasetStage
    public var gradingMode: GradingMode
    public var blind: Bool
    public var rowCount: Int
    public var reviewedCount: Int
    public var agreedCount: Int
    public var judgeComparedCount: Int
    public var threadId: String?
    public var createdAt: Double
    public var updatedAt: Double

    public init(
        id: String,
        title: String,
        stage: DatasetStage,
        gradingMode: GradingMode,
        blind: Bool,
        rowCount: Int,
        reviewedCount: Int,
        agreedCount: Int,
        judgeComparedCount: Int,
        threadId: String? = nil,
        createdAt: Double = 0,
        updatedAt: Double = 0
    ) {
        self.id = id
        self.title = title
        self.stage = stage
        self.gradingMode = gradingMode
        self.blind = blind
        self.rowCount = rowCount
        self.reviewedCount = reviewedCount
        self.agreedCount = agreedCount
        self.judgeComparedCount = judgeComparedCount
        self.threadId = threadId
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

public struct ReviewStats: Equatable, Hashable, Sendable {
    public var total: Int
    public var reviewed: Int
    public var agreed: Int
    public var compared: Int
    public var agreementPct: Int?

    public init(total: Int, reviewed: Int, agreed: Int, compared: Int, agreementPct: Int?) {
        self.total = total
        self.reviewed = reviewed
        self.agreed = agreed
        self.compared = compared
        self.agreementPct = agreementPct
    }
}

public enum AgreementState: String, Equatable, Hashable, Sendable {
    case agreed
    case disagreed
}

public struct SaveVerdictResult: Decodable, Equatable, Sendable {
    public var verdict: VerdictRecord
    public var tags: [String]
    public var sidecarPath: String?

    public init(verdict: VerdictRecord, tags: [String], sidecarPath: String? = nil) {
        self.verdict = verdict
        self.tags = tags
        self.sidecarPath = sidecarPath
    }
}

public struct SendFeedbackResult: Decodable, Equatable, Sendable {
    public var sent: Bool
    public var threadId: String
    public var summary: String
    public var sidecarPath: String?

    public init(sent: Bool, threadId: String, summary: String, sidecarPath: String? = nil) {
        self.sent = sent
        self.threadId = threadId
        self.summary = summary
        self.sidecarPath = sidecarPath
    }
}

// MARK: Pure Helpers

/// Normalizes a human or judge verdict to a canonical token for comparison.
public func normalizeVerdict(_ raw: String?, mode: GradingMode) -> String? {
    guard let raw else { return nil }
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !text.isEmpty else { return nil }
    if text == "skip" || text == "skipped" { return "skip" }
    switch mode {
    case .pairwise:
        if ["a", "a_wins", "left", "chosen", "candidate_a", "candidatea"].contains(text) { return "a" }
        if ["b", "b_wins", "right", "rejected", "candidate_b", "candidateb"].contains(text) { return "b" }
        if ["tie", "draw", "equal", "both"].contains(text) { return "tie" }
        return text
    case .binary:
        if ["pass", "passed", "true", "yes", "1", "ok", "good"].contains(text) { return "pass" }
        if ["fail", "failed", "false", "no", "0", "bad"].contains(text) { return "fail" }
        return text
    case .rubric:
        return text
    }
}

public func hasHumanVerdict(_ verdict: VerdictRecord?) -> Bool {
    guard let raw = verdict?.verdict else { return false }
    return !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
}

/// Whether judge & candidate identity should be hidden for a given row.
public func isRowBlind(reviewBlind: Bool, verdict: VerdictRecord?) -> Bool {
    reviewBlind && !hasHumanVerdict(verdict)
}

/// Compares a human verdict with a row's judge verdict.
/// Returns nil when either side is missing or the human skipped the row.
public func rowAgreement(row: DatasetRow, verdict: VerdictRecord?, mode: GradingMode) -> AgreementState? {
    guard let human = normalizeVerdict(verdict?.verdict, mode: mode), human != "skip" else { return nil }
    let judgeRaw: String? = row.judge?.verdict ?? (mode == .rubric ? row.judge?.score.map { String(Int($0.rounded())) } : nil)
    guard let judge = normalizeVerdict(judgeRaw, mode: mode) else { return nil }
    return human == judge ? .agreed : .disagreed
}

/// Computes progress and judge agreement stats across a review's rows.
public func computeReviewStats(
    rows: [DatasetRow],
    verdicts: [String: VerdictRecord],
    mode: GradingMode
) -> ReviewStats {
    var reviewed = 0
    var agreed = 0
    var compared = 0
    for row in rows {
        let v = verdicts[row.id]
        if hasHumanVerdict(v) { reviewed += 1 }
        if let state = rowAgreement(row: row, verdict: v, mode: mode) {
            compared += 1
            if state == .agreed { agreed += 1 }
        }
    }
    let pct: Int? = compared > 0 ? Int((Double(agreed) / Double(compared) * 100.0).rounded()) : nil
    return ReviewStats(total: rows.count, reviewed: reviewed, agreed: agreed, compared: compared, agreementPct: pct)
}

public func formatVerdictLabel(_ verdict: String?, mode: GradingMode) -> String {
    guard let verdict, !verdict.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return "—" }
    let norm = normalizeVerdict(verdict, mode: mode) ?? verdict
    switch norm {
    case "a": return "A wins"
    case "b": return "B wins"
    case "tie": return "Tie"
    case "pass": return "Pass"
    case "fail": return "Fail"
    case "skip": return "Skip"
    case "1", "2", "3", "4", "5": return "\(norm)/5"
    default: return verdict
    }
}

public func stageModeBadge(stage: DatasetStage, mode: GradingMode, rows: [DatasetRow]) -> String {
    switch stage {
    case .custom:
        return "custom"
    case .pair:
        let hasVisual = rows.contains { r in
            r.a?.kind == .image || r.b?.kind == .image || r.a?.kind == .html || r.b?.kind == .html
        }
        return hasVisual ? "pair · visual" : "pair · \(mode.rawValue)"
    case .single:
        let hasCode = rows.contains { $0.output?.kind == .code }
        return hasCode ? "single · code" : "single · \(mode.rawValue)"
    case .transcript:
        return "\(stage.rawValue) · \(mode.rawValue)"
    }
}

private let blindRedactedRawKeys: Set<String> = [
    "judge",
    "judge_verdict",
    "judgeVerdict",
    "judge_rationale",
    "judgeRationale",
    "judge_score",
    "judgeScore",
    "winner",
    "chosen",
    "rejected",
    "model",
    "modelA",
    "modelB",
    "model_a",
    "model_b",
]

/// Formats a row as pretty-printed JSON, redacting judge and model identity keys when `blind == true`.
public func formatRowForRawJson(row: DatasetRow, blind: Bool) -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]

    if !blind {
        if let raw = row.raw, let data = try? encoder.encode(raw), let str = String(data: data, encoding: .utf8) {
            return str
        }
        if let data = try? encoder.encode(row), let str = String(data: data, encoding: .utf8) {
            return str
        }
        return "{}"
    }

    if let raw = row.raw {
        let filtered = raw.filter { !blindRedactedRawKeys.contains($0.key) }
        if let data = try? encoder.encode(filtered), let str = String(data: data, encoding: .utf8) {
            return str
        }
        return "{}"
    }

    var redacted = DatasetRow(
        id: row.id,
        label: row.label,
        prompt: row.prompt,
        a: row.a.map { var copy = $0; copy.label = "Candidate A"; return copy },
        b: row.b.map { var copy = $0; copy.label = "Candidate B"; return copy },
        output: row.output.map { var copy = $0; copy.label = "Output"; return copy },
        reference: row.reference,
        steps: row.steps,
        raw: nil,
        judge: nil,
        meta: nil
    )
    redacted.judge = nil
    if let data = try? encoder.encode(redacted), let str = String(data: data, encoding: .utf8) {
        return str
    }
    return "{}"
}

// MARK: BBClient RPCs & Asset URL

extension BBClient {
    public func datasetReview(_ reviewId: String) async throws -> DatasetReview? {
        struct Result: Decodable {
            var review: DatasetReview?
        }
        let input: JSONValue = ["reviewId": .string(reviewId)]
        let result: Result = try await self.rpc("studio", Studio.Method.datasetReview_get, input)
        return result.review
    }

    public func datasetReviews(limit: Int? = nil) async throws -> [DatasetReviewSummary] {
        struct Result: Decodable {
            var reviews: [DatasetReviewSummary]
        }
        let input: JSONValue = .object(omittingNil: ["limit": limit.map { .from($0) }])
        let result: Result = try await self.rpc("studio", Studio.Method.datasetReview_list, input)
        return result.reviews
    }

    public func saveDatasetReviewVerdict(
        reviewId: String,
        rowId: String,
        verdict: String?,
        tags: [String],
        comment: String,
        stepComments: [StepComment]
    ) async throws -> SaveVerdictResult {
        let stepValues: [JSONValue] = stepComments.map { sc in
            [
                "stepIndex": .from(sc.stepIndex),
                "text": .string(sc.text),
                "createdAt": .number(sc.createdAt),
            ]
        }
        let input: JSONValue = [
            "reviewId": .string(reviewId),
            "rowId": .string(rowId),
            "verdict": verdict.map { .string($0) } ?? .null,
            "tags": .array(tags.map { .string($0) }),
            "comment": .string(comment),
            "stepComments": .array(stepValues),
        ]
        return try await self.rpc("studio", Studio.Method.datasetReview_saveVerdict, input)
    }

    public func setDatasetReviewBlind(reviewId: String, blind: Bool) async throws -> Bool {
        struct Result: Decodable {
            var blind: Bool
        }
        let input: JSONValue = [
            "reviewId": .string(reviewId),
            "blind": .bool(blind),
        ]
        let result: Result = try await self.rpc("studio", Studio.Method.datasetReview_setBlind, input)
        return result.blind
    }

    public func sendDatasetReviewFeedback(reviewId: String, threadId: String? = nil) async throws -> SendFeedbackResult {
        let input: JSONValue = .object(omittingNil: [
            "reviewId": .string(reviewId),
            "threadId": threadId.map { .string($0) },
        ])
        return try await self.rpc("studio", Studio.Method.datasetReview_sendFeedback, input)
    }

    /// Resolves a dataset review asset URL strictly allowing only `http` and `https`.
    /// Rejects scheme-relative `//…`, `file://`, `data:`, `javascript:`, and other schemes.
    public func datasetReviewAssetURL(for raw: String?) -> URL? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        // Reject scheme-relative URLs (e.g. //evil.example/foo)
        if trimmed.hasPrefix("//") { return nil }

        let resolved: URL?
        if trimmed.hasPrefix("/") {
            resolved = URL(string: trimmed, relativeTo: baseURL)?.absoluteURL
        } else {
            resolved = URL(string: trimmed)
        }
        guard let url = resolved,
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host,
              !host.isEmpty
        else { return nil }
        return url
    }
}
