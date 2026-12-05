import SwiftUI

/// What the player opens at.
struct DesignPlayerStart: Identifiable, Equatable {
    var screenId: String
    var mode: DesignMode = .view
    /// A comment to show active, its pin highlighted.
    var comment: String?
    var id: String { "\(screenId)-\(mode.rawValue)-\(comment ?? "")" }
}

/// A design's screens full screen, one round at a time, as the desktop's
/// canvas and its Play: swipe between the round's screens; View is a still
/// that pinches to 6×, with the comments' numbered pins at their spots (tap
/// one for its thread; long-press a spot to pin a new one; Sketch draws on
/// it); Play runs the prototype; Comment picks an element and pins a comment
/// to it; Edit text types over the screen's text. Decks step with Previous
/// and Next. The v# button opens the screen's versions.
struct DesignPlayer: View {
    @ObservedObject var model: DesignModel
    let start: DesignPlayerStart
    @State private var screenId: String
    @State private var mode: DesignMode
    /// The open comment: its bubble on the still, its pin highlighted live.
    @State private var active: String?
    /// A comment to open once its still is drawn.
    @State private var opening: String?
    @State private var step = ""
    @State private var draft: DesignDraft?
    @State private var showResolved = false
    @State private var sketch = DesignSketchDraft()
    @State private var discardingSketch = false
    @State private var versions: DesignScreen?
    @State private var notice: String?
    @State private var sharing: SharedFile?
    /// Asks the shown screen what's under a spot or a sketch (loaded when first asked).
    @State private var probe = DesignScreenProbe()
    /// Where the shown screen's pinned elements are now: pins follow their element, as on the desktop.
    @State private var rects: [String: [String: CGRect?]] = [:]
    /// A zoomed still pans to its edges; the pager waits until it's back at fit.
    @State private var zoomed = false
    @Environment(\.dismiss) private var dismiss

    init(model: DesignModel, start: DesignPlayerStart) {
        self.model = model
        self.start = start
        _screenId = State(initialValue: start.screenId)
        _mode = State(initialValue: start.mode)
        _active = State(initialValue: start.mode == .view ? nil : start.comment)
        _opening = State(initialValue: start.mode == .view ? start.comment : nil)
    }

    private var round: [DesignScreen] { model.design?.round(of: screenId)?.screens ?? [] }
    private var screen: DesignScreen? { model.design?.screen(screenId) }

    var body: some View {
        NavigationStack {
            // The bar under the screens, not over them: a still fits the room above it.
            VStack(spacing: 0) {
                pager.background(Color(.secondarySystemBackground))
                if sketch.on {
                    DesignSketchBar(sketch: $sketch)
                } else {
                    DesignPlayerBar(mode: $mode, step: $step, steps: screen?.steps ?? [], screens: round.compactMap(\.id), screenId: $screenId)
                }
            }
                .overlay(alignment: .top) { DesignNotice(notice: $notice) }
                .navigationTitle(sketch.on ? "Sketch on \(screenId)" : title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { toolbar }
                .sheet(isPresented: composing) {
                    if let draft {
                        DesignCommentComposer(model: model, draft: draft, number: model.design?.nextPinNumber ?? 1) {
                            notice = $0
                            // Saved: a sketch's marks are in the comment now. (Cancel keeps the sketch to go on with.)
                            if !draft.marks.isEmpty { sketch = DesignSketchDraft() }
                            self.draft = nil
                        }
                    }
                }
                .sheet(item: $versions) { DesignVersionsSheet(model: model, screen: $0) { notice = $0 } }
                .sheet(item: $sharing) { ActivitySheet(items: [$0.url]).ignoresSafeArea() }
                .alert("Text on the screen", isPresented: writing) {
                    TextField("What it says", text: $sketch.words)
                        .accessibilityIdentifier("designSketchWords")
                    Button("Cancel", role: .cancel) { sketch.writingAt = nil }
                    Button("Add") { addText() }
                }
                .confirmationDialog("Discard this sketch?", isPresented: $discardingSketch, titleVisibility: .visible) {
                    Button("Discard", role: .destructive) { sketch = DesignSketchDraft() }
                }
                .onChange(of: mode) { _, _ in
                    zoomed = false
                    active = nil
                }
                .onChange(of: screenId) { _, _ in
                    step = ""
                    zoomed = false
                    active = nil
                    probe.close()
                }
                .task(id: pinsKey) { await locatePins() }
                .onDisappear { probe.close() }
        }
    }

    private var title: String {
        guard let screen else { return "" }
        return [screen.id, screen.title?.isEmpty == false ? screen.title : screen.caption].compactMap { $0 }.joined(separator: " · ")
    }

    private var composing: Binding<Bool> {
        Binding(get: { draft != nil }, set: { if !$0 { draft = nil } })
    }

    private var writing: Binding<Bool> {
        Binding(get: { sketch.writingAt != nil }, set: { if !$0 { sketch.writingAt = nil } })
    }

    /// View pages through the round's stills; a live mode holds the one screen,
    /// whose page takes the touches.
    @ViewBuilder private var pager: some View {
        if mode == .view {
            stills
        } else if let screen {
            page(screen)
        }
    }

    /// The round's stills side by side, a page each. Paging waits while a zoomed
    /// still pans to its edge, and while sketching. The screen on show is put in
    /// place on appear and whenever the width changes (a Duo unfolding), as paging alone can't.
    private var stills: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                LazyHStack(spacing: 0) {
                    ForEach(round, id: \.id) { screen in
                        page(screen)
                            .containerRelativeFrame([.horizontal, .vertical])
                            .id(screen.id ?? "")
                    }
                }
                .scrollTargetLayout()
            }
            .scrollTargetBehavior(.paging)
            .scrollPosition(id: pagerPosition)
            .scrollIndicators(.hidden)
            .scrollDisabled(zoomed || sketch.on)
            .onAppear { proxy.scrollTo(screenId) }
            .onGeometryChange(for: CGFloat.self, of: \.size.width) { _, _ in proxy.scrollTo(screenId) }
        }
    }

    private func page(_ screen: DesignScreen) -> some View {
        let shown = screen.id == screenId
        return DesignPlayerPage(
            model: model, screen: screen, mode: shown ? mode : .view, step: shown ? step : "", active: $active,
            pins: pins(screen), rects: rects[screen.id ?? ""] ?? [:], draft: shown ? draft : nil,
            // While its comment box is open, the sketch draws as the draft's marks.
            sketch: shown && sketch.on && draft == nil ? sketch.marks + (sketch.drawing.map { [$0] } ?? []) : [], sketching: shown && sketch.on,
            event: handle, play: { mode = .play }, zoomed: { zoomed = $0 }, shown: shown,
            longPress: shown ? { pinDraft(at: $0, on: screen) } : nil,
            stroke: { stroke($0, on: screen) }, sketchTap: { sketchTap($0, on: screen) },
            ready: { if shown { openPending() } })
    }

    /// The still's pins: the screen's comments at its first step, the resolved ones only when asked.
    private func pins(_ screen: DesignScreen) -> [DesignComment] {
        model.comments.filter { $0.screenId == screen.id && $0.step.isEmpty && (showResolved || !$0.resolved) }
    }

    private var pagerPosition: Binding<String?> {
        Binding(get: { screenId }, set: { if let id = $0 { screenId = id } })
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if sketch.on {
            ToolbarItem(placement: .cancellationAction) {
                Button("Cancel") { if sketch.marks.isEmpty { sketch = DesignSketchDraft() } else { discardingSketch = true } }
            }
            ToolbarItem(placement: .confirmationAction) {
                Button("Done") { Task { await finishSketch() } }
                    .disabled(sketch.marks.isEmpty || sketch.finishing)
                    .accessibilityIdentifier("designSketchDone")
            }
        } else {
            ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
            if let screen, let version = screen.version, version > 0 {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { versions = screen } label: {
                        Label("v\(Int(version))", systemImage: "clock.arrow.circlepath").labelStyle(.titleOnly)
                            .font(.subheadline.monospacedDigit().weight(.semibold))
                    }
                    .accessibilityHint("Versions of \(screenId): compare and restore")
                    .accessibilityIdentifier("designVersions")
                }
            }
            if mode == .view {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { startSketch() } label: { Image(systemName: "pencil.tip.crop.circle") }
                        .accessibilityLabel("Sketch")
                        .accessibilityIdentifier("designSketch")
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Toggle(isOn: $showResolved) { Label("Show Resolved Pins", systemImage: "checkmark.circle") }
                        .accessibilityIdentifier("designShowResolved")
                    Section {
                        Button { export(print: true) } label: { Label("Export PDF", systemImage: "doc.richtext") }
                        Button { export(print: false) } label: { Label("Download HTML", systemImage: "arrow.down.doc") }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .accessibilityLabel("More")
                .accessibilityIdentifier("designMore")
            }
        }
    }

    private func handle(_ event: DesignFrameEvent) {
        // The page is untrusted: a pick only while commenting, typed text only in Edit text.
        guard DesignLiveFrame.accepts(event, in: mode) else { return }
        switch event {
        case .pick(let pick): draft = DesignDraft(screenId: screenId, step: step, pick: pick)
        case .pin(let id):
            active = id
            if let comment = model.comments.first(where: { $0.id == id }) { notice = "\(comment.number). \(comment.summary)" }
        case .text(let before, let after):
            Task {
                let reason = await model.api.editDesignTextReason(model.id, screenId: screenId, before: before, after: after)
                notice = reason
                await model.load()
            }
        case .notEditable:
            notice = "Only text can be edited here. Comment on the rest."
        }
    }

    /// Opens the comment the player was opened for, once its still is drawn and its pin placed.
    private func openPending() {
        guard let opening else { return }
        self.opening = nil
        if model.comments.first(where: { $0.id == opening })?.resolved == true { showResolved = true }
        Task {
            try? await Task.sleep(for: .milliseconds(250))
            active = opening
        }
    }

    // MARK: Pinning a spot

    /// A long press on the still: the new pin shows there at once, and the comment box
    /// opens; the screen says what element is under it meanwhile.
    private func pinDraft(at point: CGPoint, on screen: DesignScreen) {
        guard mode == .view, !sketch.on, let id = screen.id else { return }
        active = nil
        let new = DesignDraft(screenId: id, step: "", point: point)
        draft = new
        Task {
            let frame = screen.frame
            let found = await probe.prepare(model.screenURL(screen), size: frame) ? await probe.element(at: point, frame: frame) : nil
            // Bare page (the body or the document) names nothing: the comment pins to the spot alone.
            let element = found?.isPage == true ? nil : found
            guard draft?.id == new.id else { return }
            let anchor = element?.rect.map { DesignPins.anchor(point: point, rect: $0, frame: frame) } ?? DesignPins.anchor(point: point, frame: frame)
            draft?.pick = DesignPick(element, anchor: anchor)
            draft?.pointOnly = element == nil
        }
    }

    /// Pins sit at their element as it is now, as the desktop's pinPosition places them (the
    /// stored spot until the screen answers, and when the element is gone): the shown screen
    /// is asked where each pinned element is, again when the screen or its pins change.
    private var pinsKey: String {
        guard mode == .view, let screen else { return "" }
        let selectors = Set(pins(screen).map(\.selector)).sorted()
        return selectors.isEmpty ? "" : "\(model.screenURL(screen).absoluteString)|\(selectors.joined(separator: "\n"))"
    }

    private func locatePins() async {
        guard !pinsKey.isEmpty, let screen, let id = screen.id else { return }
        let selectors = pins(screen).map(\.selector)
        guard await probe.prepare(model.screenURL(screen), size: screen.frame), !Task.isCancelled else { return }
        let found = await probe.locate(selectors)
        guard !Task.isCancelled else { return }
        rects[id] = found
    }

    // MARK: Sketching

    private func startSketch() {
        active = nil
        zoomed = false
        sketch = DesignSketchDraft(on: true)
    }

    private func stroke(_ stroke: DesignStroke, on screen: DesignScreen) {
        let frame = screen.frame
        switch stroke {
        case .began(let point):
            guard sketch.tool != .text, sketch.marks.count < DesignSketch.maxMarks else { return }
            let start = DesignPins.pagePercent(point, frame: frame)
            sketch.drawing = DesignMark(kind: sketch.tool, points: sketch.tool == .pen ? [start] : [start, start])
        case .moved(let point):
            guard var mark = sketch.drawing else { return }
            let next = DesignPins.pagePercent(point, frame: frame)
            if mark.kind == .pen { mark.points.append(next) } else { mark.points[mark.points.count - 1] = next }
            sketch.drawing = mark
        case .ended:
            guard var mark = sketch.drawing else { return }
            sketch.drawing = nil
            if mark.kind == .pen { mark.points = DesignSketch.thin(mark.points, frame: frame) }
            if DesignSketch.keeps(mark, frame: frame) { sketch.marks.append(mark) }
        case .cancelled:
            sketch.drawing = nil
        }
    }

    /// A tap while sketching: the text tool asks what to write there; the pen leaves a dot.
    private func sketchTap(_ point: CGPoint, on screen: DesignScreen) {
        guard sketch.marks.count < DesignSketch.maxMarks else { return }
        let spot = DesignPins.pagePercent(point, frame: screen.frame)
        switch sketch.tool {
        case .text:
            sketch.words = ""
            sketch.writingAt = spot
        case .pen:
            sketch.marks.append(DesignMark(kind: .pen, points: [spot]))
        default:
            break
        }
    }

    private func addText() {
        let words = sketch.words.trimmingCharacters(in: .whitespacesAndNewlines)
        if let at = sketch.writingAt, !words.isEmpty {
            sketch.marks.append(DesignMark(kind: .text, points: [at], text: words.utf16Prefix(DesignSketch.maxText)))
        }
        sketch.writingAt = nil
        sketch.words = ""
    }

    /// Done: the screen names what's under each mark, each mark gets its words, and the
    /// comment box opens at the first mark, as on the desktop. Saving it ends the sketch.
    private func finishSketch() async {
        guard let screen, let id = screen.id, let first = sketch.marks.first?.points.first else { return }
        sketch.finishing = true
        defer { sketch.finishing = false }
        let frame = screen.frame
        let described = await probe.prepare(model.screenURL(screen), size: frame) ? await probe.describe(sketch.marks, frame: frame) : nil
        let marks = sketch.marks.enumerated().map { index, mark in
            var said = mark
            let hits = described.flatMap { index < $0.hits.count ? $0.hits[index] : nil } ?? DesignMarkHits()
            said.said = DesignPins.capitalized(DesignSketch.describe(mark, hits: hits, frame: frame)).utf16Prefix(DesignSketch.maxWords)
            return said
        }
        let point = DesignPins.pagePixels(first, frame: frame)
        let element = described?.anchor?.isPage == true ? nil : described?.anchor
        let anchor = element?.rect.map { DesignPins.anchor(point: point, rect: $0, frame: frame) }
            ?? DesignAnchor(x: min(100, first.x), y: first.y, elementX: 0.5, elementY: 0.5)
        // The sketch stays until the comment is saved: Cancel in the box goes back to it, marks and all.
        draft = DesignDraft(screenId: id, step: "", point: point, pick: DesignPick(element, anchor: anchor), marks: marks, pointOnly: element == nil)
    }

    private func export(print: Bool) {
        guard let screen else { return }
        Task {
            do {
                sharing = SharedFile(url: try await DesignExport.file(model.api, designId: model.id, screen: screen, print: print))
            } catch {
                notice = BBClient.describe(error, server: model.api.baseURL)
            }
        }
    }
}

/// A sketch being drawn on the shown still.
struct DesignSketchDraft: Equatable {
    var on = false
    var tool: DesignMark.Kind = .pen
    var marks: [DesignMark] = []
    /// The mark under the finger.
    var drawing: DesignMark?
    /// Where the text tool was tapped, while its words are asked for.
    var writingAt: DesignPoint?
    var words = ""
    var finishing = false
}

/// The sketch's tools under the still: pen, arrow, box and text, Undo and Clear.
private struct DesignSketchBar: View {
    @Binding var sketch: DesignSketchDraft

    var body: some View {
        HStack(spacing: 12) {
            Picker("Tool", selection: $sketch.tool) {
                ForEach(DesignMark.Kind.allCases, id: \.self) { tool in
                    Image(systemName: Self.symbol(tool)).accessibilityLabel(Self.name(tool)).tag(tool)
                }
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("designSketchTool")
            Button { _ = sketch.marks.popLast() } label: { Image(systemName: "arrow.uturn.backward").frame(width: 36, height: 36) }
                .disabled(sketch.marks.isEmpty)
                .accessibilityLabel("Undo")
                .accessibilityIdentifier("designSketchUndo")
            Button(role: .destructive) { sketch.marks = [] } label: { Image(systemName: "trash").frame(width: 36, height: 36) }
                .disabled(sketch.marks.isEmpty)
                .accessibilityLabel("Clear")
                .accessibilityIdentifier("designSketchClear")
        }
        .overlay(alignment: .top) {
            Text(hint).font(.caption).foregroundStyle(.secondary).offset(y: -28).allowsHitTesting(false)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(.bar)
    }

    private var hint: String {
        if sketch.finishing { return "Reading the screen…" }
        if !sketch.marks.isEmpty { return DesignSketch.summary(sketch.marks) }
        return sketch.tool == .text ? "Tap where the words go · two fingers to pan" : "Draw with a finger · two fingers to pan and zoom"
    }

    static func symbol(_ tool: DesignMark.Kind) -> String {
        switch tool {
        case .pen: "pencil.tip"
        case .arrow: "arrow.up.right"
        case .rect: "rectangle"
        case .text: "textformat"
        }
    }

    static func name(_ tool: DesignMark.Kind) -> String {
        switch tool {
        case .pen: "Pen"
        case .arrow: "Arrow"
        case .rect: "Box"
        case .text: "Text"
        }
    }
}

extension DesignPick: Identifiable {
    public var id: String { selector }
}

extension BBClient {
    /// Saves a text edit; what to tell the user when Studio couldn't, nil when it saved.
    func editDesignTextReason(_ designId: String, screenId: String, before: String, after: String) async -> String? {
        do {
            switch try await editDesignText(designId, screenId: screenId, before: before, after: after) {
            case nil: return nil
            case "ambiguous": return "That text appears more than once in the screen; comment on it instead."
            case "markup": return "That text has formatting the phone can't change; comment on it instead."
            default: return "The screen changed meanwhile; try again."
            }
        } catch {
            return BBClient.describe(error, server: baseURL)
        }
    }
}

/// One screen in the player: its still with its pins and marks, or the live page in the current mode with its pins.
private struct DesignPlayerPage: View {
    @ObservedObject var model: DesignModel
    let screen: DesignScreen
    let mode: DesignMode
    let step: String
    @Binding var active: String?
    /// The comments pinned on the still.
    let pins: [DesignComment]
    let rects: [String: CGRect?]
    let draft: DesignDraft?
    let sketch: [DesignMark]
    let sketching: Bool
    let event: (DesignFrameEvent) -> Void
    /// A tap on the still plays the prototype.
    let play: () -> Void
    let zoomed: (Bool) -> Void
    /// The page on show; the neighbours a lazy stack keeps ready are off screen.
    let shown: Bool
    let longPress: ((CGPoint) -> Void)?
    let stroke: (DesignStroke) -> Void
    let sketchTap: (CGPoint) -> Void
    /// Told once the still is drawn.
    let ready: () -> Void
    @State private var geometry = DesignStillGeometry()

    var body: some View {
        if mode == .view {
            DesignStill(url: model.screenURL(screen), size: screen.frame, play: play, zoomed: zoomed,
                        identifier: shown ? "designStill" : "designStill-\(screen.id ?? "")",
                        geometry: { geometry = $0 }, longPress: longPress, sketching: sketching, stroke: stroke, sketchTap: sketchTap)
                .overlay {
                    DesignPinLayer(model: model, geometry: geometry, frame: screen.frame, comments: pins, rects: rects, active: $active,
                                   draft: draft, nextPin: model.design?.nextPinNumber ?? 1, sketch: sketch, sketching: sketching)
                }
                .onChange(of: geometry.ready) { _, ready in if ready { self.ready() } }
        } else {
            DesignLiveFrame(url: model.screenURL(screen, step: step), pageWidth: screen.size.width, frame: screen.frame,
                            mode: mode, pins: livePins, event: event)
                .id(step)
        }
    }

    private var livePins: [DesignPin] {
        model.openComments.filter { $0.screenId == screen.id && ($0.step.isEmpty || $0.step == step) }.map {
            DesignPin(id: $0.id, n: $0.number, selector: $0.selector, sent: $0.sent, active: $0.id == active)
        }
    }
}

/// The modes, the deck's Previous and Next, and the screen's place in its round.
private struct DesignPlayerBar: View {
    @Binding var mode: DesignMode
    @Binding var step: String
    let steps: [Studio.DesignsGetDesignOutputDesignRoundsItemScreensItemStepsItem]
    let screens: [String]
    @Binding var screenId: String

    private var stepIds: [String] { [""] + steps.compactMap(\.id) }
    private var stepIndex: Int { stepIds.firstIndex(of: step) ?? 0 }

    var body: some View {
        VStack(spacing: 8) {
            if !steps.isEmpty { stepper }
            HStack(spacing: 8) {
                Picker("Mode", selection: $mode) {
                    ForEach(DesignMode.allCases) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented)
                .accessibilityIdentifier("designMode")
                if screens.count > 1 {
                    Text("\((screens.firstIndex(of: screenId) ?? 0) + 1)/\(screens.count)")
                        .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                        .accessibilityLabel("Screen \((screens.firstIndex(of: screenId) ?? 0) + 1) of \(screens.count)")
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(.bar)
    }

    /// A deck's steps: Previous, the step's name, Next; stepping plays it.
    private var stepper: some View {
        HStack {
            Button { move(-1) } label: { Image(systemName: "chevron.backward").frame(width: 44, height: 44) }
                .disabled(stepIndex == 0)
                .accessibilityLabel("Previous step")
            Spacer()
            Text(stepIndex == 0 ? "Beginning" : steps[stepIndex - 1].label ?? steps[stepIndex - 1].id ?? "")
                .font(.subheadline).lineLimit(1)
            Spacer()
            Button { move(1) } label: { Image(systemName: "chevron.forward").frame(width: 44, height: 44) }
                .disabled(stepIndex == stepIds.count - 1)
                .accessibilityLabel("Next step")
        }
        .accessibilityIdentifier("designSteps")
    }

    private func move(_ by: Int) {
        step = stepIds[min(max(0, stepIndex + by), stepIds.count - 1)]
        if mode == .view { mode = .play }
    }
}

/// The new comment's box: what it's on (the element under the spot, once the
/// screen says), a sketch's marks in words, the note, and Save or Send to Agent.
private struct DesignCommentComposer: View {
    @ObservedObject var model: DesignModel
    let draft: DesignDraft
    /// The number the new pin gets.
    let number: Int
    let done: (String?) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var posting = false
    @State private var error: String?
    @State private var dictating = false
    @FocusState private var focused: Bool

    private var note: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var sketch: Bool { !draft.marks.isEmpty }
    private var ready: Bool { draft.pick != nil && (sketch || !note.isEmpty) && !posting }

    var body: some View {
        NavigationStack {
            List {
                if let error { Text(error).font(.footnote).foregroundStyle(.red) }
                Section {
                    HStack(alignment: .bottom) {
                        TextField(sketch ? "Add a note (optional)" : "Comment", text: $text, axis: .vertical)
                            .lineLimit(2...8)
                            .focused($focused)
                            .accessibilityIdentifier("designCommentField")
                        Button { dictating = true } label: { Image(systemName: "mic") }
                            .buttonStyle(.borderless)
                            .accessibilityLabel("Dictate")
                    }
                } header: {
                    header.textCase(nil)
                }
                if sketch {
                    Section("Marks") {
                        ForEach(Array(draft.marks.enumerated()), id: \.offset) { index, mark in
                            Text("\(index + 1). \(DesignSketch.words(mark, frame: model.design?.screen(draft.screenId)?.frame))")
                                .font(.footnote)
                        }
                    }
                }
                Section {
                    Button { Task { await post(send: true) } } label: { Label("Send to Agent", systemImage: "paperplane") }
                        .disabled(!ready || model.design?.threadId == nil)
                        .accessibilityIdentifier("designCommentSend")
                } footer: {
                    if model.design?.threadId == nil { Text("This design has no conversation to send to; Save keeps the comment.") }
                }
            }
            .navigationTitle(sketch ? "Save Sketch" : "New Comment")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await post(send: false) } }.disabled(!ready)
                        .accessibilityIdentifier("designCommentSave")
                }
            }
            .task { focused = true }
            .sheet(isPresented: $dictating) {
                DictationView(threadId: nil, autoStart: true, insertLabel: ("Insert", "text.insert")) { spoken in
                    text = text.isEmpty ? spoken : text + " " + spoken
                    focused = true
                }
            }
        }
        .presentationDetents([.medium, .large])
        .interactiveDismissDisabled(!text.isEmpty)
    }

    /// "Pin 4 on the "Reply" button in 1a", or while the screen is asked, a spinner.
    @ViewBuilder private var header: some View {
        if let pick = draft.pick {
            let on = draft.pointOnly ? "a spot" : pick.phrase
            Text("Pin \(number) on \(on) in \(draft.screenId)")
                .accessibilityIdentifier("designCommentTarget")
        } else {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text("Pin \(number) on \(draft.screenId) · finding what's here…")
            }
        }
    }

    private func post(send: Bool) async {
        guard let pick = draft.pick else { return }
        posting = true
        defer { posting = false }
        let failure = await model.run {
            try await $0.addDesignComment(model.id, screenId: draft.screenId, step: draft.step, pick: pick, body: note, marks: draft.marks, send: send)
        }
        if let failure {
            error = failure
        } else {
            done(send ? "Sent to the agent." : sketch ? "Sketch saved." : "Comment saved.")
            dismiss()
        }
    }
}

/// A short note over the player that goes by itself.
struct DesignNotice: View {
    @Binding var notice: String?

    var body: some View {
        if let notice {
            Text(notice).font(.footnote).lineLimit(3).padding(.horizontal, 12).padding(.vertical, 6)
                .background(.regularMaterial, in: .capsule).padding(.top, 4).padding(.horizontal)
                .onTapGesture { self.notice = nil }
                .task(id: notice) {
                    try? await Task.sleep(for: .seconds(4))
                    self.notice = nil
                }
                .accessibilityIdentifier("designNotice")
        }
    }
}
