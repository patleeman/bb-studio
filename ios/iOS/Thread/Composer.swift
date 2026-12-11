import SwiftUI
import UIKit

/// The message field. A `UITextView` rather than a `TextField` so Paste takes
/// images (as attachments) as well as text. Grows to `maxLines`, or to the
/// height its container offers when that is less, then scrolls.
struct ComposerField: UIViewRepresentable {
    @Binding var text: String
    @Binding var focused: Bool
    var placeholder = "Message"
    var maxLines = 6
    /// Room on the right for a button over the field.
    var trailingInset: CGFloat = 12
    /// Told when the keyboard's dictation ends, fails, or holds a spot for a result.
    var dictation: DictationGate? = nil
    /// The width it answers an HStack's probe with (no width offered) instead
    /// of its own frame's, which fed back into the HStack and never settled.
    var probeWidth: CGFloat? = nil
    /// Shift+Tab on a hardware keyboard (New conversation: the next profile); nil leaves it to the system.
    var onShiftTab: (() -> Void)? = nil
    /// Bumped to take the keyboard again while `focused` (a menu or a layout change may have taken it).
    var focusRequest = 0
    var onPasteImages: ([UIImage]) -> Void

    static let verticalInset: CGFloat = 8

    func makeUIView(context: Context) -> PastingTextView {
        let view = PastingTextView()
        view.delegate = context.coordinator
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.backgroundColor = .clear
        view.textContainerInset = UIEdgeInsets(top: Self.verticalInset, left: 12, bottom: Self.verticalInset, right: 12)
        view.textContainer.lineFragmentPadding = 0
        view.isScrollEnabled = false
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.accessibilityLabel = placeholder
        view.accessibilityIdentifier = "composerField"
        view.placeholder.text = placeholder
        #if DEBUG
        if context.environment.threadId == BurstDemo.threadId { BurstDemo.field = view }
        #endif
        return view
    }

    func updateUIView(_ view: PastingTextView, context: Context) {
        context.coordinator.parent = self
        view.onPasteImages = onPasteImages
        view.onShiftTab = onShiftTab
        view.onDictation = { [weak dictation] event in dictation?.handle(event) }
        // "Listening…" and "Speaking…" show here, in place of a label beside the controls.
        if view.placeholder.text != placeholder {
            view.placeholder.text = placeholder
            view.accessibilityLabel = placeholder
        }
        if view.textContainerInset.right != trailingInset {
            view.textContainerInset.right = trailingInset
            view.invalidateIntrinsicContentSize()
        }
        let stale = context.coordinator.isStale(text)
        if view.text != text, !stale {
            let typing = view.isFirstResponder
            view.text = text
            view.placeholder.isHidden = !text.isEmpty
            // Replaced while typing (a restored draft, dictation): keep typing at its end.
            if typing { view.selectedRange = NSRange(location: (text as NSString).length, length: 0) }
        }
        let asked = context.coordinator.focusRequest != focusRequest
        context.coordinator.focusRequest = focusRequest
        if focused != view.isFirstResponder || (asked && focused), focused ? view.window != nil : true {
            context.coordinator.applyFocus(to: view)
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView view: PastingTextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else {
            guard let probeWidth else { return nil }
            let font = view.font ?? .preferredFont(forTextStyle: .body)
            return CGSize(width: proposal.width == 0 ? 0 : probeWidth,
                          height: font.lineHeight + view.textContainerInset.top + view.textContainerInset.bottom)
        }
        let font = view.font ?? .preferredFont(forTextStyle: .body)
        let fitting = view.fittingHeight(width: width)
        let insets = view.textContainerInset.top + view.textContainerInset.bottom
        var limit = font.lineHeight * CGFloat(maxLines) + insets
        // Short of room (the keyboard up, large text, the folded Duo): only
        // the height offered, never under a line. The stack's minimum probe
        // (height 0) learns the field can give way to one line this way. It
        // only answers: whether the text scrolls is the laid-out view's call
        // (`PastingTextView.layoutSubviews`), so a probe can't flip it.
        if let offered = proposal.height, offered.isFinite { limit = min(limit, max(offered, font.lineHeight + insets)) }
        return CGSize(width: width, height: min(fitting, limit))
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: ComposerField
        init(_ parent: ComposerField) { self.parent = parent }


        private var applyingFocus = false
        /// The last `focusRequest` seen.
        var focusRequest = 0

        /// Takes or gives up the keyboard to match `focused`, on a later
        /// pass and once the window has stopped resizing: a responder change
        /// during a fold reloads the keyboard in the middle of its own
        /// transition (crash 3). Checked again when it runs; one at a time.
        func applyFocus(to view: UITextView) {
            guard !applyingFocus else { return }
            applyingFocus = true
            ResizeSettling.shared.afterSettling { [weak self, weak view] in
                guard let self else { return }
                applyingFocus = false
                guard let view, view.window != nil else { return }
                if parent.focused, !view.isFirstResponder {
                    Breadcrumbs.shared.focus("composer-field", "take")
                    #if DEBUG
                    RenderCount.bump("composer.become")
                    ResizeSettling.shared.reloadingKeyboard()
                    #endif
                    view.becomeFirstResponder()
                } else if !parent.focused, view.isFirstResponder {
                    Breadcrumbs.shared.focus("composer-field", "give-up")
                    #if DEBUG
                    RenderCount.bump("composer.resign")
                    ResizeSettling.shared.reloadingKeyboard()
                    #endif
                    view.resignFirstResponder()
                }
            }
        }

        /// What the field last sent its binding, until the binding gives it
        /// back. The composer is hosted apart from the thread view, and can
        /// render with the text from before a keystroke first: that stale
        /// value overwrote the keystroke, or put the caret before it, so the
        /// first letter typed after opening a thread was lost or moved to the end.
        private var sent: (text: String, at: TimeInterval)?

        /// A value from before the field's own latest edit, which the binding
        /// hasn't caught up with yet (for at most a second).
        func isStale(_ incoming: String) -> Bool {
            guard let sent else { return false }
            if incoming == sent.text || ProcessInfo.processInfo.systemUptime - sent.at > 1 {
                self.sent = nil
                return false
            }
            return true
        }

        func textViewDidChange(_ view: UITextView) {
            sent = (view.text, ProcessInfo.processInfo.systemUptime)
            parent.text = view.text
            (view as? PastingTextView)?.placeholder.isHidden = !view.text.isEmpty
            parent.dictation?.handle(.edited)
        }

        func textViewDidBeginEditing(_ view: UITextView) {
            Breadcrumbs.shared.focus("composer-field", "began")
            if !parent.focused { parent.focused = true }
        }

        func textViewDidEndEditing(_ view: UITextView) {
            Breadcrumbs.shared.focus("composer-field", "ended")
            if parent.focused { parent.focused = false }
            // The keyboard's dictation ends with the field's focus.
            parent.dictation?.handle(.cancelled(.keyboard))
        }
    }
}

/// The message box, as in ChatGPT: one card with any attachments, the field
/// at full width, and a row under it with + (attach), the agent's settings,
/// dictation and `send`. With a `dictation` gate, VoiceOver hears "Listening…"
/// or "Transcribing…" beside `send` while words are on the way; the caller
/// disables `send` on `dictation.blocksSend`.
struct ComposerBar<Settings: View, Send: View>: View {
    @Binding var text: String
    @Binding var focused: Bool
    @Binding var attachments: [PendingAttachment]
    var placeholder = "Message"
    var maxLines = 6
    let dictate: () -> Void
    /// The mic: tap to dictate inline, hold to talk and send. Without it, the mic calls `dictate`.
    var talk: HoldToTalk?
    /// Opens the draft on a whole screen; shown only when set.
    var expand: (() -> Void)?
    /// No fill of its own, for a composer on glass.
    var clear = false
    var dictation: DictationGate? = nil
    /// "Expand to page": the draft into a Notes page linked to the thread. Beside the mic.
    var toPage: ComposerPageAction? = nil
    /// One row (+, the field, mic, send) while it's not focused and holds
    /// nothing; the model chip shows with the keyboard (40 pt less chat hidden).
    var compact = false
    var prominentMic = false
    var micTint: Color?
    var attaches = true
    /// While a reply runs: Stop, just before the mic and Send (a Bot conversation).
    var stop: (() -> Void)? = nil
    /// Shift+Tab in the field, on a hardware keyboard (New conversation: the next profile).
    var shiftTab: (() -> Void)? = nil
    /// Bumped to put the keyboard back in the field while it's meant to be focused.
    var focusRequest = 0
    /// "Talk hands-free", first in the "+" menu (a Bot conversation).
    var handsFree: (() -> Void)? = nil
    /// A row pinned at the composer's top: a Bot conversation's lasting states (`ComposerChipsRow`).
    var top: AnyView? = nil
    @ViewBuilder let settings: () -> Settings
    @ViewBuilder let send: () -> Send
    @State private var attachmentPicker = AttachmentPickerPresentation()

    private var oneRow: Bool {
        ComposerRow.isOneRow(compact: compact, focused: focused, text: text, hasAttachments: !attachments.isEmpty, hasStop: stop != nil)
    }
    private var hasText: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var empty: Bool { !hasText && attachments.isEmpty }
    private var showMic: Bool { ComposerRow.showsMic(text: text, hasAttachments: !attachments.isEmpty, hasStop: stop != nil, talkActive: talk?.isActive == true) }
    private var showSend: Bool { !empty || (!prominentMic && stop == nil) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let top { top.padding(.top, 2) }
            AttachmentStrip(items: $attachments)
                .padding([.horizontal, .top], 10)
            if compact {
                // One field in the same place either way: rebuilt in another
                // branch, its text view lost the keyboard it had just taken.
                HStack(alignment: .bottom, spacing: 2) {
                    if oneRow && attaches { AttachmentMenu(items: $attachments, symbol: "plus", tint: micTint, handsFree: handsFree, presentation: $attachmentPicker) }
                    field(top: oneRow ? 0 : 4)
                        .padding(.bottom, oneRow ? ComposerRow.lift : 0)
                        .padding(.top, oneRow ? ComposerRow.headroom : 0)
                    if oneRow { micAndSend }
                }
                .padding(.leading, oneRow ? (attaches ? 6 : 4) : 0)
                .padding(.trailing, oneRow ? 6 : 0)
                .padding(.vertical, oneRow ? 4 : 0)
                // The field gives way: the rows around it keep their height.
                .layoutPriority(-1)
            } else {
                field(top: 4).layoutPriority(-1)
            }
            if !oneRow {
                HStack(spacing: 2) {
                    if attaches { AttachmentMenu(items: $attachments, symbol: "plus", tint: micTint, handsFree: handsFree, presentation: $attachmentPicker) }
                    settings()
                    Spacer(minLength: 4)
                    if let toPage {
                        Button(action: toPage.run) {
                            Group {
                                if toPage.busy { ProgressView() } else { Image(systemName: "note.text.badge.plus").font(.title3) }
                            }
                            .frame(width: 36, height: 36)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .foregroundStyle(.secondary)
                        .disabled(toPage.disabled || toPage.busy)
                        .accessibilityLabel(toPage.label)
                        .accessibilityIdentifier("composerExpandToPage")
                        .help(toPage.label)
                    }
                    micAndSend
                }
                .padding(.horizontal, 6)
                .padding(.bottom, 6)
            }
        }
        .background(clear ? AnyShapeStyle(.clear) : AnyShapeStyle(.fill.tertiary), in: .rect(cornerRadius: 22))
        .attachmentPickers(items: $attachments, presentation: $attachmentPicker)
    }

    private func field(top: CGFloat) -> some View {
        ComposerField(
            text: $text, focused: $focused, placeholder: placeholder, maxLines: maxLines,
            trailingInset: expand == nil ? 12 : 36, dictation: dictation, probeWidth: compact ? 120 : nil, onShiftTab: shiftTab,
            focusRequest: focusRequest
        ) { images in
            // A composer that takes no attachments (an Instant chat) takes no pasted images either.
            guard attaches else { return }
            attachments += images.compactMap { PendingAttachment.image($0, name: "pasted.jpg") }
        }
        .padding(.top, top)
        .overlay {
            if let talk { TalkOverlay(talk: talk, dictation: dictation) }
        }
        .overlay(alignment: .topTrailing) {
            if let expand {
                Button(action: expand) {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.caption.weight(.semibold))
                        .frame(width: 36, height: 32)
                }
                .foregroundStyle(.secondary)
                .accessibilityLabel("Expand")
            }
        }
    }

    @ViewBuilder private var micAndSend: some View {
        if let stop {
            Button(action: stop) {
                Image(systemName: "stop.fill").font(.footnote.weight(.bold))
                    .frame(width: 34, height: 34)
                    .background(.fill.secondary, in: .circle)
                    .frame(width: ComposerRow.button, height: ComposerRow.button)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Stop")
            .accessibilityIdentifier("composerStop")
        }
        if showMic {
            if let talk {
                HoldToTalkMic(talk: talk, prominent: prominentMic && empty && micTint == nil, themeTint: micTint)
            } else {
                Button(action: dictate) {
                    Image(systemName: "mic").font(.title3).frame(width: 36, height: 36)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .foregroundStyle(.secondary)
                .accessibilityLabel("Dictate")
                .accessibilityIdentifier("composerMic")
            }
        }
        if let dictation { DictationSendStatus(gate: dictation) }
        if showSend { send().frame(minWidth: ComposerRow.button, minHeight: ComposerRow.button) }
    }
}

enum ComposerRow {
    static let button: CGFloat = 44
    static var lift: CGFloat {
        max(0, (button / 2 - ComposerField.verticalInset - UIFont.preferredFont(forTextStyle: .body).lineHeight / 2).rounded())
    }
    static var headroom: CGFloat {
        max(0, button - lift - 2 * ComposerField.verticalInset - UIFont.preferredFont(forTextStyle: .body).lineHeight)
    }

    /// One-row compact layout is used only when idle and empty: no focus, no text, no attachments, and not running.
    static func isOneRow(compact: Bool, focused: Bool, text: String, hasAttachments: Bool, hasStop: Bool) -> Bool {
        compact && !hasAttachments && !focused && text.isEmpty && !hasStop
    }

    /// Hides the Mic while typing (or when attachments + Stop already occupy both right-side slots), keeping HoldToTalk active if in progress.
    static func showsMic(text: String, hasAttachments: Bool = false, hasStop: Bool = false, talkActive: Bool = false) -> Bool {
        if talkActive { return true }
        let hasText = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if hasText { return false }
        return !(hasAttachments && hasStop)
    }
}

/// The composer's "Expand to page" button.
struct ComposerPageAction {
    var label: String
    var busy = false
    var disabled = false
    var run: () -> Void
}

/// Tells the dictation gate what a talk is doing, so Send waits for its words.
/// Every talk's status shows over the composer, in the one indicator spot
/// (`TalkIndicator`), never inside the field.
private struct TalkOverlay: View {
    @ObservedObject var talk: HoldToTalk
    /// Holds Send while a talk records or transcribes.
    let dictation: DictationGate?

    var body: some View {
        Color.clear
            .allowsHitTesting(false)
            .onChange(of: talk.state) { _, state in dictation?.handle(DictationState.talk(state)) }
    }
}

/// The composer's agent button: a gauge and the model (with its reasoning level), as ChatGPT shows its own.
struct ComposerSettingsLabel: View {
    let title: String?

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: "gauge.with.dots.needle.67percent")
            if let title, !title.isEmpty { Text(title).lineLimit(1) }
        }
        .font(.subheadline)
        // Grey, not the button's tint.
        .foregroundStyle(Color(uiColor: .secondaryLabel))
        .padding(.horizontal, 8)
        .frame(height: 36)
        .contentShape(.rect)
    }
}

final class PastingTextView: UITextView {
    var onPasteImages: (([UIImage]) -> Void)?
    /// Shift+Tab, taken before the system's focus moves on it (`pressesBegan`).
    var onShiftTab: (() -> Void)?
    var onDictation: ((DictationState.Event) -> Void)?
    let placeholder = UILabel()

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        placeholder.font = .preferredFont(forTextStyle: .body)
        placeholder.adjustsFontForContentSizeCategory = true
        placeholder.textColor = .placeholderText
        placeholder.translatesAutoresizingMaskIntoConstraints = false
        addSubview(placeholder)
        NSLayoutConstraint.activate([
            placeholder.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12),
            placeholder.topAnchor.constraint(equalTo: topAnchor, constant: 8),
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    /// The height the text needs at a width, measured once per text, width, size and insets.
    func fittingHeight(width: CGFloat) -> CGFloat {
        let key = Fit(text: text, width: width, pointSize: font?.pointSize ?? 0, insets: textContainerInset)
        if let fit, fit.key == key { return fit.height }
        let height = sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        fit = (key, height)
        return height
    }

    private struct Fit: Equatable {
        var text: String
        var width: CGFloat
        var pointSize: CGFloat
        var insets: UIEdgeInsets
    }
    private var fit: (key: Fit, height: CGFloat)?

    /// Scrolls only when the text is taller than the height it was laid out
    /// at: decided here, once a layout pass has settled the frame, and not
    /// in SwiftUI's size probes, whose proposals (a stack's minimum is 0)
    /// aren't the frame it gets.
    override func layoutSubviews() {
        super.layoutSubviews()
        #if DEBUG
        RenderCount.bump("composer.field.layout")
        #endif
        guard bounds.width > 0, bounds.height > 0 else { return }
        let scrolls = fittingHeight(width: bounds.width) > bounds.height + 1
        if isScrollEnabled != scrolls { isScrollEnabled = scrolls }
    }

    /// Shift+Tab: the next profile (New conversation), never a tab typed or
    /// a focus move. The press is taken here, before the text view or the
    /// focus system acts on it, and the field keeps the keyboard.
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let (shiftTab, rest) = splitShiftTab(presses)
        if onShiftTab != nil, !shiftTab.isEmpty {
            shiftTabPressed()
            if !rest.isEmpty { super.pressesBegan(rest, with: event) }
            return
        }
        super.pressesBegan(presses, with: event)
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let (shiftTab, rest) = splitShiftTab(presses)
        if onShiftTab != nil, !shiftTab.isEmpty {
            if !rest.isEmpty { super.pressesEnded(rest, with: event) }
            return
        }
        super.pressesEnded(presses, with: event)
    }

    /// Shift+Tab: the profile switches, and the field keeps the keyboard.
    private func shiftTabPressed() {
        onShiftTab?()
        DispatchQueue.main.async { [weak self] in
            guard let self, window != nil, !isFirstResponder else { return }
            becomeFirstResponder()
        }
    }

    /// The Tab press with Shift held, apart from the others: a set can carry
    /// Shift's own press with it, in any order.
    private func splitShiftTab(_ presses: Set<UIPress>) -> (Set<UIPress>, Set<UIPress>) {
        let shiftTab = presses.filter { $0.key?.keyCode == .keyboardTab && $0.key?.modifierFlags.contains(.shift) == true }
        return (shiftTab, presses.subtracting(shiftTab))
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)), UIPasteboard.general.hasImages { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    /// Images become attachments; any text on the pasteboard is pasted as usual.
    override func paste(_ sender: Any?) {
        let board = UIPasteboard.general
        if board.hasImages, let images = board.images, !images.isEmpty {
            onPasteImages?(images)
            if board.hasStrings, board.string?.hasPrefix("http") == false { super.paste(sender) }
            return
        }
        super.paste(sender)
    }

    // The keyboard's dictation, through UITextInput's optional methods.
    // UITextView doesn't implement these two, so there is no `super` to call.

    override func dictationRecordingDidEnd() { onDictation?(.transcribing(.keyboard)) }

    override func dictationRecognitionFailed() { onDictation?(.failed(.keyboard)) }

    // It does implement the placeholder for a result still on its way.

    override var insertDictationResultPlaceholder: Any {
        let placeholder = super.insertDictationResultPlaceholder
        onDictation?(.placeholderAdded)
        return placeholder
    }

    override func removeDictationResultPlaceholder(_ placeholder: Any, willInsertResult: Bool) {
        super.removeDictationResultPlaceholder(placeholder, willInsertResult: willInsertResult)
        onDictation?(.placeholderRemoved)
    }
}

extension Look {
    /// The mic's and "+"'s tint in a Bot conversation: the Bot's presence colour.
    var micTint: Color { Color(lookHex: tokens.presence.palette.first ?? tokens.accent) }
}
