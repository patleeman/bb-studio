import SwiftUI

/// A new comment being made: its spot on the still (or the element a live
/// screen picked), and a sketch's marks. The element comes when the screen
/// says what's under the spot; until then `pick` is nil.
struct DesignDraft: Identifiable, Equatable {
    let id = UUID()
    var screenId: String
    var step: String
    /// The spot on the still's page (page pixels), where the new pin shows.
    var point: CGPoint?
    var pick: DesignPick?
    var marks: [DesignMark] = []
    /// The screen didn't answer: the comment pins to the spot alone.
    var pointOnly = false
}

/// The desktop's pin colours: blue until sent, white once the agent has it, yellow ring when open.
enum DesignPinStyle {
    static let blue = Color(red: 0x4F / 255, green: 0x7C / 255, blue: 1)
    static let yellow = Color(red: 0xFA / 255, green: 0xCC / 255, blue: 0x15 / 255)
    static let mark = Color(red: 0xEF / 255, green: 0x44 / 255, blue: 0x44 / 255)
}

/// A numbered pin: a disc with its bottom-left corner on the spot, as on the desktop.
struct DesignPinBadge: View {
    let number: Int
    var sent = false
    var resolved = false
    var active = false

    var body: some View {
        let shape = UnevenRoundedRectangle(topLeadingRadius: 16, bottomLeadingRadius: 2, bottomTrailingRadius: 16, topTrailingRadius: 16)
        Text("\(number)")
            .font(.system(size: 14, weight: .semibold).monospacedDigit())
            .foregroundStyle(resolved ? Color.secondary : sent ? DesignPinStyle.blue : .white)
            .frame(width: 32, height: 32)
            .background(resolved ? AnyShapeStyle(.regularMaterial) : sent ? AnyShapeStyle(Color.white) : AnyShapeStyle(DesignPinStyle.blue), in: shape)
            .overlay(shape.strokeBorder(active ? DesignPinStyle.yellow : sent ? DesignPinStyle.blue : .white.opacity(0.7), lineWidth: 2))
            .shadow(color: .black.opacity(0.3), radius: 3, y: 1)
            .scaleEffect(active ? 1.25 : 1, anchor: .bottomLeading)
            .animation(.snappy(duration: 0.15), value: active)
    }
}

/// What's drawn over a still: saved sketches (faded unless theirs is the open
/// comment), the sketch being drawn, the numbered pins at their spots (a tap
/// opens the comment's bubble beside its pin), and the new comment's pin.
/// Everything follows the still's zoom and pan; pins and strokes keep their size.
struct DesignPinLayer: View {
    @ObservedObject var model: DesignModel
    let geometry: DesignStillGeometry
    let frame: CGSize
    let comments: [DesignComment]
    /// Where the screen says a pinned element is now (page pixels), by selector.
    let rects: [String: CGRect?]
    @Binding var active: String?
    let draft: DesignDraft?
    let nextPin: Int
    /// The sketch being drawn on this screen, and the mark under the finger.
    let sketch: [DesignMark]
    let sketching: Bool

    var body: some View {
        if geometry.ready {
            ZStack(alignment: .topLeading) {
                DesignMarksCanvas(geometry: geometry, frame: frame, marks: comments.filter { $0.id != active }.flatMap(\.marks),
                                  faded: active != nil || sketching || draft != nil)
                DesignMarksCanvas(geometry: geometry, frame: frame, marks: comments.filter { $0.id == active }.flatMap(\.marks) + (draft?.marks ?? []) + sketch)
                if !sketching {
                    ForEach(comments) { comment in
                        if let spot = spot(comment) { pin(comment, at: spot) }
                    }
                }
                if let point = draft?.point {
                    DesignPinBadge(number: nextPin, active: true)
                        .position(badgeCenter(geometry.view(point)))
                        .allowsHitTesting(false)
                        .accessibilityLabel("New pin \(nextPin)")
                        .accessibilityIdentifier("designDraftPin")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }

    private func spot(_ comment: DesignComment) -> CGPoint? {
        let rect = rects[comment.selector] ?? nil
        guard let page = DesignPins.pagePoint(comment, rect: rect, frame: frame) else { return nil }
        return geometry.view(page)
    }

    /// The badge's centre for a spot: its bottom-left corner sits on it.
    private func badgeCenter(_ spot: CGPoint) -> CGPoint { CGPoint(x: spot.x + 16, y: spot.y - 16) }

    private func pin(_ comment: DesignComment, at spot: CGPoint) -> some View {
        let open = Binding(get: { active == comment.id }, set: { if !$0, active == comment.id { active = nil } })
        return Button {
            active = active == comment.id ? nil : comment.id
        } label: {
            DesignPinBadge(number: comment.number, sent: comment.sent, resolved: comment.resolved, active: active == comment.id)
                .frame(width: 44, height: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .popover(isPresented: open, attachmentAnchor: .rect(.bounds), arrowEdge: nil) {
            DesignCommentBubble(model: model, comment: comment) { active = nil }
                .presentationCompactAdaptation(.popover)
        }
        .position(badgeCenter(spot))
        .accessibilityLabel("Pin \(comment.number)\(comment.sent ? ", sent to the agent" : "")\(comment.resolved ? ", resolved" : ""): \(comment.summary)")
        .accessibilityIdentifier("designPin-\(comment.number)")
    }
}

/// Marks drawn over a still at its zoom: red strokes 3 points wide however far
/// it's zoomed; arrowheads and text at the frame's scale, as the desktop draws them.
struct DesignMarksCanvas: View {
    let geometry: DesignStillGeometry
    let frame: CGSize
    let marks: [DesignMark]
    var faded = false

    var body: some View {
        Canvas { context, _ in
            for mark in marks { draw(mark, in: &context) }
        }
        .opacity(faded ? 0.5 : 1)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func point(_ point: DesignPoint) -> CGPoint { geometry.view(DesignPins.pagePixels(point, frame: frame)) }

    private func draw(_ mark: DesignMark, in context: inout GraphicsContext) {
        let points = mark.points.map(point)
        guard let first = points.first, let last = points.last else { return }
        var path = Path()
        switch mark.kind {
        case .rect:
            path.addRect(CGRect(x: min(first.x, last.x), y: min(first.y, last.y), width: abs(last.x - first.x), height: abs(last.y - first.y)))
        case .arrow:
            path.move(to: first)
            path.addLine(to: last)
            let angle = atan2(last.y - first.y, last.x - first.x)
            let length = DesignSketch.headLength(frame) * geometry.scale
            let wing = { (turn: CGFloat) in CGPoint(x: last.x - length * cos(angle + turn), y: last.y - length * sin(angle + turn)) }
            path.move(to: wing(0.5))
            path.addLine(to: last)
            path.addLine(to: wing(-0.5))
        case .pen:
            path.move(to: first)
            if points.count == 1 { path.addLine(to: CGPoint(x: first.x + 0.1, y: first.y)) }
            for next in points.dropFirst() { path.addLine(to: next) }
        case .text:
            let size = DesignSketch.textSize(frame) * geometry.scale
            let words = Text(mark.text ?? "").font(.system(size: max(4, size), weight: .semibold))
            // White behind the red, as the desktop's paint-order stroke.
            for offset in [CGSize(width: -1.5, height: 0), CGSize(width: 1.5, height: 0), CGSize(width: 0, height: -1.5), CGSize(width: 0, height: 1.5)] {
                context.draw(words.foregroundStyle(.white), at: CGPoint(x: first.x + offset.width, y: first.y + offset.height), anchor: .topLeading)
            }
            context.draw(words.foregroundStyle(DesignPinStyle.mark), at: first, anchor: .topLeading)
            return
        }
        context.stroke(path, with: .color(DesignPinStyle.mark), style: StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round))
    }
}

/// An open comment's thread in a bubble beside its pin, as on the desktop: what
/// it's on, the note and any sketch, the replies (yours and the agent's), a
/// Reply field with dictation, Resolve or Reopen, Send to Agent, and Delete.
struct DesignCommentBubble: View {
    @ObservedObject var model: DesignModel
    let comment: DesignComment
    let close: () -> Void
    @State private var reply = ""
    @State private var posting = false
    @State private var error: String?
    @State private var deleting = false
    @State private var dictating = false
    @FocusState private var replying: Bool

    private var trimmed: String { reply.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if !comment.body.isEmpty { message(author: "You", body: comment.body, at: comment.createdAt) }
                    if !comment.marks.isEmpty { sketchLines }
                    ForEach(comment.replies) { reply in
                        message(author: reply.fromAgent ? "Agent" : "You", body: reply.body, at: reply.createdAt, agent: reply.fromAgent)
                    }
                    if let error { Text(error).font(.footnote).foregroundStyle(.red) }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .scrollBounceBehavior(.basedOnSize)
            Divider()
            replyField
            actions
        }
        .frame(width: 320)
        .frame(maxHeight: 460)
        .confirmationDialog("Delete pin \(comment.number)?", isPresented: $deleting, titleVisibility: .visible) {
            Button("Delete", role: .destructive) { act(closing: true) { try await $0.deleteDesignComment(comment.id) } }
        } message: {
            Text("Its replies go with it. This can't be undone.")
        }
        .sheet(isPresented: $dictating) {
            DictationView(threadId: nil, autoStart: true, insertLabel: ("Insert", "text.insert")) { spoken in
                reply = reply.isEmpty ? spoken : reply + " " + spoken
                replying = true
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("designBubble-\(comment.number)")
    }

    private var header: some View {
        HStack(alignment: .top, spacing: 10) {
            DesignPinBadge(number: comment.number, sent: comment.sent, resolved: comment.resolved)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(DesignPins.label(comment)).font(.subheadline.weight(.medium)).lineLimit(2)
                Text(whereLine).font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            Button(action: close) {
                Image(systemName: "xmark").font(.caption.weight(.semibold)).frame(width: 28, height: 28)
            }
            .buttonStyle(.borderless)
            .foregroundStyle(.secondary)
            .accessibilityLabel("Close")
        }
        .padding(12)
    }

    /// "Pin 3 · 1a · Sent to the agent", as the desktop's list says it.
    private var whereLine: String {
        var parts = ["Pin \(comment.number)", comment.screenId]
        if !comment.step.isEmpty { parts.append(comment.step) }
        parts.append(comment.resolved ? "Resolved" : comment.sent ? "Sent to the agent" : "Not sent yet")
        return parts.joined(separator: " · ")
    }

    private func message(author: String, body: String, at: Double, agent: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(author).font(.caption.weight(.semibold)).foregroundStyle(agent ? Color.accentColor : .primary)
                Text(RelativeTime.ago(at, now: Date().timeIntervalSince1970 * 1000)).font(.caption).foregroundStyle(.secondary)
            }
            Text(body).font(.subheadline).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }

    private var sketchLines: some View {
        VStack(alignment: .leading, spacing: 4) {
            Label(DesignSketch.summary(comment.marks), systemImage: "scribble").font(.caption.weight(.semibold)).foregroundStyle(DesignPinStyle.mark)
            ForEach(Array(comment.marks.enumerated()), id: \.offset) { index, mark in
                Text("\(index + 1). \(DesignSketch.words(mark, frame: model.design?.screen(comment.screenId)?.frame))")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var replyField: some View {
        HStack(alignment: .bottom, spacing: 6) {
            TextField("Reply", text: $reply, axis: .vertical)
                .lineLimit(1...5)
                .focused($replying)
                .textFieldStyle(.plain)
                .padding(.vertical, 8)
                .accessibilityIdentifier("designReplyField")
            Button { dictating = true } label: { Image(systemName: "mic").frame(width: 32, height: 32) }
                .buttonStyle(.borderless)
                .accessibilityLabel("Dictate")
                .accessibilityIdentifier("designReplyDictate")
            Button { send() } label: {
                Image(systemName: "arrow.up.circle.fill").font(.title2).frame(width: 32, height: 32)
            }
            .buttonStyle(.borderless)
            .disabled(trimmed.isEmpty || posting)
            .accessibilityLabel("Send reply")
            .accessibilityIdentifier("designReplySend")
        }
        .padding(.horizontal, 12)
    }

    private var actions: some View {
        HStack(spacing: 8) {
            Button {
                act(closing: !comment.resolved) { try await $0.resolveDesignComment(comment.id, resolved: !comment.resolved) }
            } label: {
                Label(comment.resolved ? "Reopen" : "Resolve", systemImage: comment.resolved ? "arrow.uturn.backward" : "checkmark.circle")
            }
            .accessibilityIdentifier("designBubbleResolve")
            if !comment.sent, !comment.resolved, model.design?.threadId != nil {
                Button { act { try await $0.sendDesignComment(comment.id) } } label: { Label("Send", systemImage: "paperplane") }
                    .accessibilityIdentifier("designBubbleSend")
            }
            Spacer(minLength: 0)
            Button(role: .destructive) { deleting = true } label: { Image(systemName: "trash").frame(width: 32, height: 28) }
                .accessibilityLabel("Delete")
                .accessibilityIdentifier("designBubbleDelete")
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .disabled(posting)
        .padding(12)
    }

    private func send() {
        let body = trimmed
        guard !body.isEmpty else { return }
        posting = true
        Task {
            error = await model.run { try await $0.replyDesignComment(comment.id, body: body) }
            if error == nil { reply = "" }
            posting = false
        }
    }

    private func act(closing: Bool = false, _ change: @escaping (BBClient) async throws -> Void) {
        posting = true
        Task {
            error = await model.run(change)
            posting = false
            if error == nil, closing { close() }
        }
    }
}
