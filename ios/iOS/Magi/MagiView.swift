import SwiftUI
import BBShared

private enum EvaPalette {
    static let bg = Color(red: 0.020, green: 0.024, blue: 0.031)
    static let panel = Color(red: 0.039, green: 0.047, blue: 0.063)
    static let orange = Color(red: 0.941, green: 0.541, blue: 0.141)
    static let orangeDim = Color(red: 0.941, green: 0.541, blue: 0.141).opacity(0.32)
    static let tealRule = Color(red: 0.184, green: 0.722, blue: 0.525)
    static let cyan = Color(red: 0.345, green: 0.769, blue: 0.910)
    static let green = Color(red: 0.290, green: 0.890, blue: 0.549)
    static let red = Color(red: 0.851, green: 0.149, blue: 0.149)
    static let amber = Color(red: 0.910, green: 0.580, blue: 0.157)
    static let idleFill = Color(red: 0.063, green: 0.078, blue: 0.110)
    static let ink = Color(red: 0.035, green: 0.043, blue: 0.059)
    static let text = Color(red: 0.925, green: 0.906, blue: 0.863)
    static let muted = Color(red: 0.541, green: 0.522, blue: 0.471)
    static let dim = Color(red: 0.341, green: 0.329, blue: 0.298)

    static func blockFill(for unit: MagiUnitSessionState?, unanimousApprove: Bool) -> Color {
        guard let unit, unit.status != "idle" else { return idleFill }
        if unit.status == "deliberating" || unit.vote == .pending { return cyan }
        switch unit.vote {
        case .approve: return unanimousApprove ? green : cyan
        case .reject, .error: return red
        case .conditional: return amber
        case .pending: return cyan
        }
    }

    static func badgeColor(for vote: MagiVote) -> Color {
        switch vote {
        case .approve: cyan
        case .reject, .error: red
        case .conditional, .pending: amber
        }
    }

    static func stamp(for decision: MagiDecision?) -> (jp: String, sub: String, color: Color, blinking: Bool) {
        guard let decision else { return ("待機中", "STANDBY", orange, false) }
        switch decision {
        case .approvedUnanimous: return ("承認", "ALL GREEN · 3/3", green, false)
        case .approvedMajority: return ("承認", "APPROVED · 2/3", cyan, false)
        case .rejectedUnanimous: return ("否定", "REJECTED · 3/3", red, false)
        case .rejectedMajority: return ("否定", "REJECTED · 2/3", red, false)
        case .deadlock: return ("非常事態", "DEADLOCK", red, true)
        case .conditional: return ("条件付", "CONDITIONAL", amber, false)
        case .deliberating: return ("審議中", "DELIBERATING", orange, true)
        }
    }
}

/// Native iOS Evangelion MAGI-01 Council screen:
/// - New Motion landing state (default)
/// - History list of past deliberations
/// - Active Deliberation with animated anime MAGI vis on top and clean 3-unit responses below
struct MagiView: View {
    private enum Mode { case new, session, history }

    @EnvironmentObject private var app: AppModel
    @ObservedObject private var router = Router.shared
    @State private var state: MagiState?
    @State private var mode: Mode = .new
    @State private var selectedSessionId: String?
    @State private var loading = true
    @State private var error: String?
    @State private var motion = ""
    @State private var context = ""
    @State private var showContext = false
    @State private var autoCross = true
    @State private var submitting = false
    @State private var showingConfig = false
    @State private var followupTarget = "all"
    @State private var followupText = ""
    @State private var sendingFollowup = false

    private var activeSession: MagiCouncilSession? {
        guard let selectedSessionId, let sessions = state?.sessions else { return nil }
        return sessions.first(where: { $0.id == selectedSessionId })
    }

    var body: some View {
        ZStack {
            MagiTacticalBackdrop(decision: mode == .session ? activeSession?.decision : nil)
                .ignoresSafeArea()
            VStack(spacing: 0) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if let error {
                            Text(error)
                                .font(.caption.monospaced())
                                .foregroundStyle(EvaPalette.red)
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(EvaPalette.red.opacity(0.12))
                                .overlay(Rectangle().stroke(EvaPalette.red.opacity(0.45), lineWidth: 1))
                        }

                        switch mode {
                        case .new:
                            newMotionContent
                        case .history:
                            historyContent
                        case .session:
                            if let session = activeSession {
                                sessionContent(session)
                            } else {
                                newMotionContent
                            }
                        }
                    }
                    .padding(12)
                }
                .refreshable { await loadState() }

                if mode == .session, let session = activeSession {
                    interrogationBar(session)
                }
            }
        }
        .preferredColorScheme(.dark)
        .navigationTitle("MAGI")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    mode = .new
                } label: {
                    Image(systemName: "plus")
                        .foregroundStyle(mode == .new ? EvaPalette.orange : EvaPalette.muted)
                }
                .accessibilityLabel("New MAGI Motion")

                Button {
                    mode = mode == .history ? (activeSession != nil ? .session : .new) : .history
                } label: {
                    Image(systemName: "clock.arrow.circlepath")
                        .foregroundStyle(mode == .history ? EvaPalette.orange : EvaPalette.muted)
                }
                .accessibilityLabel("MAGI History")

                Button { showingConfig = true } label: {
                    Image(systemName: "slider.horizontal.3")
                        .foregroundStyle(EvaPalette.muted)
                }
                .accessibilityLabel("MAGI Unit Config")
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
        .sheet(isPresented: $showingConfig) {
            if let state {
                MagiUnitConfigSheet(config: state.config, providers: state.providers) { updated in
                    _ = try await app.client.magiUpdateConfig(units: updated)
                    await loadState()
                }
            }
        }
    }

    // MARK: - View 1: New Motion (New Conversation State)

    private var newMotionContent: some View {
        VStack(alignment: .leading, spacing: 14) {
            AnimeMagiBoard(session: nil)

            VStack(alignment: .leading, spacing: 10) {
                TextField("Ask the MAGI council…", text: $motion, axis: .vertical)
                    .lineLimit(2...6)
                    .font(.body)
                    .foregroundStyle(EvaPalette.text)
                    .padding(.horizontal, 4)
                    .padding(.vertical, 4)

                if showContext {
                    TextField("Optional constraints or facts…", text: $context, axis: .vertical)
                        .lineLimit(2...4)
                        .font(.caption)
                        .foregroundStyle(EvaPalette.text)
                        .padding(8)
                        .background(Color.white.opacity(0.04), in: RoundedRectangle(cornerRadius: 10))
                }

                Divider().overlay(Color.white.opacity(0.08))

                HStack(spacing: 8) {
                    Button { showContext.toggle() } label: {
                        Text(showContext ? "− Context" : "+ Context")
                            .font(.caption)
                            .foregroundStyle(showContext ? EvaPalette.orange : EvaPalette.muted)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(showContext ? EvaPalette.orange.opacity(0.14) : Color.white.opacity(0.06), in: Capsule())
                    }
                    .buttonStyle(.plain)

                    Button { autoCross.toggle() } label: {
                        Text("R2 rebuttal \(autoCross ? "On" : "Off")")
                            .font(.caption)
                            .foregroundStyle(autoCross ? EvaPalette.orange : EvaPalette.muted)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(autoCross ? EvaPalette.orange.opacity(0.14) : Color.white.opacity(0.06), in: Capsule())
                    }
                    .buttonStyle(.plain)

                    Spacer()

                    Button {
                        Task { await convene() }
                    } label: {
                        Image(systemName: submitting ? "ellipsis" : "arrow.up")
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(canSubmit ? EvaPalette.ink : EvaPalette.dim)
                            .frame(width: 32, height: 32)
                            .background(canSubmit ? EvaPalette.orange : Color.white.opacity(0.08), in: Circle())
                            .shadow(color: canSubmit ? EvaPalette.orange.opacity(0.45) : .clear, radius: 8)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSubmit)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(Color(red: 0.055, green: 0.067, blue: 0.094).opacity(0.92), in: RoundedRectangle(cornerRadius: 18))
            .overlay(RoundedRectangle(cornerRadius: 18).stroke(Color.white.opacity(0.12), lineWidth: 1))
            .shadow(color: .black.opacity(0.45), radius: 14, y: 6)

            if let sessions = state?.sessions, !sessions.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text("RECENT")
                        .font(.caption2.monospaced())
                        .tracking(1.2)
                        .foregroundStyle(EvaPalette.muted)
                    ForEach(sessions.prefix(5)) { s in
                        historyRow(s)
                    }
                }
            }
        }
    }

    private var canSubmit: Bool {
        !submitting && !motion.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    // MARK: - View 2: History

    private var historyContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("MAGI ARCHIVE (\(state?.sessions.count ?? 0))")
                .font(.caption.monospaced().weight(.bold))
                .tracking(1.2)
                .foregroundStyle(EvaPalette.orange)

            if let sessions = state?.sessions, !sessions.isEmpty {
                ForEach(sessions) { s in
                    HStack(spacing: 8) {
                        historyRow(s)
                        Button {
                            Task { await deleteSession(s.id) }
                        } label: {
                            Image(systemName: "trash")
                                .font(.caption)
                                .foregroundStyle(EvaPalette.red)
                                .padding(10)
                                .background(EvaPalette.panel)
                                .overlay(Rectangle().stroke(EvaPalette.red.opacity(0.35), lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                    }
                }
            } else {
                Text("NO PAST DELIBERATIONS")
                    .font(.caption.monospaced())
                    .foregroundStyle(EvaPalette.dim)
                    .padding(.vertical, 24)
            }
        }
    }

    private func historyRow(_ s: MagiCouncilSession) -> some View {
        let st = EvaPalette.stamp(for: s.decision)
        return Button {
            selectedSessionId = s.id
            mode = .session
        } label: {
            HStack(spacing: 10) {
                Text(s.motion)
                    .font(.subheadline)
                    .foregroundStyle(EvaPalette.text)
                    .lineLimit(1)
                Spacer(minLength: 6)
                Text(st.jp)
                    .font(.caption2.monospaced().weight(.bold))
                    .foregroundStyle(st.color)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(EvaPalette.panel)
            .overlay(alignment: .leading) { Rectangle().fill(st.color).frame(width: 3) }
            .overlay(Rectangle().stroke(EvaPalette.orangeDim.opacity(0.6), lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    // MARK: - View 3: Active Deliberation

    private func sessionContent(_ session: MagiCouncilSession) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            AnimeMagiBoard(session: session)

            HStack(alignment: .top, spacing: 10) {
                Text(session.motion)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(EvaPalette.text)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                if session.decision != .deliberating {
                    Button {
                        Task { await triggerCrossExamine(session.id) }
                    } label: {
                        Text("REBUTTAL")
                            .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                            .foregroundStyle(EvaPalette.orange)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .overlay(Rectangle().stroke(EvaPalette.orange, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 4)

            CleanMagiUnitCard(unit: session.units.balthasar) { router.path.append(.thread(id: $0)) }
            CleanMagiUnitCard(unit: session.units.casper) { router.path.append(.thread(id: $0)) }
            CleanMagiUnitCard(unit: session.units.melchior) { router.path.append(.thread(id: $0)) }
        }
    }

    private func interrogationBar(_ session: MagiCouncilSession) -> some View {
        let empty = followupText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return HStack(spacing: 8) {
            Menu {
                Button("@ALL") { followupTarget = "all" }
                Button("@BALTHASAR·2") { followupTarget = "balthasar" }
                Button("@CASPER·3") { followupTarget = "casper" }
                Button("@MELCHIOR·1") { followupTarget = "melchior" }
            } label: {
                Text(followupTarget == "all" ? "@ALL" : "@\(followupTarget.prefix(3).uppercased())")
                    .font(.caption2.monospaced().weight(.bold))
                    .foregroundStyle(EvaPalette.orange)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 6)
                    .background(Color.white.opacity(0.06), in: Capsule())
            }
            TextField("Follow up or challenge…", text: $followupText)
                .font(.subheadline)
                .foregroundStyle(EvaPalette.text)
                .submitLabel(.send)
                .onSubmit { Task { await sendInterrogation(session.id) } }
            Button {
                Task { await sendInterrogation(session.id) }
            } label: {
                Image(systemName: sendingFollowup ? "ellipsis" : "arrow.up")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(empty ? EvaPalette.dim : EvaPalette.ink)
                    .frame(width: 30, height: 30)
                    .background(empty ? Color.white.opacity(0.08) : EvaPalette.orange, in: Circle())
                    .shadow(color: empty ? .clear : EvaPalette.orange.opacity(0.45), radius: 6)
            }
            .buttonStyle(.plain)
            .disabled(sendingFollowup || empty)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color(red: 0.055, green: 0.067, blue: 0.094).opacity(0.94), in: Capsule())
        .overlay(Capsule().stroke(Color.white.opacity(0.12), lineWidth: 1))
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }

    // MARK: - Actions

    private func loadState(silent: Bool = false) async {
        if !silent { loading = true }
        defer { loading = false }
        do {
            state = try await app.client.magiState()
            error = nil
        } catch {
            if !silent {
                self.error = BBClient.describe(error, plugin: "MAGI", server: app.client.baseURL)
            }
        }
    }

    private func convene() async {
        let trimmed = motion.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !submitting else { return }
        submitting = true
        error = nil
        defer { submitting = false }
        do {
            let ctx = context.trimmingCharacters(in: .whitespacesAndNewlines)
            let session = try await app.client.magiConvene(motion: trimmed, context: ctx.isEmpty ? nil : ctx, autoCrossExamine: autoCross)
            motion = ""
            context = ""
            showContext = false
            selectedSessionId = session.id
            mode = .session
            await loadState(silent: true)
        } catch {
            self.error = BBClient.describe(error, plugin: "MAGI", server: app.client.baseURL)
        }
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

    private func deleteSession(_ sessionId: String) async {
        do {
            try await app.client.magiDeleteSession(sessionId: sessionId)
            if selectedSessionId == sessionId { selectedSessionId = nil }
            await loadState(silent: true)
        } catch {
            self.error = BBClient.describe(error, plugin: "MAGI", server: app.client.baseURL)
        }
    }
}

/// Ambient NERV tactical grid + radial phosphor spill backdrop.
private struct MagiTacticalBackdrop: View {
    let decision: MagiDecision?

    private var ambient: Color {
        switch decision {
        case .approvedUnanimous: EvaPalette.green
        case .approvedMajority: EvaPalette.cyan
        case .rejectedUnanimous, .rejectedMajority, .deadlock: EvaPalette.red
        default: EvaPalette.orange
        }
    }

    var body: some View {
        ZStack {
            EvaPalette.bg
            RadialGradient(
                colors: [ambient.opacity(0.18), .clear],
                center: UnitPoint(x: 0.5, y: 0.2),
                startRadius: 10,
                endRadius: 340
            )
            Canvas { ctx, size in
                let step: CGFloat = 32
                var grid = Path()
                var x: CGFloat = 0
                while x <= size.width {
                    grid.move(to: CGPoint(x: x, y: 0))
                    grid.addLine(to: CGPoint(x: x, y: size.height))
                    x += step
                }
                var y: CGFloat = 0
                while y <= size.height {
                    grid.move(to: CGPoint(x: 0, y: y))
                    grid.addLine(to: CGPoint(x: size.width, y: y))
                    y += step
                }
                ctx.stroke(grid, with: .color(EvaPalette.orange.opacity(0.05)), lineWidth: 0.75)
            }
        }
    }
}

/// Iconic Evangelion MAGI-01 Triad Visualization with live animated scan-blocks and CRT phosphor glow.
private struct AnimeMagiBoard: View {
    let session: MagiCouncilSession?

    private var isDeliberating: Bool {
        session?.decision == .deliberating
            || session?.units.all.contains(where: { $0.status == "deliberating" }) == true
    }

    var body: some View {
        let glowColor = EvaPalette.stamp(for: session?.decision).color
        TimelineView(.periodic(from: .now, by: isDeliberating ? 0.28 : 60)) { timeline in
            let tick = Int(timeline.date.timeIntervalSinceReferenceDate * 3.5)
            boardCanvas(tick: tick)
        }
        .aspectRatio(640.0 / 310.0, contentMode: .fit)
        .background(EvaPalette.bg.opacity(0.86))
        .overlay(Rectangle().stroke(EvaPalette.orangeDim, lineWidth: 1))
        .shadow(color: glowColor.opacity(0.28), radius: 22)
    }

    private func boardCanvas(tick: Int) -> some View {
        let bal = session?.units.balthasar
        let cas = session?.units.casper
        let mel = session?.units.melchior
        let unanimous = session?.decision == .approvedUnanimous
        let stamp = EvaPalette.stamp(for: session?.decision)
        let codeNum: String = {
            guard let id = session?.id, let v = Int(id.suffix(3), radix: 16) else { return "000" }
            return String((v % 900) + 100)
        }()

        return Canvas { ctx, size in
            let sx = size.width / 640.0
            let sy = size.height / 310.0
            func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x * sx, y: y * sy) }
            func poly(_ pts: [(CGFloat, CGFloat)]) -> Path {
                var p = Path()
                guard let first = pts.first else { return p }
                p.move(to: pt(first.0, first.1))
                for next in pts.dropFirst() { p.addLine(to: pt(next.0, next.1)) }
                p.closeSubpath()
                return p
            }

            // Double teal header rules (left & right)
            for (x1, x2) in [(16.0, 206.0), (434.0, 624.0)] {
                var r1 = Path(); r1.move(to: pt(x1, 53)); r1.addLine(to: pt(x2, 53))
                ctx.stroke(r1, with: .color(EvaPalette.tealRule), lineWidth: 2.2 * sy)
                var r2 = Path(); r2.move(to: pt(x1, 59)); r2.addLine(to: pt(x2, 59))
                ctx.stroke(r2, with: .color(EvaPalette.tealRule), lineWidth: 1.2 * sy)
            }

            // Left & right Kanji titles
            ctx.draw(Text("提訴").font(.system(size: 30 * sy, weight: .black, design: .serif)).foregroundStyle(EvaPalette.orange),
                     at: pt(64, 30), anchor: .center)
            ctx.draw(Text("CODE:\(codeNum)").font(.system(size: 15 * sy, weight: .bold, design: .monospaced)).foregroundStyle(EvaPalette.orange),
                     at: pt(18, 76), anchor: .leading)
            ctx.draw(Text("FILE:MAGI_SYS").font(.system(size: 9.5 * sy, design: .monospaced)).foregroundStyle(EvaPalette.orange.opacity(0.8)),
                     at: pt(18, 96), anchor: .leading)

            ctx.draw(Text("決議").font(.system(size: 30 * sy, weight: .black, design: .serif)).foregroundStyle(EvaPalette.orange),
                     at: pt(524, 30), anchor: .center)

            // Status stamp box
            let stampAlpha = (stamp.blinking && tick % 2 == 1) ? 0.45 : 1.0
            let stampRect = CGRect(x: 458 * sx, y: 74 * sy, width: 162 * sx, height: 50 * sy)
            ctx.fill(Path(stampRect), with: .color(stamp.color.opacity(0.14 * stampAlpha)))
            ctx.stroke(Path(stampRect), with: .color(stamp.color.opacity(stampAlpha)), lineWidth: 1.8 * sy)
            ctx.draw(Text(stamp.jp).font(.system(size: 20 * sy, weight: .black, design: .serif)).foregroundStyle(stamp.color.opacity(stampAlpha)),
                     at: pt(539, 95), anchor: .center)
            ctx.draw(Text(stamp.sub).font(.system(size: 8.5 * sy, weight: .semibold, design: .monospaced)).foregroundStyle(stamp.color.opacity(stampAlpha)),
                     at: pt(539, 113), anchor: .center)

            // Connecting orange MAGI bus bars
            for (a, b) in [((252.0, 158.0), (218.0, 188.0)), ((388.0, 158.0), (422.0, 188.0)), ((276.0, 248.0), (364.0, 248.0))] {
                var bar = Path(); bar.move(to: pt(a.0, a.1)); bar.addLine(to: pt(b.0, b.1))
                ctx.stroke(bar, with: .color(EvaPalette.orange), lineWidth: 6 * sy)
            }
            ctx.draw(Text("MAGI").font(.system(size: 20 * sy, weight: .black, design: .serif)).foregroundStyle(EvaPalette.orange),
                     at: pt(320, 214), anchor: .center)

            // Draw the 3 MAGI unit polygons
            let shapes: [(MagiUnitSessionState?, String, [(CGFloat, CGFloat)], CGPoint, CGRect, Int)] = [
                (bal, "BALTHASAR·2", [(224, 10), (416, 10), (416, 138), (358, 176), (282, 176), (224, 138)], pt(320, 96), CGRect(x: 224, y: 10, width: 192, height: 166), 0),
                (cas, "CASPER·3", [(16, 144), (196, 144), (276, 204), (276, 296), (16, 296)], pt(136, 224), CGRect(x: 16, y: 144, width: 260, height: 152), 1),
                (mel, "MELCHIOR·1", [(444, 144), (624, 144), (624, 296), (364, 296), (364, 204)], pt(504, 224), CGRect(x: 364, y: 144, width: 260, height: 152), 2),
            ]

            for (unit, title, pts, center, bounds, seed) in shapes {
                let path = poly(pts)
                let fill = EvaPalette.blockFill(for: unit, unanimousApprove: unanimous)
                if unit != nil && unit?.status != "idle" {
                    ctx.drawLayer { glow in
                        glow.addFilter(.shadow(color: fill.opacity(0.65), radius: 10 * sy))
                        glow.fill(path, with: .color(fill))
                    }
                } else {
                    ctx.fill(path, with: .color(fill))
                }

                // Anime red/dark pixel-block takeover animation while deliberating
                if unit?.status == "deliberating" {
                    ctx.drawLayer { layer in
                        layer.clip(to: path)
                        for row in 0..<5 {
                            let phase = (tick + row * 2 + seed) % 4
                            let xFrac: CGFloat = phase == 0 ? 0.05 : phase == 1 ? 0.28 : phase == 2 ? 0.14 : 0.42
                            let wFrac: CGFloat = phase % 2 == 0 ? 0.56 : 0.44
                            let rect = CGRect(
                                x: (bounds.minX + bounds.width * xFrac) * sx,
                                y: (bounds.minY + bounds.height * (0.08 + CGFloat(row) * 0.18)) * sy,
                                width: bounds.width * wFrac * sx,
                                height: bounds.height * 0.13 * sy
                            )
                            layer.fill(Path(rect), with: .color(phase == 3 ? EvaPalette.ink : EvaPalette.red))
                        }
                    }
                }

                ctx.stroke(path, with: .color(EvaPalette.orange), lineWidth: 2 * sy)
                let labelColor = (unit == nil || unit?.status == "idle") ? EvaPalette.orange : EvaPalette.ink
                ctx.draw(Text(title).font(.system(size: 18 * sy, weight: .heavy)).foregroundStyle(labelColor),
                         at: center, anchor: .center)
                let sub = unit?.status == "deliberating" ? "DELIBERATING" : unit.map { "\($0.vote.jpLabel) · \($0.vote.rawValue)" } ?? "STANDBY"
                ctx.draw(Text(sub).font(.system(size: 10 * sy, weight: .bold, design: .monospaced)).foregroundStyle(labelColor.opacity(0.82)),
                         at: CGPoint(x: center.x, y: center.y + 22 * sy), anchor: .center)
            }
        }
    }
}

private struct CleanMagiUnitCard: View {
    let unit: MagiUnitSessionState
    let onOpenThread: (String) -> Void
    @State private var selectedIndex: Int?

    private var displayRounds: [MagiRoundEntry] {
        let valid = unit.rounds.filter { $0.error == nil }
        return valid.isEmpty ? unit.rounds : valid
    }

    private var effectiveIndex: Int {
        if let selectedIndex, displayRounds.indices.contains(selectedIndex) { return selectedIndex }
        return max(0, displayRounds.count - 1)
    }

    private var entry: MagiRoundEntry? {
        displayRounds.indices.contains(effectiveIndex) ? displayRounds[effectiveIndex] : nil
    }

    var body: some View {
        let color = EvaPalette.badgeColor(for: unit.vote)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(unit.code.replacingOccurrences(of: "-", with: "·"))
                    .font(.caption.monospaced().weight(.bold))
                    .foregroundStyle(EvaPalette.text)
                Text(unit.model ?? unit.providerId)
                    .font(.caption2.monospaced())
                    .foregroundStyle(EvaPalette.muted)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(unit.status == "deliberating" ? "…" : unit.vote.rawValue)
                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                    .foregroundStyle(color)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .overlay(Rectangle().stroke(color, lineWidth: 1))
                if let threadId = unit.threadId {
                    Button { onOpenThread(threadId) } label: {
                        Image(systemName: "arrow.up.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(EvaPalette.muted)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)

            if displayRounds.count > 1 {
                HStack(spacing: 0) {
                    ForEach(Array(displayRounds.enumerated()), id: \.offset) { idx, _ in
                        let active = idx == effectiveIndex
                        Button { selectedIndex = idx } label: {
                            Text("R\(idx + 1)")
                                .font(.caption2.monospaced().weight(active ? .bold : .regular))
                                .foregroundStyle(active ? EvaPalette.orange : EvaPalette.dim)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 5)
                                .overlay(alignment: .bottom) {
                                    Rectangle().fill(active ? EvaPalette.orange : Color.clear).frame(height: 2)
                                }
                        }
                        .buttonStyle(.plain)
                    }
                }
                .background(EvaPalette.bg)
                .overlay(alignment: .top) { Rectangle().fill(EvaPalette.orangeDim.opacity(0.45)).frame(height: 1) }
            }

            VStack(alignment: .leading, spacing: 8) {
                if unit.status == "deliberating" && (entry == nil || entry?.completedAt == nil) {
                    Text("審議中 · DELIBERATING…")
                        .font(.caption.monospaced())
                        .foregroundStyle(EvaPalette.orange)
                } else if let err = entry?.error, !err.isEmpty {
                    Text(err)
                        .font(.caption.monospaced())
                        .foregroundStyle(EvaPalette.red)
                } else if let entry {
                    Text(entry.cleanPosition)
                        .font(.subheadline)
                        .foregroundStyle(EvaPalette.text)
                        .fixedSize(horizontal: false, vertical: true)
                    if !entry.riskOrCondition.isEmpty {
                        Text(entry.riskOrCondition)
                            .font(.caption)
                            .foregroundStyle(EvaPalette.muted)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.leading, 8)
                            .overlay(alignment: .leading) { Rectangle().fill(EvaPalette.orange).frame(width: 2) }
                    }
                }
            }
            .padding(12)
            .overlay(alignment: .top) { Rectangle().fill(EvaPalette.orangeDim.opacity(0.45)).frame(height: 1) }
        }
        .background(EvaPalette.panel)
        .overlay(alignment: .top) { Rectangle().fill(color).frame(height: 3) }
        .overlay(Rectangle().stroke(EvaPalette.orangeDim, lineWidth: 1))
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
                    Section(unit.code.replacingOccurrences(of: "-", with: "·")) {
                        Picker("Provider", selection: $unit.providerId) {
                            ForEach(providers) { p in
                                Text(p.name).tag(p.id)
                            }
                        }
                        TextField("Model (e.g. claude-opus-5-5)", text: Binding(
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
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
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
