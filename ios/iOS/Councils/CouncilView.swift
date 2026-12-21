import SwiftUI

private let councilDotColors: [Color] = [
    Color(red: 0.25, green: 0.85, blue: 0.62),
    Color(red: 0.96, green: 0.69, blue: 0.26),
    Color(red: 0.52, green: 0.58, blue: 0.98),
    Color(red: 0.96, green: 0.44, blue: 0.52),
    Color(red: 0.28, green: 0.82, blue: 0.94),
    Color(red: 0.72, green: 0.54, blue: 0.98),
]

private func memberDotColor(_ index: Int) -> Color {
    councilDotColors[index % councilDotColors.count]
}

private func cleanCouncilAssistantText(_ text: String) -> String {
    text
        .split(separator: "\n", omittingEmptySubsequences: false)
        .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("::next{") }
        .joined(separator: "\n")
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

private func stripCouncilUserWrapper(_ text: String) -> String {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if (trimmed.hasPrefix("[Council: ") || trimmed.hasPrefix("[Group: ")), let range = trimmed.range(of: "\n\n") {
        return String(trimmed[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if trimmed.hasPrefix("[Council cross-check for ") || trimmed.hasPrefix("[Group cross-check for ") {
        return "__CROSS_CHECK__"
    }
    return trimmed
}

private struct CouncilStreamTurn: Identifiable {
    enum Kind {
        case user
        case divider
        case member
    }

    let id: String
    let kind: Kind
    let createdAt: Double
    let text: String
    let member: CouncilMemberState?
    let memberIndex: Int
    let stepCount: Int
}

private func kindRank(_ kind: CouncilStreamTurn.Kind) -> Int {
    switch kind {
    case .user: return 0
    case .divider: return 1
    case .member: return 2
    }
}

private func buildCouncilStream(
    members: [CouncilMemberState],
    timelines: [String: [TimelineRow]]
) -> [CouncilStreamTurn] {
    var items: [CouncilStreamTurn] = []
    var seenPrompts: [(normalized: String, ts: Double)] = []
    var seenDividers: [Double] = []

    for (memberIndex, member) in members.enumerated() {
        let rows = timelines[member.id] ?? []
        var pendingSteps = 0

        if rows.isEmpty, let latest = member.latestText, !latest.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(CouncilStreamTurn(
                id: "fallback:\(member.id)",
                kind: .member,
                createdAt: member.updatedAt,
                text: cleanCouncilAssistantText(latest),
                member: member,
                memberIndex: memberIndex,
                stepCount: 0
            ))
            continue
        }

        for (idx, row) in rows.enumerated() {
            let ts = row.createdAt ?? member.updatedAt + Double(idx)
            if row.kind == "turn" || row.kind == "work" {
                pendingSteps += max(1, row.summaryCount ?? 1)
                continue
            }
            if row.role == "user" {
                pendingSteps = 0
                let clean = stripCouncilUserWrapper(row.text ?? "")
                guard !clean.isEmpty else { continue }
                if clean == "__CROSS_CHECK__" {
                    if !seenDividers.contains(where: { abs($0 - ts) < 60_000 }) {
                        seenDividers.append(ts)
                        items.append(CouncilStreamTurn(
                            id: "div:\(member.id):\(row.id)",
                            kind: .divider,
                            createdAt: ts,
                            text: "Discussion round",
                            member: nil,
                            memberIndex: 0,
                            stepCount: 0
                        ))
                    }
                    continue
                }
                let normalized = clean.lowercased().split(whereSeparator: \.isWhitespace).joined(separator: " ")
                if !seenPrompts.contains(where: { $0.normalized == normalized && abs($0.ts - ts) < 60_000 }) {
                    seenPrompts.append((normalized, ts))
                    items.append(CouncilStreamTurn(
                        id: "user:\(member.id):\(row.id)",
                        kind: .user,
                        createdAt: ts,
                        text: clean,
                        member: nil,
                        memberIndex: 0,
                        stepCount: 0
                    ))
                }
                continue
            }
            if row.role == "assistant", let raw = row.text {
                let clean = cleanCouncilAssistantText(raw)
                guard !clean.isEmpty else { continue }
                items.append(CouncilStreamTurn(
                    id: "asst:\(member.id):\(row.id)",
                    kind: .member,
                    createdAt: ts,
                    text: clean,
                    member: member,
                    memberIndex: memberIndex,
                    stepCount: pendingSteps
                ))
                pendingSteps = 0
            }
        }
    }

    let chronological = items.sorted { a, b in
        if a.createdAt != b.createdAt { return a.createdAt < b.createdAt }
        let ra = kindRank(a.kind), rb = kindRank(b.kind)
        if ra != rb { return ra < rb }
        if a.memberIndex != b.memberIndex { return a.memberIndex < b.memberIndex }
        return a.id < b.id
    }

    var bucketed: [(bucket: Int, turn: CouncilStreamTurn)] = []
    bucketed.reserveCapacity(chronological.count)
    var currentBucket = 0
    var anchorTs: Double?
    for turn in chronological {
        if let anchor = anchorTs, turn.createdAt - anchor < 1500 {
            bucketed.append((currentBucket, turn))
        } else {
            currentBucket += 1
            anchorTs = turn.createdAt
            bucketed.append((currentBucket, turn))
        }
    }

    return bucketed
        .sorted { a, b in
            if a.bucket != b.bucket { return a.bucket < b.bucket }
            let ra = kindRank(a.turn.kind), rb = kindRank(b.turn.kind)
            if ra != rb { return ra < rb }
            if a.turn.createdAt != b.turn.createdAt { return a.turn.createdAt < b.turn.createdAt }
            if a.turn.memberIndex != b.turn.memberIndex { return a.turn.memberIndex < b.turn.memberIndex }
            return a.turn.id < b.turn.id
        }
        .map(\.turn)
}

private struct QueuedFollowup: Identifiable {
    let id = UUID()
    let text: String
}

struct CouncilView: View {
    let councilId: String
    @EnvironmentObject private var app: AppModel
    @ObservedObject private var router = Router.shared
    @Environment(\.dismiss) private var dismiss
    @Environment(\.look) private var look

    @State private var council: CouncilDetail?
    @State private var providers: [CouncilProviderOption] = []
    @State private var timelines: [String: [TimelineRow]] = [:]
    @State private var turns: [CouncilStreamTurn] = []
    @State private var loading = true
    @State private var error: String?

    @State private var draft = ""
    @State private var sending = false
    @State private var queuedFollowups: [QueuedFollowup] = []
    @State private var discussing = false
    @State private var synthesizing = false
    @State private var membersSheetOpen = false
    @StateObject private var talk = HoldToTalk(threadId: nil)
    @State private var talkTyped: String?

    var body: some View {
        Group {
            if loading && council == nil {
                ProgressView("Loading council…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let council {
                councilBody(council)
            } else {
                ContentUnavailableView(
                    "Group not found",
                    systemImage: "person.2.slash",
                    description: Text(error ?? "This council may have been deleted.")
                )
            }
        }
        .navigationTitle(council?.title ?? "Group")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let council {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        membersSheetOpen = true
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "person.2")
                            Text("\(council.members.count)")
                                .font(.caption.monospacedDigit())
                        }
                    }
                    .accessibilityLabel("Group members")

                    Menu {
                        Button {
                            Task { await runDiscuss() }
                        } label: {
                            Label("Discuss (Cross-check)", systemImage: "arrow.triangle.2.circlepath")
                        }
                        .disabled(discussing || council.members.count < 2)

                        Button {
                            Task { await runSynthesize() }
                        } label: {
                            Label("Synthesize", systemImage: "sparkles")
                        }
                        .disabled(synthesizing)

                        Divider()

                        Button {
                            Task { await archiveCouncil() }
                        } label: {
                            Label("Archive", systemImage: "archivebox")
                        }

                        Button(role: .destructive) {
                            Task { await deleteCouncil() }
                        } label: {
                            Label("Delete", systemImage: "trash")
                        }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                }
            }
        }
        .sheet(isPresented: $membersSheetOpen) {
            if let council {
                CouncilMembersManageSheet(
                    council: council,
                    providers: providers,
                    onRefresh: { Task { await load(includeTimelines: true) } }
                )
                .environmentObject(app)
            }
        }
        .onAppear {
            let insert: (String) -> Void = { spoken in
                draft = TalkDraft.finished(spoken, typed: &talkTyped, draft: draft)
            }
            talk.insert = insert
            talk.send = insert
        }
        .modifier(TalkDraft(talk: talk, draft: $draft, typed: $talkTyped))
        .modifier(TalkLifecycle(talk: talk))
        .task(id: councilId) {
            await loadPresets()
            await load(includeTimelines: true)
            while !Task.isCancelled {
                let running = council?.anyRunning == true || council?.latestSynthesis?.status == "running"
                await EnergyGate.shared.pollWait(running ? .seconds(2.5) : .seconds(10))
                if Task.isCancelled { break }
                await load(includeTimelines: true)
            }
        }
    }

    @ViewBuilder
    private func councilBody(_ council: CouncilDetail) -> some View {
        let repliedCount = council.members.filter { !($0.latestText?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) }.count

        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if let error {
                        Text(error)
                            .font(.caption)
                            .foregroundStyle(.red)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .background(.red.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
                    }

                    ForEach(turns) { turn in
                        switch turn.kind {
                        case .user:
                            HStack {
                                Spacer(minLength: 40)
                                Text(turn.text)
                                    .font(.subheadline)
                                    .foregroundStyle(.primary)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 9)
                                    .background(.primary.opacity(0.09), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                            }

                        case .divider:
                            HStack(spacing: 10) {
                                Rectangle().fill(.secondary.opacity(0.25)).frame(height: 0.5)
                                Text(turn.text)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                Rectangle().fill(.secondary.opacity(0.25)).frame(height: 0.5)
                            }
                            .padding(.vertical, 4)

                        case .member:
                            if let member = turn.member {
                                CouncilMemberBubble(
                                    turn: turn,
                                    member: member,
                                    onPing: { insertPing(member.name) },
                                    onOpenThread: { threadId in
                                        router.path.append(.thread(id: threadId))
                                    }
                                )
                            }
                        }
                    }

                    // Pending interactions
                    ForEach(council.members.filter { $0.needsInput && $0.threadId != nil }) { member in
                        HStack {
                            Image(systemName: "exclamationmark.circle.fill")
                                .foregroundStyle(.orange)
                            Text("\(member.name) needs your input")
                                .font(.caption.weight(.medium))
                            Spacer()
                            if let threadId = member.threadId {
                                Button("Open") {
                                    router.path.append(.thread(id: threadId))
                                }
                                .font(.caption.weight(.semibold))
                                .buttonStyle(.bordered)
                                .controlSize(.mini)
                            }
                        }
                        .padding(10)
                        .background(.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
                    }

                    // Working indicator
                    if council.anyRunning {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.mini)
                            Text("\(council.runningMembers.map(\.name).joined(separator: ", ")) \(council.runningMembers.count == 1 ? "is" : "are") thinking…")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .padding(.top, 4)
                    }

                    // Synthesis card
                    if council.latestSynthesis != nil || (!council.anyRunning && repliedCount >= 2) {
                        CouncilSynthesisCard(
                            synthesis: council.latestSynthesis,
                            synthesizing: synthesizing,
                            onSynthesize: { Task { await runSynthesize() } }
                        )
                    }

                    Color.clear.frame(height: 4).id("bottom")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .refreshable {
                await load(includeTimelines: true)
            }
            .onChange(of: turns.count) { _, _ in
                withAnimation(.easeOut(duration: 0.2)) {
                    proxy.scrollTo("bottom", anchor: .bottom)
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            councilComposer(council)
        }
        .onChange(of: council.anyRunning) { _, running in
            if !running && !queuedFollowups.isEmpty {
                queuedFollowups.removeAll()
            }
        }
    }

    @ViewBuilder
    private func councilComposer(_ council: CouncilDetail) -> some View {
        let hasText = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

        VStack(spacing: 6) {
            if !queuedFollowups.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text("QUEUED FOLLOW-UP")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.secondary)
                    ForEach(queuedFollowups) { item in
                        Text(item.text)
                            .font(.caption)
                            .lineLimit(1)
                            .foregroundStyle(.primary.opacity(0.85))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 12))
                .padding(.horizontal, 12)
            }

            VStack(spacing: 8) {
                // Quick @Member ping chips
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(Array(council.members.enumerated()), id: \.element.id) { idx, member in
                            Button {
                                insertPing(member.name)
                            } label: {
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(memberDotColor(idx))
                                        .frame(width: 6, height: 6)
                                    Text("@\(member.name)")
                                        .font(.caption2.weight(.medium))
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(.primary.opacity(0.07), in: Capsule())
                                .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                HStack(alignment: .bottom, spacing: 8) {
                    TextField(
                        council.anyRunning ? "Queue a follow-up or @ping…" : "Message council or @ping…",
                        text: $draft,
                        axis: .vertical
                    )
                    .lineLimit(1...6)
                    .font(.subheadline)
                    .padding(.vertical, 6)

                    // Dictation mic button
                    Button {
                        if talk.isActive {
                            talk.end()
                        } else {
                            talk.startDictation()
                        }
                    } label: {
                        Image(systemName: talk.isActive ? "stop.circle.fill" : "mic")
                            .font(.system(size: 17))
                            .foregroundStyle(talk.isActive ? .red : .secondary)
                            .frame(width: 30, height: 30)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(talk.isActive ? "Stop dictation" : "Dictate")

                    if council.anyRunning && !hasText {
                        Button {
                            Task { await stopCouncil() }
                        } label: {
                            Image(systemName: "stop.fill")
                                .font(.system(size: 12, weight: .bold))
                                .foregroundStyle(Color(uiColor: .systemBackground))
                                .frame(width: 32, height: 30)
                                .background(.primary, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Stop council")
                    } else {
                        Button {
                            Task { await sendFollowup(council) }
                        } label: {
                            Image(systemName: "arrow.up")
                                .font(.system(size: 14, weight: .bold))
                                .foregroundStyle(hasText && !sending ? Color(uiColor: .systemBackground) : .secondary)
                                .frame(width: 32, height: 30)
                                .background(
                                    hasText && !sending ? AnyShapeStyle(.primary) : AnyShapeStyle(.primary.opacity(0.14)),
                                    in: RoundedRectangle(cornerRadius: 9, style: .continuous)
                                )
                        }
                        .disabled(!hasText || sending)
                        .buttonStyle(.plain)
                        .accessibilityLabel(council.anyRunning ? "Queue follow-up" : "Send")
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .strokeBorder(.primary.opacity(0.12), lineWidth: 0.75)
            )
            .padding(.horizontal, 12)
            .padding(.bottom, 8)
        }
        .padding(.top, 4)
    }

    private func insertPing(_ name: String) {
        let token = "@\(name) "
        if draft.lowercased().contains(token.trimmingCharacters(in: .whitespaces).lowercased()) { return }
        draft = draft.trimmingCharacters(in: .whitespaces).isEmpty ? token : "\(draft.trimmingCharacters(in: .whitespaces)) \(token)"
    }

    private func loadPresets() async {
        if let res = try? await app.client.councilPresets() {
            providers = res.providers
        }
    }

    private func rebuildTurns() {
        guard let council else {
            turns = []
            return
        }
        turns = buildCouncilStream(members: council.members, timelines: timelines)
    }

    private func load(includeTimelines: Bool) async {
        do {
            let loaded = try await app.client.councilGet(councilId)
            council = loaded
            error = nil
            loading = false
            if includeTimelines, let loaded {
                var next = timelines
                await withTaskGroup(of: (String, [TimelineRow]?).self) { group in
                    for member in loaded.members {
                        guard let threadId = member.threadId else { continue }
                        group.addTask {
                            let rows = try? await app.client.timeline(threadId, segments: 12).rows
                            return (member.id, rows)
                        }
                    }
                    for await (memberId, rows) in group {
                        if let rows { next[memberId] = rows }
                    }
                }
                timelines = next
            }
            rebuildTurns()
        } catch {
            self.error = error.localizedDescription
            loading = false
        }
    }

    private func sendFollowup(_ council: CouncilDetail) async {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !sending else { return }
        let mode = council.anyRunning ? "queue-if-active" : "auto"
        sending = true
        draft = ""
        var queuedItem: QueuedFollowup?
        if council.anyRunning {
            let item = QueuedFollowup(text: text)
            queuedItem = item
            queuedFollowups.append(item)
        }
        defer { sending = false }
        do {
            self.council = try await app.client.councilMessage(council.id, text: text, mode: mode)
            rebuildTurns()
            await load(includeTimelines: true)
        } catch {
            draft = text
            if let queuedItem {
                queuedFollowups.removeAll { $0.id == queuedItem.id }
            }
            self.error = error.localizedDescription
        }
    }

    private func stopCouncil() async {
        do {
            council = try await app.client.councilStop(councilId)
            queuedFollowups.removeAll()
            rebuildTurns()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func runDiscuss() async {
        guard !discussing else { return }
        discussing = true
        defer { discussing = false }
        do {
            council = try await app.client.councilCrossCheck(councilId)
            rebuildTurns()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func runSynthesize() async {
        guard !synthesizing else { return }
        synthesizing = true
        defer { synthesizing = false }
        do {
            council = try await app.client.councilSynthesize(councilId, force: true)
            rebuildTurns()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func archiveCouncil() async {
        do {
            try await app.client.councilArchive(councilId, archived: true)
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func deleteCouncil() async {
        do {
            try await app.client.councilDelete(councilId)
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct CouncilMemberBubble: View {
    let turn: CouncilStreamTurn
    let member: CouncilMemberState
    let onPing: () -> Void
    let onOpenThread: (String) -> Void
    @State private var expanded = false

    private var isLong: Bool { turn.text.count > 600 }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Circle()
                    .fill(memberDotColor(turn.memberIndex))
                    .frame(width: 7, height: 7)
                Button(action: onPing) {
                    Text(member.name)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                }
                .buttonStyle(.plain)

                Text(member.model ?? member.providerId)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 5))
                    .lineLimit(1)

                if turn.stepCount > 0 {
                    Text("\(turn.stepCount) step\(turn.stepCount == 1 ? "" : "s")")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }

                Spacer()

                if let threadId = member.threadId {
                    Button {
                        onOpenThread(threadId)
                    } label: {
                        Image(systemName: "arrow.up.right.square")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Open \(member.name) thread")
                }
            }

            Group {
                if let attributed = try? AttributedString(markdown: turn.text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) {
                    Text(attributed)
                } else {
                    Text(turn.text)
                }
            }
            .font(.subheadline)
            .foregroundStyle(.primary.opacity(0.95))
            .lineLimit(isLong && !expanded ? 6 : nil)
            .padding(.leading, 13)

            if isLong {
                Button(expanded ? "Show less" : "Show full reply") {
                    withAnimation(.snappy) { expanded.toggle() }
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
                .padding(.leading, 13)
            }
        }
        .padding(.vertical, 4)
    }
}

private struct CouncilSynthesisCard: View {
    let synthesis: CouncilSynthesis?
    let synthesizing: Bool
    let onSynthesize: () -> Void

    private var isRunning: Bool { synthesizing || synthesis?.status == "running" }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label("Group Synthesis", systemImage: "sparkles")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.primary)
                Spacer()
                Button {
                    onSynthesize()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.clockwise")
                        Text(synthesis == nil ? "Synthesize" : "Refresh")
                    }
                    .font(.caption2.weight(.medium))
                }
                .disabled(isRunning)
                .foregroundStyle(.secondary)
            }

            if isRunning {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.mini)
                    Text("Synthesizing consensus, tensions, and recommendation…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } else if let content = synthesis?.content, !content.isEmpty {
                if let attributed = try? AttributedString(markdown: content, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) {
                    Text(attributed)
                        .font(.subheadline)
                        .foregroundStyle(.primary.opacity(0.95))
                } else {
                    Text(content)
                        .font(.subheadline)
                }
            } else {
                Text("Tap Synthesize for a concise breakdown of consensus, tensions, and recommendation.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(.primary.opacity(0.12), lineWidth: 0.75)
        )
        .padding(.vertical, 4)
    }
}

/// Sheet to view, add, or remove members in an active council.
struct CouncilMembersManageSheet: View {
    let council: CouncilDetail
    let providers: [CouncilProviderOption]
    let onRefresh: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.dismiss) private var dismiss

    @State private var newName = ""
    @State private var newProviderId = ""
    @State private var newModel = ""
    @State private var newInstructions = ""
    @State private var adding = false
    @State private var error: String?

    private var activeModels: [String] {
        providers.first(where: { $0.id == newProviderId })?.models ?? []
    }

    var body: some View {
        NavigationStack {
            List {
                if let error {
                    Text(error).font(.caption).foregroundStyle(.red)
                }

                Section("Members (\(council.members.count))") {
                    ForEach(Array(council.members.enumerated()), id: \.element.id) { idx, member in
                        HStack(spacing: 10) {
                            Circle()
                                .fill(memberDotColor(idx))
                                .frame(width: 8, height: 8)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(member.name).font(.subheadline.weight(.medium))
                                Text("\(member.providerId)\(member.model.map { " · \($0)" } ?? "")")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            if council.members.count > 1 {
                                Button(role: .destructive) {
                                    Task { await remove(member) }
                                } label: {
                                    Image(systemName: "trash")
                                        .font(.caption)
                                }
                                .buttonStyle(.plain)
                                .foregroundStyle(.red)
                            }
                        }
                    }
                }

                if council.members.count < 8 {
                    Section("Add member") {
                        TextField("Name (e.g. Security, Qwen)", text: $newName)
                        Picker("Provider", selection: $newProviderId) {
                            ForEach(providers) { p in
                                Text(p.name).tag(p.id)
                            }
                        }
                        if !activeModels.isEmpty {
                            Picker("Model", selection: $newModel) {
                                Text("Provider default").tag("")
                                ForEach(activeModels, id: \.self) { m in
                                    Text(m).tag(m)
                                }
                            }
                        } else {
                            TextField("Model (optional)", text: $newModel)
                        }
                        TextField("Optional perspective…", text: $newInstructions)
                        Button {
                            Task { await add() }
                        } label: {
                            HStack {
                                Spacer()
                                Text(adding ? "Adding…" : "Add to council")
                                    .fontWeight(.medium)
                                Spacer()
                            }
                        }
                        .disabled(newName.trimmingCharacters(in: .whitespaces).isEmpty || newProviderId.isEmpty || adding)
                    }
                }
            }
            .navigationTitle("Group Members")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .onAppear {
                if newProviderId.isEmpty, let first = providers.first {
                    newProviderId = first.id
                    newModel = first.models.first ?? ""
                }
            }
            .onChange(of: newProviderId) { _, next in
                let models = providers.first(where: { $0.id == next })?.models ?? []
                if !models.contains(newModel) {
                    newModel = models.first ?? ""
                }
            }
        }
    }

    private func add() async {
        let name = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !newProviderId.isEmpty, !adding else { return }
        adding = true
        defer { adding = false }
        do {
            _ = try await app.client.councilMemberAdd(
                council.id,
                member: CouncilMemberSpec(
                    name: name,
                    providerId: newProviderId,
                    model: newModel.isEmpty ? nil : newModel,
                    instructions: newInstructions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : newInstructions
                )
            )
            newName = ""
            newInstructions = ""
            onRefresh()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func remove(_ member: CouncilMemberState) async {
        do {
            _ = try await app.client.councilMemberRemove(council.id, memberId: member.id)
            onRefresh()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// Sheet to pick a council preset and customize members on the New screen.
struct CouncilPresetPickerSheet: View {
    let presets: [CouncilPreset]
    let providers: [CouncilProviderOption]
    @Binding var selectedPresetId: String?
    @Binding var members: [CouncilMemberSpec]
    let onSavedPreset: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.dismiss) private var dismiss

    @State private var presetName = ""
    @State private var saving = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                if let error {
                    Text(error).font(.caption).foregroundStyle(.red)
                }
                if !presets.isEmpty {
                    Section("Presets") {
                        ForEach(presets) { preset in
                            Button {
                                selectedPresetId = preset.id
                                members = preset.members
                                presetName = preset.name
                            } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(preset.name).foregroundStyle(.primary)
                                        Text(preset.members.map(\.name).joined(separator: ", "))
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    if preset.id == selectedPresetId {
                                        Image(systemName: "checkmark").foregroundStyle(.tint)
                                    }
                                }
                            }
                        }
                    }
                }

                Section("Members (\(members.count))") {
                    ForEach($members) { $member in
                        VStack(alignment: .leading, spacing: 6) {
                            TextField("Name", text: $member.name)
                                .font(.subheadline.weight(.medium))
                            Picker("Provider", selection: $member.providerId) {
                                ForEach(providers) { p in
                                    Text(p.name).tag(p.id)
                                }
                            }
                            .font(.caption)
                            let models = providers.first(where: { $0.id == member.providerId })?.models ?? []
                            if !models.isEmpty {
                                Picker("Model", selection: Binding(
                                    get: { member.model ?? "" },
                                    set: { member.model = $0.isEmpty ? nil : $0 }
                                )) {
                                    Text("Provider default").tag("")
                                    ForEach(models, id: \.self) { m in
                                        Text(m).tag(m)
                                    }
                                }
                                .font(.caption)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                    .onDelete { offsets in
                        if members.count - offsets.count >= 1 {
                            members.remove(atOffsets: offsets)
                        }
                    }

                    if members.count < 8 {
                        Button {
                            let first = providers.first ?? CouncilProviderOption(id: "antigravity", name: "Antigravity", models: ["claude-opus-5-5"])
                            members.append(CouncilMemberSpec(
                                name: "Expert \(members.count + 1)",
                                providerId: first.id,
                                model: first.models.first
                            ))
                        } label: {
                            Label("Add member", systemImage: "plus")
                        }
                    }
                }

                Section("Save as preset") {
                    TextField("Preset name…", text: $presetName)
                    Button(saving ? "Saving…" : "Save preset") {
                        Task { await savePreset() }
                    }
                    .disabled(presetName.trimmingCharacters(in: .whitespaces).isEmpty || members.isEmpty || saving)
                }
            }
            .navigationTitle("Group Setup")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }

    private func savePreset() async {
        let name = presetName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !saving else { return }
        saving = true
        error = nil
        defer { saving = false }
        do {
            let saved = try await app.client.councilPresetSave(name: name, members: members)
            selectedPresetId = saved.id
            onSavedPreset()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
