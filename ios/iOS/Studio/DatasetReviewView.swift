import BBShared
import SwiftUI
import UIKit
import WebKit

// MARK: View Model

enum DatasetReviewQueueFilter: String, CaseIterable, Identifiable {
    case all
    case flagged
    case todo

    var id: String { rawValue }
}

@MainActor
final class DatasetReviewModel: ObservableObject {
    private static let autoNextKey = "datasetReview.autoNext"

    let reviewId: String
    private let operation = ServerOperation()
    var client: BBClient { operation.client }

    @Published var review: DatasetReview?
    @Published var loading = true
    @Published var loadError: String?
    @Published var activeIndex = 0
    @Published var filter: DatasetReviewQueueFilter = .all
    @Published var searchQuery = ""
    @Published var showRawJson = false
    @Published var commentDraft = ""
    @Published var sending = false
    @Published var statusBanner: (message: String, isError: Bool)?
    @Published var autoNext: Bool {
        didSet { UserDefaults.standard.set(autoNext, forKey: Self.autoNextKey) }
    }

    private var loadGeneration: UInt64 = 0
    private var saveGenerations: [String: UInt64] = [:]
    private var blindGeneration: UInt64 = 0
    private var commentSaveTask: Task<Void, Never>?
    private var bannerClearTask: Task<Void, Never>?
    private var loadedRowId: String?

    init(reviewId: String) {
        self.reviewId = reviewId
        self.autoNext = UserDefaults.standard.bool(forKey: Self.autoNextKey)
    }

    var hasAnyJudge: Bool {
        review?.rows.contains { $0.judge?.verdict != nil || $0.judge?.score != nil } ?? false
    }

    var stats: ReviewStats {
        guard let review else {
            return ReviewStats(total: 0, reviewed: 0, agreed: 0, compared: 0, agreementPct: nil)
        }
        return computeReviewStats(rows: review.rows, verdicts: review.verdicts, mode: review.gradingMode)
    }

    var filteredRows: [DatasetRow] {
        guard let review else { return [] }
        let query = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return review.rows.filter { row in
            let verdict = review.verdicts[row.id]
            let voted = hasHumanVerdict(verdict)
            let rowBlind = isRowBlind(reviewBlind: review.blind, verdict: verdict)

            switch filter {
            case .all:
                break
            case .todo:
                if voted { return false }
            case .flagged:
                if hasAnyJudge {
                    if rowBlind { return false }
                    if voted {
                        if rowAgreement(row: row, verdict: verdict, mode: review.gradingMode) != .disagreed {
                            return false
                        }
                    } else if normalizeVerdict(row.judge?.verdict, mode: review.gradingMode) != "fail" {
                        return false
                    }
                } else if normalizeVerdict(verdict?.verdict, mode: review.gradingMode) != "fail" {
                    return false
                }
            }

            guard !query.isEmpty else { return true }
            var haystack: [String] = [row.id, row.label]
            if let prompt = row.prompt { haystack.append(prompt) }
            if let comment = verdict?.comment, !comment.isEmpty { haystack.append(comment) }
            if let tags = verdict?.tags { haystack.append(contentsOf: tags) }
            if !rowBlind {
                if let aLabel = row.a?.label { haystack.append(aLabel) }
                if let bLabel = row.b?.label { haystack.append(bLabel) }
                if let outLabel = row.output?.label { haystack.append(outLabel) }
                if let judgeVerdict = row.judge?.verdict { haystack.append(judgeVerdict) }
                if let judgeRationale = row.judge?.rationale { haystack.append(judgeRationale) }
            }
            return haystack.contains { $0.lowercased().contains(query) }
        }
    }

    var activeRow: DatasetRow? {
        let rows = filteredRows
        guard !rows.isEmpty else { return nil }
        let idx = min(max(0, activeIndex), rows.count - 1)
        return rows[idx]
    }

    var activeVerdict: VerdictRecord? {
        guard let row = activeRow else { return nil }
        return review?.verdicts[row.id]
    }

    var activeRowBlind: Bool {
        guard let review, activeRow != nil else { return true }
        return isRowBlind(reviewBlind: review.blind, verdict: activeVerdict)
    }

    func load() async {
        loadGeneration &+= 1
        let gen = loadGeneration
        loading = review == nil
        loadError = nil
        do {
            let loaded = try await client.datasetReview(reviewId)
            guard gen == loadGeneration else { return }
            review = loaded
            loading = false
            if loaded == nil {
                loadError = "Review not found."
            } else {
                clampActiveIndex()
                syncCommentDraftForActiveRow()
            }
        } catch {
            guard gen == loadGeneration else { return }
            loading = false
            if !BBClient.isCancellation(error) {
                loadError = BBClient.describe(error, plugin: "Studio", server: client.baseURL)
            }
        }
    }

    func clampActiveIndex() {
        let count = filteredRows.count
        if count == 0 {
            activeIndex = 0
        } else if activeIndex >= count {
            activeIndex = count - 1
        } else if activeIndex < 0 {
            activeIndex = 0
        }
    }

    func selectRow(at index: Int) {
        flushCommentSaveIfNeeded()
        let count = filteredRows.count
        guard count > 0 else {
            activeIndex = 0
            syncCommentDraftForActiveRow()
            return
        }
        activeIndex = min(max(0, index), count - 1)
        syncCommentDraftForActiveRow()
    }

    func selectRow(id: String) {
        if let idx = filteredRows.firstIndex(where: { $0.id == id }) {
            selectRow(at: idx)
        }
    }

    func goPrevious() {
        guard activeIndex > 0 else { return }
        selectRow(at: activeIndex - 1)
    }

    func goNext() {
        guard activeIndex + 1 < filteredRows.count else { return }
        selectRow(at: activeIndex + 1)
    }

    func syncCommentDraftForActiveRow() {
        let rowId = activeRow?.id
        loadedRowId = rowId
        commentDraft = activeVerdict?.comment ?? ""
    }

    func onCommentDraftChanged() {
        guard let rowId = activeRow?.id, rowId == loadedRowId else { return }
        let saved = review?.verdicts[rowId]?.comment ?? ""
        guard commentDraft != saved else { return }
        commentSaveTask?.cancel()
        commentSaveTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled else { return }
            self?.persistComment(for: rowId)
        }
    }

    @discardableResult
    func flushCommentSaveIfNeeded() -> Task<Void, Never>? {
        commentSaveTask?.cancel()
        commentSaveTask = nil
        guard let rowId = loadedRowId else { return nil }
        let saved = review?.verdicts[rowId]?.comment ?? ""
        if commentDraft != saved {
            return persistComment(for: rowId)
        }
        return nil
    }

    @discardableResult
    private func persistComment(for rowId: String) -> Task<Void, Never>? {
        guard let current = review else { return nil }
        let existing = current.verdicts[rowId] ?? VerdictRecord(rowId: rowId)
        let nextComment = commentDraft
        guard existing.comment != nextComment else { return nil }
        var updated = existing
        updated.comment = nextComment
        updated.updatedAt = Date().timeIntervalSince1970 * 1000
        return saveVerdictOptimistically(rowId: rowId, next: updated)
    }

    func setVerdict(_ verdict: String?) {
        guard let row = activeRow, let current = review else { return }
        commentSaveTask?.cancel()
        commentSaveTask = nil

        let existing = current.verdicts[row.id] ?? VerdictRecord(rowId: row.id)
        let toggled: String? = (existing.verdict == verdict) ? nil : verdict
        var updated = existing
        updated.verdict = toggled
        updated.comment = commentDraft
        updated.updatedAt = Date().timeIntervalSince1970 * 1000

        let shouldAdvance = autoNext && toggled != nil
        let nextRowId: String? = {
            guard shouldAdvance else { return nil }
            let rows = filteredRows
            guard activeIndex + 1 < rows.count else { return nil }
            return rows[activeIndex + 1].id
        }()

        saveVerdictOptimistically(rowId: row.id, next: updated)

        if let nextRowId {
            if let idx = filteredRows.firstIndex(where: { $0.id == nextRowId }) {
                activeIndex = idx
            } else {
                clampActiveIndex()
            }
            syncCommentDraftForActiveRow()
        } else {
            clampActiveIndex()
            if activeRow?.id != loadedRowId {
                syncCommentDraftForActiveRow()
            }
        }
    }

    func toggleTag(_ tag: String) {
        guard let row = activeRow, let current = review else { return }
        let trimmed = tag.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let existing = current.verdicts[row.id] ?? VerdictRecord(rowId: row.id)
        var tags = existing.tags
        if let idx = tags.firstIndex(of: trimmed) {
            tags.remove(at: idx)
        } else {
            tags.append(trimmed)
        }
        var updated = existing
        updated.tags = tags
        updated.comment = commentDraft
        updated.updatedAt = Date().timeIntervalSince1970 * 1000
        saveVerdictOptimistically(rowId: row.id, next: updated)
    }

    func addStepComment(stepIndex: Int, text: String) {
        guard let row = activeRow, let current = review else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let existing = current.verdicts[row.id] ?? VerdictRecord(rowId: row.id)
        var updated = existing
        updated.comment = commentDraft
        updated.stepComments.append(StepComment(
            stepIndex: stepIndex,
            text: trimmed,
            createdAt: Date().timeIntervalSince1970 * 1000
        ))
        updated.updatedAt = Date().timeIntervalSince1970 * 1000
        saveVerdictOptimistically(rowId: row.id, next: updated)
    }

    func removeStepComment(stepIndex: Int, createdAt: Double) {
        guard let row = activeRow, let current = review else { return }
        let existing = current.verdicts[row.id] ?? VerdictRecord(rowId: row.id)
        var updated = existing
        updated.comment = commentDraft
        updated.stepComments.removeAll { $0.stepIndex == stepIndex && $0.createdAt == createdAt }
        updated.updatedAt = Date().timeIntervalSince1970 * 1000
        saveVerdictOptimistically(rowId: row.id, next: updated)
    }

    @discardableResult
    private func saveVerdictOptimistically(rowId: String, next: VerdictRecord) -> Task<Void, Never> {
        guard var current = review else { return Task {} }
        let previous = current.verdicts[rowId]
        current.verdicts[rowId] = next
        review = current

        saveGenerations[rowId, default: 0] &+= 1
        let gen = saveGenerations[rowId]
        let revId = reviewId
        let activeClient = client
        return Task { [weak self] in
            do {
                let res = try await activeClient.saveDatasetReviewVerdict(
                    reviewId: revId,
                    rowId: rowId,
                    verdict: next.verdict,
                    tags: next.tags,
                    comment: next.comment,
                    stepComments: next.stepComments
                )
                guard let self, self.saveGenerations[rowId] == gen, var latest = self.review else { return }
                latest.verdicts[rowId] = res.verdict
                latest.tags = res.tags
                self.review = latest
            } catch {
                guard let self, self.saveGenerations[rowId] == gen, var latest = self.review else { return }
                if let previous {
                    latest.verdicts[rowId] = previous
                } else {
                    latest.verdicts.removeValue(forKey: rowId)
                }
                self.review = latest
                if self.activeRow?.id == rowId {
                    self.commentDraft = previous?.comment ?? ""
                }
                self.flash(BBClient.describe(error, plugin: "Studio", server: activeClient.baseURL), isError: true)
            }
        }
    }

    func toggleBlind() {
        guard var current = review else { return }
        let previous = current.blind
        let next = !previous
        current.blind = next
        review = current

        blindGeneration &+= 1
        let gen = blindGeneration
        let revId = reviewId
        let activeClient = client
        Task { [weak self] in
            do {
                let confirmed = try await activeClient.setDatasetReviewBlind(reviewId: revId, blind: next)
                guard let self, self.blindGeneration == gen, var latest = self.review else { return }
                latest.blind = confirmed
                self.review = latest
            } catch {
                guard let self, self.blindGeneration == gen, var latest = self.review else { return }
                latest.blind = previous
                self.review = latest
                self.flash(BBClient.describe(error, plugin: "Studio", server: activeClient.baseURL), isError: true)
            }
        }
    }

    func sendFeedback() {
        guard !sending, let current = review else { return }
        let pendingFlush = flushCommentSaveIfNeeded()
        sending = true
        let revId = reviewId
        let threadId = current.threadId
        let activeClient = client
        Task { [weak self] in
            defer { self?.sending = false }
            await pendingFlush?.value
            do {
                let result = try await activeClient.sendDatasetReviewFeedback(reviewId: revId, threadId: threadId)
                self?.flash(result.sent ? "Feedback sent to thread." : "Feedback saved.", isError: false)
            } catch {
                self?.flash(BBClient.describe(error, plugin: "Studio", server: activeClient.baseURL), isError: true)
            }
        }
    }

    func flash(_ message: String, isError: Bool) {
        statusBanner = (message, isError)
        bannerClearTask?.cancel()
        bannerClearTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled else { return }
            self?.statusBanner = nil
        }
    }
}

// MARK: Main View

struct DatasetReviewView: View {
    @StateObject private var model: DatasetReviewModel
    @State private var queueOpen = false
    @State private var tagsOpen = false

    init(reviewId: String) {
        _model = StateObject(wrappedValue: DatasetReviewModel(reviewId: reviewId))
    }

    var body: some View {
        Group {
            if model.loading && model.review == nil {
                ProgressView("Loading review…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let error = model.loadError, model.review == nil {
                ContentUnavailableView {
                    Label("Couldn't load review", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(error)
                } actions: {
                    Button("Try Again") {
                        Task { await model.load() }
                    }
                    .buttonStyle(.borderedProminent)
                }
            } else if let review = model.review {
                VStack(spacing: 0) {
                    if let banner = model.statusBanner {
                        HStack(spacing: 8) {
                            Image(systemName: banner.isError ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                            Text(banner.message)
                                .font(.footnote.weight(.medium))
                                .lineLimit(2)
                            Spacer(minLength: 0)
                        }
                        .foregroundStyle(banner.isError ? .white : .primary)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(banner.isError ? Color.red : Color.green.opacity(0.18))
                    }

                    stageArea(review: review)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)

                    if model.activeRow != nil {
                        Divider()
                        DatasetReviewGradingBar(model: model, review: review, tagsOpen: $tagsOpen)
                    }
                }
            }
        }
        .navigationTitle(model.review?.displayTitle ?? "Dataset Review")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if let review = model.review {
                    Button {
                        queueOpen = true
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "list.bullet")
                            Text(progressLabel)
                                .font(.caption.monospacedDigit().weight(.semibold))
                        }
                    }
                    .accessibilityIdentifier("reviewQueueButton")

                    Button {
                        model.showRawJson.toggle()
                    } label: {
                        Text("JSON")
                            .font(.caption.monospaced().weight(.semibold))
                            .foregroundStyle(model.showRawJson ? Color.accentColor : .primary)
                    }
                    .accessibilityLabel("Toggle raw JSON")

                    Button {
                        model.toggleBlind()
                    } label: {
                        Image(systemName: review.blind ? "eye.slash" : "eye")
                            .foregroundStyle(review.blind ? Color.accentColor : .primary)
                    }
                    .accessibilityLabel(review.blind ? "Blind mode on" : "Blind mode off")

                    Button {
                        model.sendFeedback()
                    } label: {
                        if model.sending {
                            ProgressView().controlSize(.small)
                        } else {
                            Text("Send").fontWeight(.semibold)
                        }
                    }
                    .disabled(model.sending)
                    .accessibilityIdentifier("reviewSendFeedbackButton")
                }
            }
        }
        .sheet(isPresented: $queueOpen) {
            DatasetReviewQueueSheet(model: model)
        }
        .sheet(isPresented: $tagsOpen) {
            DatasetReviewTagsSheet(model: model)
                .presentationDetents([.medium])
        }
        .task(id: model.reviewId) {
            await model.load()
        }
        .onChange(of: model.filter) { _, _ in
            model.flushCommentSaveIfNeeded()
            model.clampActiveIndex()
            model.syncCommentDraftForActiveRow()
        }
        .onChange(of: model.searchQuery) { _, _ in
            model.flushCommentSaveIfNeeded()
            model.clampActiveIndex()
            model.syncCommentDraftForActiveRow()
        }
        .onDisappear {
            model.flushCommentSaveIfNeeded()
        }
    }

    private var progressLabel: String {
        let s = model.stats
        if let pct = s.agreementPct {
            return "\(s.reviewed)/\(s.total) · \(pct)%"
        }
        return "\(s.reviewed)/\(s.total)"
    }

    @ViewBuilder
    private func stageArea(review: DatasetReview) -> some View {
        if let row = model.activeRow {
            if model.showRawJson {
                DatasetReviewRawJsonView(json: formatRowForRawJson(row: row, blind: model.activeRowBlind))
            } else {
                switch review.stage {
                case .pair:
                    DatasetReviewPairStage(
                        row: row,
                        blind: model.activeRowBlind,
                        gradingMode: review.gradingMode,
                        client: model.client
                    )
                case .transcript:
                    DatasetReviewTranscriptStage(
                        row: row,
                        blind: model.activeRowBlind,
                        gradingMode: review.gradingMode,
                        verdict: model.activeVerdict,
                        onAddStepComment: { idx, text in model.addStepComment(stepIndex: idx, text: text) },
                        onRemoveStepComment: { idx, ts in model.removeStepComment(stepIndex: idx, createdAt: ts) }
                    )
                case .single:
                    DatasetReviewSingleStage(
                        row: row,
                        blind: model.activeRowBlind,
                        gradingMode: review.gradingMode,
                        client: model.client
                    )
                case .custom:
                    DatasetReviewCustomStage(
                        rendererHtml: review.rendererHtml ?? "",
                        row: row,
                        blind: model.activeRowBlind
                    )
                }
            }
        } else {
            ContentUnavailableView {
                Label("No matching rows", systemImage: "line.3.horizontal.decrease.circle")
            } description: {
                Text("Clear your filter or search to see all rows.")
            } actions: {
                Button("Show All") {
                    model.filter = .all
                    model.searchQuery = ""
                }
                .buttonStyle(.bordered)
            }
        }
    }
}

// MARK: Queue Sheet

private struct DatasetReviewQueueSheet: View {
    @ObservedObject var model: DatasetReviewModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("Filter", selection: $model.filter) {
                    Text("All").tag(DatasetReviewQueueFilter.all)
                    Text(model.hasAnyJudge ? "Disagreed" : "Failed").tag(DatasetReviewQueueFilter.flagged)
                    Text("Todo").tag(DatasetReviewQueueFilter.todo)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)

                List {
                    let rows = model.filteredRows
                    ForEach(Array(rows.enumerated()), id: \.element.id) { idx, row in
                        let verdict = model.review?.verdicts[row.id]
                        let rowBlind = isRowBlind(reviewBlind: model.review?.blind ?? true, verdict: verdict)
                        let mode = model.review?.gradingMode ?? .pairwise
                        Button {
                            model.selectRow(at: idx)
                            dismiss()
                        } label: {
                            HStack(spacing: 10) {
                                Circle()
                                    .fill(statusColor(row: row, verdict: verdict, blind: rowBlind, mode: mode))
                                    .frame(width: 9, height: 9)
                                Text(row.label)
                                    .font(.subheadline)
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                Spacer(minLength: 8)
                                if let v = verdict?.verdict, !v.isEmpty {
                                    Text(formatVerdictLabel(v, mode: mode))
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(.secondary)
                                }
                                if model.activeRow?.id == row.id {
                                    Image(systemName: "checkmark")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                        }
                    }
                }
                .listStyle(.plain)
            }
            .searchable(text: $model.searchQuery, prompt: "Search rows")
            .navigationTitle("Queue (\(model.filteredRows.count))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }

    private func statusColor(row: DatasetRow, verdict: VerdictRecord?, blind: Bool, mode: GradingMode) -> Color {
        if blind {
            return Color.secondary.opacity(0.35)
        }
        if hasHumanVerdict(verdict) {
            if normalizeVerdict(verdict?.verdict, mode: mode) == "skip" {
                return .orange
            }
            switch rowAgreement(row: row, verdict: verdict, mode: mode) {
            case .agreed: return .green
            case .disagreed: return .red
            case nil: return .accentColor
            }
        }
        if normalizeVerdict(row.judge?.verdict, mode: mode) == "fail" {
            return .red.opacity(0.6)
        }
        return Color.secondary.opacity(0.35)
    }
}

// MARK: Tags Sheet

private struct DatasetReviewTagsSheet: View {
    @ObservedObject var model: DatasetReviewModel
    @Environment(\.dismiss) private var dismiss
    @State private var newTag = ""

    var body: some View {
        NavigationStack {
            List {
                Section("Add tag") {
                    HStack {
                        TextField("New tag…", text: $newTag)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .onSubmit { addNewTag() }
                        Button("Add") { addNewTag() }
                            .disabled(newTag.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }

                let allTags = Set((model.review?.tags ?? []) + (model.activeVerdict?.tags ?? [])).sorted()
                if !allTags.isEmpty {
                    Section("Tags") {
                        ForEach(allTags, id: \.self) { tag in
                            let selected = model.activeVerdict?.tags.contains(tag) ?? false
                            Button {
                                model.toggleTag(tag)
                            } label: {
                                HStack {
                                    Text(tag).foregroundStyle(.primary)
                                    Spacer()
                                    if selected {
                                        Image(systemName: "checkmark").foregroundStyle(Color.accentColor)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Row Tags")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }

    private func addNewTag() {
        let trimmed = newTag.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if !(model.activeVerdict?.tags.contains(trimmed) ?? false) {
            model.toggleTag(trimmed)
        }
        newTag = ""
    }
}

// MARK: Raw JSON View

private struct DatasetReviewRawJsonView: View {
    let json: String
    @State private var copied = false

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Raw Row JSON")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    UIPasteboard.general.string = json
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(1.5))
                        copied = false
                    }
                } label: {
                    Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption.weight(.medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(.bar)

            Divider()

            ScrollView([.vertical, .horizontal]) {
                Text(json)
                    .font(.system(.caption, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
            }
        }
    }
}

// MARK: Shared Prompt & Judge Banners

private struct PromptBanner: View {
    let prompt: String
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                withAnimation(.snappy) { expanded.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Text("Prompt")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Spacer()
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
            }
            .buttonStyle(.plain)

            Text(prompt)
                .font(.subheadline)
                .lineLimit(expanded ? nil : 2)
                .textSelection(.enabled)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.fill.quaternary)
    }
}

private struct JudgeBanner: View {
    let judge: JudgeInfo
    let gradingMode: GradingMode

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Image(systemName: "scale.3d")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text(judge.label ?? "Judge")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                if let verdict = judge.verdict {
                    Text(formatVerdictLabel(verdict, mode: gradingMode))
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(.fill.tertiary, in: .capsule)
                } else if let score = judge.score {
                    Text(String(format: "%.1f", score))
                        .font(.caption.monospacedDigit().weight(.semibold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(.fill.tertiary, in: .capsule)
                }
                Spacer(minLength: 0)
            }
            if let rationale = judge.rationale, !rationale.isEmpty {
                Text(rationale)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color.indigo.opacity(0.08))
    }
}

// MARK: Stage Views

private struct DatasetReviewPairStage: View {
    @Environment(\.horizontalSizeClass) private var sizeClass
    let row: DatasetRow
    let blind: Bool
    let gradingMode: GradingMode
    let client: BBClient
    @State private var selectedSide = 0

    var body: some View {
        VStack(spacing: 0) {
            if let prompt = row.prompt, !prompt.isEmpty {
                PromptBanner(prompt: prompt)
                Divider()
            }
            if !blind, let judge = row.judge, judge.verdict != nil || judge.score != nil || judge.rationale != nil {
                JudgeBanner(judge: judge, gradingMode: gradingMode)
                Divider()
            }

            if sizeClass == .regular {
                HStack(spacing: 0) {
                    candidatePane(title: labelFor(row.a, fallback: "Candidate A"), candidate: row.a)
                    Divider()
                    candidatePane(title: labelFor(row.b, fallback: "Candidate B"), candidate: row.b)
                }
            } else {
                Picker("Candidate", selection: $selectedSide) {
                    Text(labelFor(row.a, fallback: "A")).tag(0)
                    Text(labelFor(row.b, fallback: "B")).tag(1)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)

                Divider()

                if selectedSide == 0 {
                    candidatePane(title: labelFor(row.a, fallback: "Candidate A"), candidate: row.a)
                } else {
                    candidatePane(title: labelFor(row.b, fallback: "Candidate B"), candidate: row.b)
                }
            }
        }
    }

    private func labelFor(_ candidate: CandidateView?, fallback: String) -> String {
        if blind { return fallback }
        let raw = candidate?.label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw.isEmpty ? fallback : raw
    }

    @ViewBuilder
    private func candidatePane(title: String, candidate: CandidateView?) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if sizeClass == .regular {
                Text(title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                Divider()
            }
            if let candidate {
                CandidateContentView(candidate: candidate, client: client)
            } else {
                ContentUnavailableView("Empty", systemImage: "doc")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct DatasetReviewSingleStage: View {
    let row: DatasetRow
    let blind: Bool
    let gradingMode: GradingMode
    let client: BBClient
    @State private var tab = 0

    var body: some View {
        VStack(spacing: 0) {
            if let prompt = row.prompt, !prompt.isEmpty {
                PromptBanner(prompt: prompt)
                Divider()
            }
            if !blind, let judge = row.judge, judge.verdict != nil || judge.score != nil || judge.rationale != nil {
                JudgeBanner(judge: judge, gradingMode: gradingMode)
                Divider()
            }
            if row.reference != nil {
                Picker("View", selection: $tab) {
                    Text("Output").tag(0)
                    Text("Reference").tag(1)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                Divider()
            }

            if tab == 1, let ref = row.reference {
                CandidateContentView(candidate: ref, client: client)
            } else if let output = row.output {
                CandidateContentView(candidate: output, client: client)
            } else {
                ContentUnavailableView("No output", systemImage: "doc")
            }
        }
    }
}

private struct DatasetReviewTranscriptStage: View {
    let row: DatasetRow
    let blind: Bool
    let gradingMode: GradingMode
    let verdict: VerdictRecord?
    let onAddStepComment: (Int, String) -> Void
    let onRemoveStepComment: (Int, Double) -> Void

    @State private var pinningStepIndex: Int?
    @State private var pinDraft = ""

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
                if let prompt = row.prompt, !prompt.isEmpty {
                    PromptBanner(prompt: prompt)
                        .clipShape(.rect(cornerRadius: 10))
                }
                if !blind, let judge = row.judge, judge.verdict != nil || judge.score != nil || judge.rationale != nil {
                    JudgeBanner(judge: judge, gradingMode: gradingMode)
                        .clipShape(.rect(cornerRadius: 10))
                }

                ForEach(row.steps ?? []) { step in
                    stepCard(step)
                }
            }
            .padding(12)
        }
        .onChange(of: row.id) { _, _ in
            pinningStepIndex = nil
            pinDraft = ""
        }
    }

    @ViewBuilder
    private func stepCard(_ step: TranscriptStep) -> some View {
        let hasError = !(step.error?.isEmpty ?? true)
        let pinned = (verdict?.stepComments ?? []).filter { $0.stepIndex == step.index }

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text("#\(step.index)")
                    .font(.caption2.monospacedDigit().weight(.semibold))
                    .foregroundStyle(.secondary)
                Text(step.role.uppercased())
                    .font(.caption2.weight(.bold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(roleColor(step.role).opacity(0.15), in: .capsule)
                    .foregroundStyle(roleColor(step.role))
                if let name = step.name, !name.isEmpty {
                    Text(name)
                        .font(.caption.monospaced().weight(.semibold))
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                if let ms = step.latencyMs {
                    Text("\(Int(ms))ms")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                Button {
                    if pinningStepIndex == step.index {
                        pinningStepIndex = nil
                        pinDraft = ""
                    } else {
                        pinningStepIndex = step.index
                        pinDraft = ""
                    }
                } label: {
                    Label("Pin note", systemImage: "pin")
                        .font(.caption2.weight(.medium))
                }
                .buttonStyle(.borderless)
            }

            if let text = step.text, !text.isEmpty {
                Text(text)
                    .font(.subheadline)
                    .textSelection(.enabled)
            }

            if let args = step.args, !args.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Args").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                    Text(args)
                        .font(.system(.caption, design: .monospaced))
                        .textSelection(.enabled)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(.fill.quaternary, in: .rect(cornerRadius: 6))
                }
            }

            if let output = step.output, !output.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Output").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                    Text(output)
                        .font(.system(.caption, design: .monospaced))
                        .textSelection(.enabled)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(.fill.quaternary, in: .rect(cornerRadius: 6))
                }
            }

            if let error = step.error, !error.isEmpty {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(.red)
                    Text(error)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(.red)
                        .textSelection(.enabled)
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.red.opacity(0.08), in: .rect(cornerRadius: 6))
            }

            if !pinned.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(pinned, id: \.createdAt) { comment in
                        HStack(alignment: .top, spacing: 6) {
                            Text("@step #\(comment.stepIndex)")
                                .font(.caption2.monospaced().weight(.semibold))
                                .foregroundStyle(Color.accentColor)
                            Text(comment.text)
                                .font(.caption)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Button {
                                onRemoveStepComment(comment.stepIndex, comment.createdAt)
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(6)
                        .background(Color.accentColor.opacity(0.08), in: .rect(cornerRadius: 6))
                    }
                }
            }

            if pinningStepIndex == step.index {
                HStack(spacing: 8) {
                    TextField("Note for @step #\(step.index)…", text: $pinDraft, axis: .vertical)
                        .font(.caption)
                        .textFieldStyle(.roundedBorder)
                        .lineLimit(1...3)
                    Button("Save") {
                        let text = pinDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !text.isEmpty {
                            onAddStepComment(step.index, text)
                        }
                        pinningStepIndex = nil
                        pinDraft = ""
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(pinDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .padding(12)
        .background(.background, in: .rect(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(hasError ? Color.red.opacity(0.6) : Color.secondary.opacity(0.2), lineWidth: hasError ? 1.5 : 1)
        )
    }

    private func roleColor(_ role: String) -> Color {
        switch role.lowercased() {
        case "user": return .blue
        case "assistant": return .indigo
        case "tool", "function": return .orange
        case "system": return .gray
        default: return .secondary
        }
    }
}

// MARK: Candidate Content Renderer

private struct CandidateContentView: View {
    let candidate: CandidateView
    let client: BBClient

    var body: some View {
        switch candidate.kind {
        case .image:
            let url = client.datasetReviewAssetURL(for: candidate.assetUrl)
            Zoomable(maximum: 8) {
                DownsampledRemoteImage(url: url, pixels: 2048, contentMode: .fit) {
                    VStack(spacing: 8) {
                        if url != nil {
                            ProgressView()
                        } else {
                            Image(systemName: "photo")
                                .font(.title2)
                                .foregroundStyle(.secondary)
                            Text("Invalid image URL")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(.secondarySystemBackground))
        case .html:
            DatasetReviewUntrustedHTMLView(
                html: candidate.html,
                url: client.datasetReviewAssetURL(for: candidate.assetUrl)
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        case .markdown:
            ScrollView {
                MarkdownText(candidate.text ?? "")
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
            }
        case .code:
            ScrollView([.vertical, .horizontal]) {
                Text(candidate.text ?? "")
                    .font(.system(.caption, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
            }
            .background(Color(.secondarySystemBackground))
        case .text:
            ScrollView {
                Text(candidate.text ?? "")
                    .font(.body)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
            }
        }
    }
}

/// Sandboxed `WKWebView` for untrusted candidate HTML with JavaScript disabled.
private struct DatasetReviewUntrustedHTMLView: UIViewRepresentable {
    let html: String?
    let url: URL?

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let config = UntrustedWeb.configuration()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .systemBackground
        WebZoom.enable(webView)
        load(in: webView, coordinator: context.coordinator)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        if context.coordinator.lastHtml != html || context.coordinator.lastUrl != url {
            load(in: webView, coordinator: context.coordinator)
        }
    }

    private func load(in webView: WKWebView, coordinator: Coordinator) {
        coordinator.lastHtml = html
        coordinator.lastUrl = url
        if let html, !html.isEmpty {
            coordinator.allowed = nil
            webView.loadHTMLString(html, baseURL: nil)
        } else if let url {
            coordinator.allowed = url
            webView.load(URLRequest(url: url))
        } else {
            coordinator.allowed = nil
            webView.loadHTMLString("", baseURL: nil)
        }
    }

    final class Coordinator: UntrustedWebGuard {
        var lastHtml: String?
        var lastUrl: URL?

        init() { super.init(allowed: nil) }
    }
}

/// Custom renderer stage: loads `rendererHtml` and delivers `{ type: "dataset-review:row", row, blind }` via `postMessage`.
private struct DatasetReviewCustomStage: UIViewRepresentable {
    let rendererHtml: String
    let row: DatasetRow
    let blind: Bool

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let config = UntrustedWeb.configuration()
        WebZoom.enable(config)
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        WebZoom.enable(webView)
        context.coordinator.webView = webView
        context.coordinator.pendingPayload = payloadJSON(row: row, blind: blind)
        context.coordinator.lastHtml = rendererHtml
        webView.loadHTMLString(rendererHtml, baseURL: nil)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let payload = payloadJSON(row: row, blind: blind)
        context.coordinator.pendingPayload = payload
        if context.coordinator.lastHtml != rendererHtml {
            context.coordinator.lastHtml = rendererHtml
            context.coordinator.loaded = false
            webView.loadHTMLString(rendererHtml, baseURL: nil)
        } else if context.coordinator.loaded {
            context.coordinator.deliver(payload)
        }
    }

    private func payloadJSON(row: DatasetRow, blind: Bool) -> String {
        let rowJson = formatRowForRawJson(row: row, blind: blind)
        return "{\"type\":\"dataset-review:row\",\"row\":\(rowJson),\"blind\":\(blind ? "true" : "false")}"
    }

    final class Coordinator: UntrustedWebGuard {
        weak var webView: WKWebView?
        var lastHtml: String?
        var loaded = false
        var pendingPayload: String?

        init() { super.init(allowed: nil) }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            loaded = true
            if let payload = pendingPayload {
                deliver(payload)
            }
        }

        func deliver(_ payload: String) {
            let js = "window.postMessage(\(payload), '*');"
            webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }
}

// MARK: Bottom Grading Bar

private struct DatasetReviewGradingBar: View {
    @ObservedObject var model: DatasetReviewModel
    let review: DatasetReview
    @Binding var tagsOpen: Bool

    var body: some View {
        VStack(spacing: 8) {
            // Navigation, Auto-next, and Tags row
            HStack(spacing: 10) {
                HStack(spacing: 4) {
                    Button {
                        model.goPrevious()
                    } label: {
                        Image(systemName: "chevron.left")
                            .frame(width: 32, height: 30)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(model.activeIndex <= 0)
                    .accessibilityLabel("Previous row")

                    Text("\(model.activeIndex + 1)/\(max(1, model.filteredRows.count))")
                        .font(.caption.monospacedDigit().weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(minWidth: 44)

                    Button {
                        model.goNext()
                    } label: {
                        Image(systemName: "chevron.right")
                            .frame(width: 32, height: 30)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(model.activeIndex + 1 >= model.filteredRows.count)
                    .accessibilityLabel("Next row")
                }

                Spacer(minLength: 4)

                Button {
                    model.autoNext.toggle()
                } label: {
                    Label("Auto", systemImage: model.autoNext ? "arrow.right.circle.fill" : "arrow.right.circle")
                        .font(.caption.weight(.medium))
                }
                .buttonStyle(.bordered)
                .tint(model.autoNext ? .accentColor : .secondary)
                .controlSize(.small)
                .accessibilityLabel(model.autoNext ? "Auto-next on" : "Auto-next off")

                let tagCount = model.activeVerdict?.tags.count ?? 0
                Button {
                    tagsOpen = true
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "tag")
                        if tagCount > 0 {
                            Text("\(tagCount)").monospacedDigit()
                        }
                    }
                    .font(.caption.weight(.medium))
                }
                .buttonStyle(.bordered)
                .tint(tagCount > 0 ? .accentColor : .secondary)
                .controlSize(.small)
                .accessibilityLabel("Row tags")
            }

            // Large thumb-friendly verdict buttons
            verdictButtonsRow

            // Multi-line Notes field (native iOS dictation works via keyboard mic)
            TextField("Notes…", text: $model.commentDraft, axis: .vertical)
                .font(.subheadline)
                .lineLimit(1...4)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(.fill.quaternary, in: .rect(cornerRadius: 10))
                .onChange(of: model.commentDraft) { _, _ in
                    model.onCommentDraftChanged()
                }
                .onSubmit {
                    model.flushCommentSaveIfNeeded()
                }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(.bar)
    }

    @ViewBuilder
    private var verdictButtonsRow: some View {
        let current = normalizeVerdict(model.activeVerdict?.verdict, mode: review.gradingMode)
        switch review.gradingMode {
        case .pairwise:
            HStack(spacing: 8) {
                verdictButton("A", value: "a", selected: current == "a", tint: .blue)
                verdictButton("Tie", value: "tie", selected: current == "tie", tint: .indigo)
                verdictButton("B", value: "b", selected: current == "b", tint: .purple)
                verdictButton("Skip", value: "skip", selected: current == "skip", tint: .secondary)
            }
        case .binary:
            HStack(spacing: 8) {
                verdictButton("Pass", value: "pass", selected: current == "pass", tint: .green)
                verdictButton("Fail", value: "fail", selected: current == "fail", tint: .red)
                verdictButton("Skip", value: "skip", selected: current == "skip", tint: .secondary)
            }
        case .rubric:
            HStack(spacing: 6) {
                ForEach(["1", "2", "3", "4", "5"], id: \.self) { score in
                    verdictButton(score, value: score, selected: current == score, tint: .accentColor)
                }
                verdictButton("Skip", value: "skip", selected: current == "skip", tint: .secondary)
            }
        }
    }

    @ViewBuilder
    private func verdictButton(_ title: String, value: String, selected: Bool, tint: Color) -> some View {
        Button {
            model.setVerdict(value)
        } label: {
            Text(title)
                .font(.subheadline.weight(.semibold))
                .frame(maxWidth: .infinity)
                .frame(minHeight: 38)
        }
        .buttonStyle(.borderedProminent)
        .tint(selected ? tint : Color(.systemGray5))
        .foregroundStyle(selected ? .white : .primary)
    }
}
