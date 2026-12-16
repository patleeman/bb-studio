import AVFoundation
import Combine
import SwiftUI

/// The composer's mic. Tap it to dictate inline: what you say streams into
/// the draft, and a second tap (or ✓) finishes it there, to edit and send.
/// Hold it to talk; let go to send. Slide left before letting go to cancel,
/// which deletes the recording. The Action button starts the same recording
/// hands-free, and the next press or a tap on the mic sends it.
@MainActor
final class HoldToTalk: ObservableObject {
    enum State: Equatable, Hashable { case idle, recording, cancelling, handsFree, dictating, sending }

    @Published private(set) var state: State = .idle
    @Published private(set) var startedAt: Date?
    /// The mic's level, read by the meters on the voice clock; not published, so views don't redraw ten times a second.
    private(set) var level: Float = 0
    @Published var error: String?
    /// What Talk has heard so far, while dictating inline.
    @Published private(set) var heard = ""
    /// This talk streams into the draft (an inline dictation) instead of covering the field.
    @Published private(set) var inline = false
    /// The last talk ended with Cancel (or ✕): the draft goes back to what was typed.
    @Published private(set) var cancelled = false
    /// An inline dictation's words, for the draft; it isn't sent.
    var insert: (String) -> Void = { _ in }
    /// Where this talk's words go when it finishes.
    private var delivery: (String) -> Void = { _ in }

    private var recorder = TalkRecorder(client: AppModel.shared.client)
    private var recorderServerURL = AppModel.shared.client.baseURL
    private var starting: Task<Void, Never>?
    private var watching: UUID?
    private var interruptions: AnyCancellable?
    /// Set once the recorder's start has returned, so a stale failure isn't mistaken for this one.
    private var startReturned = false
    private let threadId: String?
    /// Sends the transcript; the thread puts it back in the field if that fails.
    var send: (String) -> Void = { _ in }

    init(threadId: String?) {
        self.threadId = threadId
        // A call or Siri takes the microphone: stop without sending, as the system won't give it back on release.
        interruptions = NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] note in
                let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt)
                    .flatMap(AVAudioSession.InterruptionType.init(rawValue:))
                if type == .began { MainActor.assumeIsolated { self?.cancel() } }
            }
    }

    deinit {
        starting?.cancel()
        if let token = watching {
            Task { @MainActor in VoiceClock.shared.unsubscribe(token) }
        }
    }

    var isActive: Bool { state != .idle && state != .sending }

    /// A tap on the mic: dictate inline, into the draft.
    func startDictation() {
        start(.dictating)
    }

    func press(handsFree: Bool = false) {
        start(handsFree ? .handsFree : .recording)
    }

    private func start(_ mode: State) {
        guard state == .idle else { return }
        let client = AppModel.shared.client
        if recorderServerURL != client.baseURL {
            recorder = TalkRecorder(client: client)
            recorderServerURL = client.baseURL
        }
        state = mode
        error = nil
        cancelled = false
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        startReturned = false
        heard = ""
        let streams = Self.streams(mode)
        inline = streams
        let send = send, insert = insert
        delivery = Self.delivery(for: mode) == .insert ? { insert($0) } : { send($0) }
        starting = Task { [weak self] in
            guard let self else { return }
            // An inline dictation cuts short segments, so its words show up while you talk.
            await recorder.start(kind: "dictation", threadId: threadId, policy: streams ? .voice : .talk)
            startReturned = true
        }
        ticks = 0
        if let watching { VoiceClock.shared.unsubscribe(watching) }
        // The app's one voice clock, not a loop of its own; it pauses while the app is inactive.
        watching = VoiceClock.shared.subscribe { [weak self] in self?.tick(streaming: streams) }
    }

    private var ticks = 0

    private func tick(streaming: Bool) {
        guard isActive else {
            if let watching { VoiceClock.shared.unsubscribe(watching) }
            watching = nil
            return
        }
        #if DEBUG
        if qaPinned {
            level = Self.qaWave(ticks)
            ticks += 1
            return
        }
        #endif
        if startedAt != recorder.startedAt { startedAt = recorder.startedAt }
        level = recorder.level
        ticks += 1
        // About once a second: an inline dictation's segments are cut every few seconds.
        if streaming, ticks % 10 == 0 {
            Task { [weak self] in
                guard let self else { return }
                await self.recorder.refreshTranscript()
                if self.isActive { self.heard = self.recorder.transcript }
            }
        }
        // No microphone (permission, storage, the session): say so now, not when the hand lets go.
        if startReturned, case .failed(let message) = recorder.phase {
            error = message
            cancel()
        }
    }

    #if DEBUG
    /// `-qaDictation listening`: a talk caught mid-way, with no recorder, for screenshots.
    private var qaPinned = false

    func qaPretend(_ mode: State, seconds: TimeInterval = 22) {
        state = mode
        inline = Self.streams(mode)
        startedAt = Date(timeIntervalSinceNow: -seconds)
        qaPinned = true
        level = Self.qaWave(0)
        watching = VoiceClock.shared.subscribe { [weak self] in self?.tick(streaming: false) }
    }

    /// A speech-like level that rises and falls, for the meters in screenshots.
    static func qaWave(_ tick: Int) -> Float {
        let t = Double(tick)
        return Float(0.45 + 0.3 * sin(t * 0.9) * cos(t * 0.37))
    }
    #endif

    /// While holding: past this far left, letting go cancels.
    func drag(_ translation: CGSize) {
        guard state == .recording || state == .cancelling else { return }
        let next: State = translation.width < -60 ? .cancelling : .recording
        if next != state {
            state = next
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        }
    }

    func release() {
        guard isActive else { return }
        if state == .cancelling { return cancel() }
        state = .sending
        let started = starting
        Task { [weak self] in
            await started?.value
            guard let self else { return }
            defer { self.stop() }
            guard self.recorder.phase == .recording else {
                if case .failed(let message) = self.recorder.phase { self.error = message }
                await self.recorder.discard()
                return
            }
            let spoken = (await self.recorder.finish() ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if case .failed(let message) = self.recorder.phase { self.error = message; return }
            guard !spoken.isEmpty else { return }
            self.delivery(spoken)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        }
    }

    /// Stops without sending and deletes the recording: its audio stays off
    /// the phone and off Talk. Dictation still keeps its own.
    func cancel() {
        guard isActive else { return }
        cancelled = true
        state = .sending
        let started = starting
        Task { [weak self] in
            guard let self else { return }
            // A start still in flight sees the discard and throws away what it made.
            if started != nil { await self.recorder.discard() }
            await started?.value
            await self.recorder.discard()
            self.stop()
        }
    }

    enum Delivery: Equatable { case send, insert }

    /// Where a talk's words go: an inline dictation's into the draft; a hold's are sent.
    static func delivery(for mode: State) -> Delivery {
        mode == .dictating ? .insert : .send
    }

    /// Whether a talk streams into the draft, in short segments: inline
    /// dictations only. A plain hold covers the field.
    static func streams(_ mode: State) -> Bool {
        mode == .dictating
    }

    enum TapAction: Equatable { case dictate, finish, none }

    /// A tap on the mic: start dictating inline, or finish the dictation or
    /// hands-free talk under way. Nothing while words are still landing.
    static func tapAction(for state: State) -> TapAction {
        switch state {
        case .idle: .dictate
        case .handsFree, .dictating: .finish
        case .recording, .cancelling, .sending: .none
        }
    }

    func tap() {
        switch Self.tapAction(for: state) {
        case .finish: release()
        case .dictate: startDictation()
        case .none: break
        }
    }

    /// Leaving the thread or the app, or a sheet over it: an inline dictation
    /// finishes into the draft (it isn't sent), so no words
    /// are lost; a talk ends unsent and deleted, as before.
    func end() {
        guard isActive else { return }
        if state == .dictating {
            let insert = insert
            delivery = { insert($0) }
            release()
        } else {
            cancel()
        }
    }

    /// The hold ended without `onEnded` (the system cancelled the gesture):
    /// stop unsent, so the mic doesn't stay stuck recording.
    /// Checked a turn later: SwiftUI may reset the gesture state before
    /// `onEnded` runs, and a normal release must reach `release()` first.
    func holdLost() {
        Task { @MainActor [weak self] in
            guard let self, state == .recording || state == .cancelling else { return }
            cancel()
        }
    }

    /// The Action button: start hands-free, or send what it started.
    func toggleHandsFree() {
        if isActive { release() } else if state == .idle { press(handsFree: true) }
    }

    private func stop() {
        if let watching { VoiceClock.shared.unsubscribe(watching) }
        watching = nil
        #if DEBUG
        qaPinned = false
        #endif
        state = .idle
        startedAt = nil
        level = 0
        heard = ""
        inline = false
    }
}

/// No hidden recording: leaving the thread or the app, or a sheet opening over
/// it, ends a talk unsent, and finishes an inline dictation into the draft.
struct TalkLifecycle: ViewModifier {
    @ObservedObject var talk: HoldToTalk
    @EnvironmentObject private var app: AppModel
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content
            .onDisappear { talk.end() }
            .onChange(of: scenePhase) { _, phase in if phase == .background { talk.end() } }
            .onReceive(Router.shared.$sheet.map { $0?.id }.removeDuplicates()) { id in if id != nil { talk.end() } }
    }
}

/// An inline talk's words in the draft: what was typed stays, and what you say
/// streams in after it as Talk transcribes. Cancel puts back what was typed;
/// anything else leaves the words in.
struct TalkDraft: ViewModifier {
    @ObservedObject var talk: HoldToTalk
    @Binding var draft: String
    /// What was typed before the talk; nil when none is streaming.
    @Binding var typed: String?

    func body(content: Content) -> some View {
        content
            .onChange(of: talk.state) { _, state in
                if talk.isActive, talk.inline, typed == nil {
                    typed = draft
                } else if state == .idle, let before = typed {
                    typed = nil
                    if talk.cancelled { draft = before }
                }
            }
            .onChange(of: talk.heard) { _, heard in
                guard let typed, !heard.isEmpty else { return }
                draft = Self.join(typed: typed, heard: heard)
            }
    }

    /// The finished transcript, after what was typed: it replaces the streamed words.
    static func finished(_ text: String, typed: inout String?, draft: String) -> String {
        let before = typed ?? draft
        typed = nil
        return join(typed: before, heard: text)
    }

    /// What was typed, then what was said, with one space between (desktop `joinText`).
    static func join(typed: String, heard: String) -> String {
        if heard.isEmpty { return typed }
        if typed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return heard }
        return typed.last?.isWhitespace == true ? typed + heard : typed + " " + heard
    }
}

/// The composer's mic: tap to dictate inline, hold to talk and send.
struct HoldToTalkMic: View {
    @ObservedObject var talk: HoldToTalk
    var prominent = false
    var themeTint: Color?
    /// Resets when the hold ends any way, including a cancelled gesture.
    @GestureState private var holding = false
    /// When the last hold ended, so its release doesn't also count as a tap.
    @State private var heldUntil: Date?

    var body: some View {
        Group {
            if let themeTint { tinted(themeTint) } else { icon }
        }
            // The tap on its own, beside the hold: composed with `exclusively`,
            // SwiftUI (iOS 27) never ended the tap, so the mic did nothing.
            .onTapGesture {
                // A hold's release can end a tap too; that one isn't a tap.
                if let heldUntil, Date.now.timeIntervalSince(heldUntil) < 0.5 { return }
                talk.tap()
            }
            .simultaneousGesture(hold)
            .onChange(of: holding) { _, holding in
                if !holding { heldUntil = .now; talk.holdLost() }
            }
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("composerMic")
            .accessibilityLabel(talk.state == .dictating ? "Finish dictation" : "Dictate")
            .accessibilityHint("Tap to dictate into the message. Hold to talk and send; slide left before letting go to cancel.")
            .accessibilityAction(named: "Talk and send") { talk.toggleHandsFree() }
    }

    // In parts, so each type-checks quickly (whole, it took a second).

    private var fill: Color {
        guard talk.isActive else { return prominent ? Color.primary.opacity(0.85) : .clear }
        return talk.state == .cancelling ? .gray : .red
    }

    private var tint: Color {
        if talk.isActive { return .white }
        return prominent ? Color(uiColor: .systemBackground) : .secondary
    }

    private var icon: some View {
        Image(systemName: talk.isActive || prominent ? "mic.fill" : "mic")
            .font(prominent && !talk.isActive ? .body.weight(.semibold) : .title3)
            .foregroundStyle(tint)
            .frame(width: 36, height: 36)
            .background(fill, in: .circle)
            .scaleEffect(talk.isActive ? 1.15 : 1)
            .animation(.snappy, value: talk.state)
            // A 44pt target around the 36pt circle.
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
    }

    private func tinted(_ tint: Color) -> some View {
        Image(systemName: talk.isActive ? "mic.fill" : "mic")
            .font(.title3.weight(.medium))
            .foregroundStyle(talk.isActive ? Color.white : tint)
            .frame(width: 44, height: 44)
            .background(talk.isActive ? (talk.state == .cancelling ? Color.gray : Color(red: 1, green: 0.35, blue: 0.35)) : .clear, in: .circle)
            .scaleEffect(talk.isActive ? 1.12 : 1)
            .animation(.snappy(duration: 0.2), value: talk.state)
            .contentShape(.circle)
    }

    /// Hold to talk: a quarter-second press, then the drag that can cancel.
    private var hold: some Gesture {
        LongPressGesture(minimumDuration: 0.25)
            .sequenced(before: DragGesture(minimumDistance: 0))
            .updating($holding) { value, holding, _ in
                if case .second(true, _) = value { holding = true }
            }
            .onChanged { value in
                guard case .second(true, let drag) = value else { return }
                if talk.state == .idle { talk.press() }
                if let drag { talk.drag(drag.translation) }
            }
            .onEnded { _ in talk.release() }
    }
}
