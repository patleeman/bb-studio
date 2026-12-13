import SwiftUI
import BBShared

private enum MagiHUD {
    static let bg = Color(red: 0.024, green: 0.027, blue: 0.035)
    static let panel = Color(red: 0.043, green: 0.051, blue: 0.067)
    static let panelAlt = Color(red: 0.059, green: 0.071, blue: 0.090)
    static let amber = Color(red: 0.910, green: 0.635, blue: 0.231)
    static let amberBorder = Color(red: 0.910, green: 0.635, blue: 0.231).opacity(0.28)
    static let amberFaint = Color(red: 0.910, green: 0.635, blue: 0.231).opacity(0.11)
    static let crimson = Color(red: 0.898, green: 0.224, blue: 0.208)
    static let green = Color(red: 0.322, green: 0.769, blue: 0.486)
    static let text = Color(red: 0.925, green: 0.906, blue: 0.863)
    static let muted = Color(red: 0.561, green: 0.537, blue: 0.486)
    static let dim = Color(red: 0.357, green: 0.341, blue: 0.306)

    static func color(for vote: MagiVote) -> Color {
        switch vote {
        case .approve: green
        case .reject, .error: crimson
        case .conditional, .pending: amber
        }
    }

    static func color(for decision: MagiDecision) -> Color {
        switch decision {
        case .approvedUnanimous, .approvedMajority: green
        case .rejectedUnanimous, .rejectedMajority, .deadlock: crimson
        case .conditional, .deliberating: amber
        }
    }
}

/// Native iOS Evangelion / NERV MAGI Decision System console.
struct MagiView: View {
    @EnvironmentObject private var app: AppModel
    @ObservedObject private var router = Router.shared
    @State private var state: MagiState?
    @State private var selectedSessionId: String?
    @State private var loading = true
    @State private var error: String?
    @State private var showingNewMotion = false
    @State private var showingConfig = false
    @State private var followupTarget = "all"
    @State private var followupText = ""
    @State private var sendingFollowup = false

    private var activeSession: MagiCouncilSession? {
        guard let sessions = state?.sessions else { return nil }
        if let selectedSessionId, let found = sessions.first(where: { $0.id == selectedSessionId }) {
            return found
        }
        return sessions.first
    }

    var body: some View {
        ZStack {
            MagiHUD.bg.ignoresSafeArea()
            VStack(spacing: 0) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        headerBanner
                        if let error {
                            Text("ERROR: \(error)")
                                .font(.caption.monospaced())
                                .foregroundStyle(MagiHUD.crimson)
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(MagiHUD.crimson.opacity(0.12))
                                .overlay(Rectangle().stroke(MagiHUD.crimson.opacity(0.45), lineWidth: 1))
                        }
                        if loading && state == nil {
                            HStack(spacing: 10) {
                                ProgressView().tint(MagiHUD.amber)
                                Text("CONNECTING TO MAGI-OS…")
                                    .font(.caption.monospaced())
                                    .foregroundStyle(MagiHUD.amber)
                            }
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 40)
                        } else if let session = activeSession {
                            MagiTriadView(session: session)
                            activeMotionPanel(session)
                            voteMatrixStrip(session)
                            ForEach(session.units.all) { unit in
                                MagiUnitCard(unit: unit) { threadId in
                                    router.path.append(.thread(id: threadId))
                                }
                            }
                        } else {
                            standbyPanel
                        }
                    }
                    .padding(12)
                }
                .refreshable { await loadState() }

                if let session = activeSession {
                    interrogationBar(session)
                }
            }
        }
        .preferredColorScheme(.dark)
        .navigationTitle("MAGI")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if let sessions = state?.sessions, !sessions.isEmpty {
                    Menu {
                        ForEach(sessions) { s in
                            Button {
                                selectedSessionId = s.id
                            } label: {
                                Text("\(s.decision.shortLabel) · \(s.motion)")
                            }
                        }
                    } label: {
                        Image(systemName: "clock.arrow.circlepath")
                            .foregroundStyle(MagiHUD.amber)
                    }
                    .accessibilityLabel("MAGI Session Archive")
                }
                Button { showingConfig = true } label: {
                    Image(systemName: "slider.horizontal.3")
                        .foregroundStyle(MagiHUD.amber)
                }
                .accessibilityLabel("MAGI Unit Config")
                Button { showingNewMotion = true } label: {
                    Image(systemName: "plus")
                        .foregroundStyle(MagiHUD.amber)
                }
                .accessibilityLabel("Convene MAGI Motion")
            }
        }
        .task {
            await loadState()
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(activeSession?.decision == .deliberating ? 2.5 : 8))
                guard !Task.isCancelled else { break }
                await loadState(silent: true)
            }
        }
        .sheet(isPresented: $showingNewMotion) {
            MagiNewMotionSheet { motion, context, autoCross in
                try await convene(motion: motion, context: context, autoCrossExamine: autoCross)
            }
        }
        .sheet(isPresented: $showingConfig) {
            if let state {
                MagiUnitConfigSheet(config: state.config, providers: state.providers) { updated in
                    _ = try await app.client.magiUpdateConfig(units: updated)
                    await loadState()
                }
            }
        }
    }

    private var headerBanner: some View {
        let decision = activeSession?.decision
        let stampColor = decision.map(MagiHUD.color(for:)) ?? MagiHUD.amber
        return HStack(alignment: .center, spacing: 10) {
            Rectangle()
                .fill(MagiHUD.crimson)
                .frame(width: 4)
            VStack(alignment: .leading, spacing: 2) {
                Text("MAGI DECISION SYSTEM")
                    .font(.system(.headline, design: .serif).weight(.bold))
                    .tracking(1.2)
                    .foregroundStyle(MagiHUD.text)
                Text("VER.2.0.1 · MAGI-OS · SYS:ONLINE")
                    .font(.caption2.monospaced())
                    .tracking(1.0)
                    .foregroundStyle(MagiHUD.muted)
            }
            Spacer(minLength: 4)
            VStack(spacing: 1) {
                Text(decision?.jpLabel ?? "待機中")
                    .font(.caption.monospaced().weight(.bold))
                    .foregroundStyle(stampColor)
                Text(decision?.shortLabel ?? "STANDBY")
                    .font(.system(size: 9, weight: .semibold, design: .monospaced))
                    .tracking(0.8)
                    .foregroundStyle(stampColor.opacity(0.9))
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(stampColor.opacity(0.12))
            .overlay(Rectangle().stroke(stampColor.opacity(0.45), lineWidth: 1))
        }
        .padding(10)
        .background(MagiHUD.panel)
        .overlay(Rectangle().stroke(MagiHUD.amberBorder, lineWidth: 1))
    }

    private func activeMotionPanel(_ session: MagiCouncilSession) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("› ACTIVE MOTION · R\(session.currentRound)")
                    .font(.caption2.monospaced().weight(.semibold))
                    .tracking(1.0)
                    .foregroundStyle(MagiHUD.amber)
                Spacer()
                if session.decision != .deliberating {
                    Button {
                        Task { await triggerCrossExamine(session.id) }
                    } label: {
                        Text("CROSS-EXAMINE")
                            .font(.system(size: 10, weight: .bold, design: .monospaced))
                            .tracking(0.8)
                            .foregroundStyle(MagiHUD.amber)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .overlay(Rectangle().stroke(MagiHUD.amber, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                }
            }
            Text(session.motion)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(MagiHUD.text)
                .fixedSize(horizontal: false, vertical: true)
            if !session.context.isEmpty {
                Text(session.context)
                    .font(.caption)
                    .foregroundStyle(MagiHUD.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(MagiHUD.panel)
        .overlay(Rectangle().stroke(MagiHUD.amberBorder, lineWidth: 1))
    }

    private func voteMatrixStrip(_ session: MagiCouncilSession) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("› VOTE MATRIX")
                .font(.caption2.monospaced().weight(.semibold))
                .tracking(1.0)
                .foregroundStyle(MagiHUD.amber)
            ForEach(session.units.all) { unit in
                let valid = unit.rounds.filter { $0.error == nil && $0.completedAt != nil }
                let first = valid.first
                let last = valid.last
                let flipped = first != nil && last != nil && first?.vote != last?.vote
                HStack(spacing: 6) {
                    Text(unit.code)
                        .font(.caption2.monospaced().weight(.bold))
                        .foregroundStyle(MagiHUD.text)
                        .frame(width: 86, alignment: .leading)
                    if let first, let last, valid.count > 1 {
                        Text("\(first.vote.rawValue)\(first.confidence.map { " \($0)%" } ?? "")")
                            .font(.caption2.monospaced())
                            .foregroundStyle(MagiHUD.color(for: first.vote))
                        Text("→")
                            .font(.caption2.monospaced())
                            .foregroundStyle(MagiHUD.muted)
                        Text("\(last.vote.rawValue)\(last.confidence.map { " \($0)%" } ?? "")")
                            .font(.caption2.monospaced().weight(.bold))
                            .foregroundStyle(MagiHUD.color(for: last.vote))
                        if flipped {
                            Text("FLIPPED")
                                .font(.system(size: 8.5, weight: .bold, design: .monospaced))
                                .foregroundStyle(MagiHUD.amber)
                                .padding(.horizontal, 4)
                                .overlay(Rectangle().stroke(MagiHUD.amber, lineWidth: 1))
                        }
                    } else {
                        Text(unit.status == "deliberating" ? "SYNCING…" : "\(unit.vote.rawValue)\(unit.confidence.map { " \($0)%" } ?? "")")
                            .font(.caption2.monospaced().weight(.bold))
                            .foregroundStyle(MagiHUD.color(for: unit.vote))
                    }
                    Spacer()
                }
            }
        }
        .padding(10)
        .background(MagiHUD.panelAlt)
        .overlay(Rectangle().stroke(MagiHUD.amberBorder.opacity(0.65), lineWidth: 1))
    }

    private var standbyPanel: some View {
        VStack(spacing: 12) {
            Text("MAGI SYSTEM STANDBY")
                .font(.system(.title3, design: .serif).weight(.bold))
                .tracking(1.4)
                .foregroundStyle(MagiHUD.amber)
            Text("Convene MELCHIOR-1, BALTHASAR-2, and CASPER-3 across your configured providers for blind assessment and adversarial cross-examination.")
                .font(.caption.monospaced())
                .foregroundStyle(MagiHUD.muted)
                .multilineTextAlignment(.center)
            Button { showingNewMotion = true } label: {
                Text("CONVENE MAGI")
                    .font(.caption.monospaced().weight(.bold))
                    .tracking(1.2)
                    .foregroundStyle(MagiHUD.bg)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background(MagiHUD.amber)
            }
            .buttonStyle(.plain)
        }
        .padding(24)
        .frame(maxWidth: .infinity)
        .background(MagiHUD.panel)
        .overlay(Rectangle().stroke(MagiHUD.amberBorder, lineWidth: 1))
    }

    private func interrogationBar(_ session: MagiCouncilSession) -> some View {
        HStack(spacing: 8) {
            Menu {
                Button("@ALL UNITS") { followupTarget = "all" }
                Button("@MELCHIOR-1") { followupTarget = "melchior" }
                Button("@BALTHASAR-2") { followupTarget = "balthasar" }
                Button("@CASPER-3") { followupTarget = "casper" }
            } label: {
                Text(followupTarget == "all" ? "@ALL" : "@\(followupTarget.prefix(3).uppercased())")
                    .font(.caption2.monospaced().weight(.bold))
                    .foregroundStyle(MagiHUD.amber)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 8)
                    .background(MagiHUD.bg)
                    .overlay(Rectangle().stroke(MagiHUD.amberBorder, lineWidth: 1))
            }
            TextField("Challenge an assumption…", text: $followupText)
                .font(.subheadline)
                .foregroundStyle(MagiHUD.text)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(MagiHUD.bg)
                .overlay(Rectangle().stroke(MagiHUD.amberBorder, lineWidth: 1))
                .submitLabel(.send)
                .onSubmit { Task { await sendInterrogation(session.id) } }
            Button {
                Task { await sendInterrogation(session.id) }
            } label: {
                Text(sendingFollowup ? "…" : "SEND")
                    .font(.caption2.monospaced().weight(.bold))
                    .tracking(0.8)
                    .foregroundStyle(followupText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? MagiHUD.muted : MagiHUD.bg)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(followupText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? MagiHUD.amberFaint : MagiHUD.amber)
            }
            .buttonStyle(.plain)
            .disabled(sendingFollowup || followupText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .padding(10)
        .background(MagiHUD.panel)
        .overlay(alignment: .top) { Rectangle().fill(MagiHUD.amberBorder).frame(height: 1) }
    }

    private func loadState(silent: Bool = false) async {
        if !silent { loading = true }
        defer { loading = false }
        do {
            let next = try await app.client.magiState()
            state = next
            if selectedSessionId == nil || !next.sessions.contains(where: { $0.id == selectedSessionId }) {
                selectedSessionId = next.sessions.first?.id
            }
            error = nil
        } catch {
            if !silent {
                self.error = BBClient.describe(error, plugin: "MAGI", server: app.client.baseURL)
            }
        }
    }

    private func convene(motion: String, context: String?, autoCrossExamine: Bool) async throws {
        let session = try await app.client.magiConvene(motion: motion, context: context, autoCrossExamine: autoCrossExamine)
        selectedSessionId = session.id
        await loadState(silent: true)
    }

    private func triggerCrossExamine(_ sessionId: String) async {
        do {
            _ = try await app.client.magiCrossExamine(sessionId: sessionId)
            await loadState(silent: true)
        } catch {
            self.error = BBClient.describe(error, plugin: "MAGI", server: app.client.baseURL)
        }
    }

    private func sendInterrogation(_ sessionId: String) async {
        let msg = followupText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !msg.isEmpty, !sendingFollowup else { return }
        sendingFollowup = true
        followupText = ""
        defer { sendingFollowup = false }
        do {
            _ = try await app.client.magiInterrogate(sessionId: sessionId, target: followupTarget, message: msg)
            await loadState(silent: true)
        } catch {
            self.error = BBClient.describe(error, plugin: "MAGI", server: app.client.baseURL)
        }
    }
}

private struct MagiTriadView: View {
    let session: MagiCouncilSession

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("› MAGI CORE TOPOLOGY")
                    .font(.caption2.monospaced().weight(.semibold))
                    .tracking(1.0)
                    .foregroundStyle(MagiHUD.amber)
                Spacer()
                Text("DIRECT LINK")
                    .font(.caption2.monospaced())
                    .foregroundStyle(MagiHUD.muted)
            }
            HStack(spacing: 8) {
                triadNode(session.units.melchior)
                triadNode(session.units.balthasar)
                triadNode(session.units.casper)
            }
        }
        .padding(10)
        .background(MagiHUD.panel)
        .overlay(Rectangle().stroke(MagiHUD.amberBorder, lineWidth: 1))
    }

    private func triadNode(_ unit: MagiUnitSessionState) -> some View {
        let color = MagiHUD.color(for: unit.vote)
        return VStack(spacing: 3) {
            Text(unit.code)
                .font(.system(size: 10, weight: .bold, design: .monospaced))
                .foregroundStyle(MagiHUD.text)
                .lineLimit(1)
            Text(unit.status == "deliberating" ? "SYNC…" : unit.vote.rawValue)
                .font(.system(size: 10, weight: .bold, design: .monospaced))
                .foregroundStyle(color)
            Text(unit.vote.jpLabel)
                .font(.system(size: 9, design: .monospaced))
                .foregroundStyle(MagiHUD.muted)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
        .background(color.opacity(0.11))
        .overlay(Rectangle().stroke(color.opacity(0.65), lineWidth: 1.2))
    }
}

private struct MagiUnitCard: View {
    let unit: MagiUnitSessionState
    let onOpenThread: (String) -> Void
    @State private var selectedIndex: Int?

    private var effectiveIndex: Int {
        if let selectedIndex, unit.rounds.indices.contains(selectedIndex) { return selectedIndex }
        return max(0, unit.rounds.count - 1)
    }

    private var entry: MagiRoundEntry? {
        unit.rounds.indices.contains(effectiveIndex) ? unit.rounds[effectiveIndex] : nil
    }

    var body: some View {
        let color = MagiHUD.color(for: unit.vote)
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(unit.code)
                        .font(.system(.subheadline, design: .serif).weight(.bold))
                        .tracking(0.8)
                        .foregroundStyle(MagiHUD.text)
                    Text(unit.aspect)
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundStyle(MagiHUD.muted)
                    Text("PROVIDER: \(unit.providerId.uppercased())\(unit.model.map { " / \($0)" } ?? "")")
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundStyle(MagiHUD.amber)
                }
                Spacer(minLength: 4)
                VStack(alignment: .trailing, spacing: 1) {
                    Text(unit.status == "deliberating" ? "SYNCING…" : unit.vote.rawValue)
                        .font(.caption2.monospaced().weight(.bold))
                        .foregroundStyle(color)
                    Text(unit.vote.jpLabel)
                        .font(.system(size: 9, design: .monospaced))
                        .foregroundStyle(MagiHUD.muted)
                }
                .padding(.horizontal, 7)
                .padding(.vertical, 4)
                .background(color.opacity(0.12))
                .overlay(Rectangle().stroke(color.opacity(0.65), lineWidth: 1))
            }
            .padding(10)
            .background(MagiHUD.panelAlt)

            // Confidence LED meter
            HStack {
                Text("CONFIDENCE")
                    .font(.system(size: 9.5, design: .monospaced))
                    .foregroundStyle(MagiHUD.muted)
                Spacer()
                MagiSegmentedMeter(value: entry?.confidence ?? unit.confidence, color: color)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .overlay(alignment: .top) { Rectangle().fill(MagiHUD.amberBorder.opacity(0.5)).frame(height: 1) }

            // Round tabs
            if unit.rounds.count > 1 {
                HStack(spacing: 0) {
                    ForEach(Array(unit.rounds.enumerated()), id: \.offset) { idx, r in
                        let active = idx == effectiveIndex
                        Button { selectedIndex = idx } label: {
                            Text("R\(r.round) \(r.kind.uppercased())")
                                .font(.system(size: 9.5, weight: active ? .bold : .regular, design: .monospaced))
                                .foregroundStyle(active ? MagiHUD.amber : MagiHUD.muted)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 6)
                                .background(active ? MagiHUD.amberFaint : MagiHUD.bg)
                                .overlay(alignment: .bottom) {
                                    Rectangle().fill(active ? MagiHUD.amber : Color.clear).frame(height: 2)
                                }
                        }
                        .buttonStyle(.plain)
                    }
                }
                .overlay(alignment: .top) { Rectangle().fill(MagiHUD.amberBorder.opacity(0.5)).frame(height: 1) }
            }

            // Position & Risk
            VStack(alignment: .leading, spacing: 8) {
                if unit.status == "deliberating" && (entry == nil || entry?.completedAt == nil) {
                    Text("› NEURAL SYNTHESIS IN PROGRESS…")
                        .font(.caption.monospaced())
                        .foregroundStyle(MagiHUD.amber)
                } else if let err = entry?.error, !err.isEmpty {
                    Text("ERROR: \(err)")
                        .font(.caption.monospaced())
                        .foregroundStyle(MagiHUD.crimson)
                } else if let entry {
                    Text(entry.kind == "rebuttal" ? "› CROSS-EXAMINATION REBUTTAL" : "› CORE POSITION")
                        .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(MagiHUD.muted)
                    Text(entry.cleanPosition)
                        .font(.subheadline)
                        .foregroundStyle(MagiHUD.text)
                        .fixedSize(horizontal: false, vertical: true)
                    if !entry.riskOrCondition.isEmpty {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("▲ KEY RISK / CONDITION")
                                .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                                .foregroundStyle(MagiHUD.amber)
                            Text(entry.riskOrCondition)
                                .font(.caption)
                                .foregroundStyle(MagiHUD.text)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(MagiHUD.amberFaint)
                        .overlay(Rectangle().stroke(MagiHUD.amberBorder, lineWidth: 1))
                    }
                }
            }
            .padding(10)
            .overlay(alignment: .top) { Rectangle().fill(MagiHUD.amberBorder.opacity(0.5)).frame(height: 1) }

            if let threadId = unit.threadId {
                HStack {
                    Text("ID: \(threadId.prefix(12))")
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundStyle(MagiHUD.dim)
                    Spacer()
                    Button { onOpenThread(threadId) } label: {
                        Text("INSPECT THREAD →")
                            .font(.system(size: 10, weight: .semibold, design: .monospaced))
                            .foregroundStyle(MagiHUD.amber)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .overlay(alignment: .top) { Rectangle().fill(MagiHUD.amberBorder.opacity(0.5)).frame(height: 1) }
            }
        }
        .background(MagiHUD.panel)
        .overlay(alignment: .leading) { Rectangle().fill(color).frame(width: 4) }
        .overlay(Rectangle().stroke(MagiHUD.amberBorder, lineWidth: 1))
    }
}

private struct MagiSegmentedMeter: View {
    let value: Int?
    let color: Color

    var body: some View {
        let segments = 14
        let filled = value.map { Int((Double($0) / 100.0 * Double(segments)).rounded()) } ?? 0
        HStack(spacing: 6) {
            HStack(spacing: 2) {
                ForEach(0..<segments, id: \.self) { i in
                    Rectangle()
                        .fill(i < filled ? color : MagiHUD.amberFaint)
                        .frame(width: 5, height: 10)
                        .overlay(Rectangle().stroke(i < filled ? color : MagiHUD.amberBorder.opacity(0.6), lineWidth: 0.75))
                }
            }
            Text(value.map { "\($0)%" } ?? "--%")
                .font(.caption2.monospaced().monospacedDigit())
                .foregroundStyle(value == nil ? MagiHUD.dim : color)
        }
    }
}

private struct MagiNewMotionSheet: View {
    let onSubmit: (String, String?, Bool) async throws -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var motion = ""
    @State private var context = ""
    @State private var autoCross = true
    @State private var submitting = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("Motion") {
                    TextField("Proposal for MELCHIOR, BALTHASAR & CASPER…", text: $motion, axis: .vertical)
                        .lineLimit(3...6)
                }
                Section("Context (Optional)") {
                    TextField("Constraints or background facts…", text: $context, axis: .vertical)
                        .lineLimit(2...5)
                }
                Section {
                    Toggle("Auto Round 2 Cross-Examination", isOn: $autoCross)
                }
                if let error {
                    Section {
                        Text(error).font(.footnote).foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("Convene MAGI")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(submitting ? "Convening…" : "Convene") {
                        Task {
                            submitting = true
                            error = nil
                            do {
                                try await onSubmit(motion.trimmingCharacters(in: .whitespacesAndNewlines), context.trimmingCharacters(in: .whitespacesAndNewlines), autoCross)
                                dismiss()
                            } catch {
                                self.error = error.localizedDescription
                            }
                            submitting = false
                        }
                    }
                    .disabled(submitting || motion.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}

private struct MagiUnitConfigSheet: View {
    let providers: [MagiProviderOption]
    let onSave: ([MagiUnitConfig]) async throws -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var draft: [MagiUnitConfig]
    @State private var saving = false
    @State private var error: String?

    init(config: [MagiUnitConfig], providers: [MagiProviderOption], onSave: @escaping ([MagiUnitConfig]) async throws -> Void) {
        self.providers = providers
        self.onSave = onSave
        _draft = State(initialValue: config)
    }

    var body: some View {
        NavigationStack {
            Form {
                ForEach($draft) { $unit in
                    Section(unit.code) {
                        Picker("Provider", selection: $unit.providerId) {
                            ForEach(providers) { p in
                                Text(p.name).tag(p.id)
                            }
                        }
                        TextField("Model override (optional)", text: Binding(
                            get: { unit.model ?? "" },
                            set: { unit.model = $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
                        ))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    }
                }
                if let error {
                    Section { Text(error).font(.footnote).foregroundStyle(.red) }
                }
            }
            .navigationTitle("MAGI Units")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "Saving…" : "Save") {
                        Task {
                            saving = true
                            error = nil
                            do {
                                try await onSave(draft)
                                dismiss()
                            } catch {
                                self.error = error.localizedDescription
                            }
                            saving = false
                        }
                    }
                    .disabled(saving)
                }
            }
        }
    }
}
