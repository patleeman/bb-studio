import SwiftUI
import UIKit

/// Selecting a message's text in place, as in Messages or Safari.
///
/// Rows draw their text with SwiftUI `Text`, which can't select part of
/// itself. A double tap on a message's text, or Select Text in its menu,
/// switches that one message into selection: its runs of text (paragraphs,
/// headings, lists, plain quotes) draw as read-only `MessageTextView`s with
/// the same rendered text, the tapped word (or all of it) selected, handles
/// and the system edit menu. Cards, code blocks, tables and images stay as
/// they are, with their state: `MarkdownText` keeps one view structure in
/// both modes, and only its text runs swap.
///
/// One selection at a time, app-wide (`active`), and every way out goes
/// through `finish()`, which hands the message back to `Text`:
/// - the selection is cleared (a tap in the text) or the text view resigns
///   (a tap elsewhere, the window ending editing);
/// - the reader drags the transcript, or rows appended at its end move it
///   (`TranscriptController.rowsWillMove`);
/// - the message's text changes (streaming), or its row leaves the screen;
/// - nothing could be selected: no run under the double tap, an empty run,
///   or the text view refused first responder;
/// - another message starts selecting.
@MainActor
final class MessageTextSelection {
    /// The coordinate space the start point and the runs' frames share.
    nonisolated static let space = "messageTextSelection"

    private(set) static weak var active: MessageTextSelection?
    static var isActive: Bool { active != nil }

    struct Actions {
        /// The message's markdown, without directive lines: Copy as Markdown.
        var markdown: String
        var quote: (String) -> Void
        var reactionItems: [String]
        /// A reaction drafted with the selected text quoted.
        var react: (_ reaction: String, _ excerpt: String) -> Void
    }

    let rowId: String
    /// In `space`; nil selects the first run's whole text.
    let start: CGPoint?
    let actions: Actions
    private let end: (MessageTextSelection) -> Void
    private var views: [Weak] = []
    private var claimed = false
    private(set) var ended = false
    /// Removed in `finish()`, or here at the end if it never ran.
    nonisolated(unsafe) private var observer: NSObjectProtocol?

    init(rowId: String, start: CGPoint?, actions: Actions, end: @escaping (MessageTextSelection) -> Void) {
        self.rowId = rowId
        self.start = start
        self.actions = actions
        self.end = end
        Self.active?.finish()
        Self.active = self
        // Posted from inside a SwiftUI update (the transcript's rows going in):
        // ended on the next turn, where the message's state can change.
        observer = NotificationCenter.default.addObserver(forName: TranscriptController.rowsWillMove, object: nil, queue: .main) { [weak self] _ in
            DispatchQueue.main.async { self?.finish() }
        }
        // No run took the start in time (a double tap beside every run): nothing to select.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            if self?.claimed == false { self?.finish() }
        }
    }

    deinit {
        if let observer { NotificationCenter.default.removeObserver(observer) }
    }

    private struct Weak { weak var view: MessageTextView? }

    func register(_ view: MessageTextView) {
        views.removeAll { $0.view == nil }
        views.append(Weak(view: view))
    }

    /// Whether this run takes the start: the one under the point, or the first.
    func claims(frame: CGRect, first: Bool) -> Bool {
        guard !claimed, !ended else { return false }
        let takes = start.map { frame.insetBy(dx: -4, dy: -4).contains($0) } ?? first
        if takes { claimed = true }
        return takes
    }

    /// A run lost its selection: done, unless another run of this message has one.
    func runDeselected() {
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.ended else { return }
            if !self.views.contains(where: { $0.view?.holdsSelection == true }) { self.finish() }
        }
    }

    func finish() {
        guard !ended else { return }
        ended = true
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        if Self.active === self { Self.active = nil }
        for box in views { box.view?.endSelection() }
        end(self)
    }
}

extension EnvironmentValues {
    /// Set on a message whose text is being selected: its `MarkdownText` draws selectable runs.
    @Entry var messageTextSelection: MessageTextSelection?
}

/// A message's text: a double tap starts selecting it; the long-press menu
/// has the message's actions while it isn't selected. One modifier chain in
/// both modes, so the message's views keep their identity and state (an
/// expanded long message stays expanded).
/// The message's text changing (streaming) or its row leaving the screen ends it.
struct MessageTextSelecting<Menu: View>: ViewModifier {
    let selection: MessageTextSelection?
    let text: String
    let start: (CGPoint) -> Void
    @ViewBuilder let menu: () -> Menu

    func body(content: Content) -> some View {
        let selecting = selection != nil
        content
            .environment(\.messageTextSelection, selection)
            .coordinateSpace(.named(MessageTextSelection.space))
            .simultaneousGesture(
                SpatialTapGesture(count: 2, coordinateSpace: .named(MessageTextSelection.space))
                    .onEnded { if !selecting { start($0.location) } },
                including: selecting ? .subviews : .all)
            .contextMenu {
                if !selecting { menu() }
            }
            .onChange(of: text) { _, _ in selection?.finish() }
            .onDisappear { selection?.finish() }
    }
}

/// A message's markdown in runs: consecutive text blocks are one run (one
/// text view when selected, so a selection crosses them); anything else is
/// a block of its own.
enum MarkdownSegment {
    case text([MarkdownBlock])
    case block(MarkdownBlock)

    var isText: Bool { if case .text = self { true } else { false } }

    static func split(_ blocks: [MarkdownBlock]) -> [Self] {
        var segments: [Self] = []
        var run: [MarkdownBlock] = []
        for block in blocks {
            if MarkdownAttributed.isText(block) {
                run.append(block)
            } else {
                if !run.isEmpty { segments.append(.text(run)) }
                run = []
                segments.append(.block(block))
            }
        }
        if !run.isEmpty { segments.append(.text(run)) }
        return segments
    }
}

/// The rendered text of markdown blocks for a text view, laid out as
/// `MarkdownText` draws them: the same fonts, list markers and spacing.
enum MarkdownAttributed {
    /// Drawn as text: headings, paragraphs, lists, and quotes of those.
    static func isText(_ block: MarkdownBlock) -> Bool {
        switch block {
        case .heading, .paragraph, .list: true
        case .quote(let text): MarkdownBlock.parse(text).allSatisfy(isText)
        default: false
        }
    }

    /// A message as it reads, for Copy: text as drawn, code as is, table
    /// rows tab-separated, quotes of anything; cards and images left out.
    static func plainText(_ source: String) -> String {
        MarkdownSegment.split(MarkdownBlock.parse(source)).compactMap { segment -> String? in
            switch segment {
            case .text(let blocks): string(blocks).string
            case .block(.code(_, let code)): code
            case .block(.quote(let text)): plainText(text)
            case .block(.table(let header, let rows)):
                ([header] + rows).map { $0.map { String(MarkdownText.inline($0).characters) }.joined(separator: "\t") }
                    .joined(separator: "\n")
            case .block: nil
            }
        }
        .filter { !$0.isEmpty }
        .joined(separator: "\n\n")
    }

    static func string(_ blocks: [MarkdownBlock], color: UIColor = .label, indent: CGFloat = 0) -> NSAttributedString {
        let out = NSMutableAttributedString()
        for (index, block) in blocks.enumerated() {
            if index > 0 { out.append(NSAttributedString(string: "\n")) }
            let start = out.length
            append(block, to: out, color: color, indent: indent)
            // `MarkdownText`'s 10-point spacing between blocks.
            if index < blocks.count - 1 { spaceAfter(out, from: start, 10) }
        }
        return out
    }

    private static func append(_ block: MarkdownBlock, to out: NSMutableAttributedString, color: UIColor, indent: CGFloat) {
        let body = UIFont.preferredFont(forTextStyle: .body)
        switch block {
        case .heading(let level, let text):
            let font = level == 1 ? bold(.title3) : level == 2 ? UIFont.preferredFont(forTextStyle: .headline) : bold(.subheadline)
            let style = paragraph(indent: indent)
            style.paragraphSpacingBefore = 4
            out.append(inline(MarkdownText.inline(text), font: font, color: color, style: style))
        case .paragraph(let text):
            out.append(inline(MarkdownText.inline(text), font: body, color: color, style: paragraph(indent: indent)))
        case .list(let items):
            for (index, item) in items.enumerated() {
                if index > 0 { out.append(NSAttributedString(string: "\n")) }
                let marker = marker(item.marker, level: item.level)
                let lead = indent + CGFloat(item.level) * 18
                let textStart = lead + (marker as NSString).size(withAttributes: [.font: body]).width + 6
                let style = paragraph(indent: textStart)
                style.firstLineHeadIndent = lead
                style.tabStops = [NSTextTab(textAlignment: .left, location: textStart)]
                style.paragraphSpacing = index < items.count - 1 ? 4 : 0
                let line = NSMutableAttributedString(string: marker + "\t", attributes: [
                    .font: body, .foregroundColor: UIColor.secondaryLabel, .paragraphStyle: style,
                ])
                line.append(inline(MarkdownText.inline(item.text), font: body, color: color, style: style))
                out.append(line)
            }
        case .quote(let text):
            // The bar's 3 points and the 10 beside it.
            out.append(string(MarkdownBlock.parse(text), color: .secondaryLabel, indent: indent + 13))
        default:
            break
        }
    }

    private static func marker(_ marker: MarkdownBlock.ListItem.Marker, level: Int) -> String {
        switch marker {
        case .task(let done): done ? "☑︎" : "☐"
        case .number(let number): number
        case .bullet: ["•", "◦", "▪"][level % 3]
        }
    }

    private static func paragraph(indent: CGFloat) -> NSMutableParagraphStyle {
        let style = NSMutableParagraphStyle()
        style.firstLineHeadIndent = indent
        style.headIndent = indent
        return style
    }

    /// Spacing under the last paragraph from `start` on.
    private static func spaceAfter(_ out: NSMutableAttributedString, from start: Int, _ spacing: CGFloat) {
        guard out.length > start else { return }
        let last = (out.string as NSString).paragraphRange(for: NSRange(location: out.length - 1, length: 0))
        let current = out.attribute(.paragraphStyle, at: last.location, effectiveRange: nil) as? NSParagraphStyle ?? .default
        guard let style = current.mutableCopy() as? NSMutableParagraphStyle else { return }
        style.paragraphSpacing = spacing
        out.addAttribute(.paragraphStyle, value: style, range: last)
    }

    private static func bold(_ style: UIFont.TextStyle) -> UIFont {
        let font = UIFont.preferredFont(forTextStyle: style)
        return font.fontDescriptor.withSymbolicTraits(.traitBold).map { UIFont(descriptor: $0, size: 0) } ?? font
    }

    /// Inline runs as `Text` draws them: bold, italic, code, struck and links.
    static func inline(_ text: AttributedString, font: UIFont, color: UIColor, style: NSParagraphStyle) -> NSAttributedString {
        let out = NSMutableAttributedString()
        for run in text.runs {
            let intent = run.inlinePresentationIntent ?? []
            var traits = font.fontDescriptor.symbolicTraits
            if intent.contains(.stronglyEmphasized) { traits.insert(.traitBold) }
            if intent.contains(.emphasized) { traits.insert(.traitItalic) }
            var runFont = font.fontDescriptor.withSymbolicTraits(traits).map { UIFont(descriptor: $0, size: 0) } ?? font
            if intent.contains(.code) {
                runFont = .monospacedSystemFont(ofSize: font.pointSize, weight: traits.contains(.traitBold) ? .bold : .regular)
            }
            var attributes: [NSAttributedString.Key: Any] = [.font: runFont, .foregroundColor: color, .paragraphStyle: style]
            if let link = run.link { attributes[.link] = link }
            if intent.contains(.strikethrough) { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            out.append(NSAttributedString(string: String(text[run.range].characters), attributes: attributes))
        }
        return out
    }
}

extension NSRange {
    /// This range if it lies inside a text of `length` and selects something.
    func within(_ length: Int) -> NSRange? {
        guard location != NSNotFound, self.length > 0, location >= 0, NSMaxRange(self) <= length else { return nil }
        return self
    }
}

/// One run of a selected message's text.
struct SelectableTextRun: View {
    let blocks: [MarkdownBlock]
    let selection: MessageTextSelection
    let first: Bool
    @State private var frame: CGRect?

    var body: some View {
        SelectableTextView(text: MarkdownAttributed.string(blocks), selection: selection, first: first, frame: frame)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(MessageTextSelection.space)) } action: { frame = $0 }
    }
}

private struct SelectableTextView: UIViewRepresentable {
    let text: NSAttributedString
    let selection: MessageTextSelection
    let first: Bool
    /// The run's frame in the selection's space, once laid out.
    let frame: CGRect?
    @Environment(\.openURL) private var openURL

    func makeUIView(context: Context) -> MessageTextView {
        let view = MessageTextView()
        view.attributedText = text
        view.delegate = context.coordinator
        view.selection = selection
        selection.register(view)
        return view
    }

    func updateUIView(_ view: MessageTextView, context: Context) {
        context.coordinator.parent = self
        // The message's text changing ends the selection (`MessageBubble`); until then, the new text.
        if !view.attributedText.isEqual(to: text) { view.attributedText = text }
        // Only a laid-out frame places the start.
        guard let frame, frame.width > 0, frame.height > 0, !context.coordinator.placed else { return }
        context.coordinator.placed = true
        if selection.claims(frame: frame, first: first) {
            view.startSelection(at: selection.start.map { CGPoint(x: $0.x - frame.minX, y: $0.y - frame.minY) })
        }
    }

    /// As wide as its text, up to the width offered: a short message's bubble stays short.
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: MessageTextView, context: Context) -> CGSize? {
        let limit = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? .greatestFiniteMagnitude
        let used = text.boundingRect(with: CGSize(width: limit, height: .greatestFiniteMagnitude),
                                     options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil)
        let width = min(limit, ceil(used.width) + 1)
        return CGSize(width: width, height: uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height)
    }

    static func dismantleUIView(_ view: MessageTextView, coordinator: Coordinator) {
        view.endSelection()
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: SelectableTextView
        var placed = false
        init(_ parent: SelectableTextView) { self.parent = parent }

        func textViewDidChangeSelection(_ textView: UITextView) {
            guard let view = textView as? MessageTextView else { return }
            // A run the selection moved to (not the one it started in) counts as started too.
            if textView.selectedRange.length > 0 { view.started = true }
            guard view.started, textView.selectedRange.length == 0 else { return }
            parent.selection.runDeselected()
        }

        /// Links open as they do in `Text`: through the row's `openURL`.
        func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
            guard case .link(let url) = textItem.content else { return defaultAction }
            let openURL = parent.openURL
            return UIAction { _ in openURL(url) }
        }

        /// The system's Copy, Look Up, Translate and Share, then the message's own.
        func textView(_ textView: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
            let text = (textView.text ?? "") as NSString
            guard let range = range.within(text.length) else { return UIMenu(children: suggestedActions) }
            let excerpt = text.substring(with: range)
            let selection = parent.selection
            let actions = selection.actions
            var own: [UIMenuElement] = [
                UIAction(title: "Copy as Markdown", image: UIImage(systemName: "text.document")) { _ in
                    UIPasteboard.general.string = actions.markdown
                },
                UIAction(title: "Quote", image: UIImage(systemName: "text.quote")) { _ in
                    actions.quote(excerpt)
                    selection.finish()
                },
            ]
            if !actions.reactionItems.isEmpty {
                own.append(UIMenu(title: "React", image: UIImage(systemName: "face.smiling"), children: actions.reactionItems.map { item in
                    UIAction(title: item) { _ in
                        actions.react(item, excerpt)
                        selection.finish()
                    }
                }))
            }
            return UIMenu(children: suggestedActions + own)
        }
    }
}

/// A read-only, selectable text view sized to its text, for one run of a
/// selected message. A tap outside it, or leaving the window, ends the
/// selection, as a tap off a selection in Safari does.
final class MessageTextView: UITextView {
    weak var selection: MessageTextSelection?
    /// Something was selected in it: clearing it now ends the selection.
    var started = false
    private var pendingStart: CGPoint??
    private let outsideTap = OutsideTap()
    private lazy var startMenu = UIEditMenuInteraction(delegate: self)

    init() {
        super.init(frame: .zero, textContainer: nil)
        isEditable = false
        isSelectable = true
        isScrollEnabled = false
        backgroundColor = .clear
        textContainerInset = .zero
        textContainer.lineFragmentPadding = 0
        adjustsFontForContentSizeCategory = true
        accessibilityIdentifier = "messageSelectableText"
        setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        outsideTap.addTarget(self, action: #selector(tappedOutside(_:)))
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    /// It is first responder with something selected.
    var holdsSelection: Bool { isFirstResponder && selectedRange.within(attributedText.length) != nil }

    /// Selects the word at `point` (in this view), or everything, once laid out.
    func startSelection(at point: CGPoint?) {
        pendingStart = .some(point)
        setNeedsLayout()
    }

    /// Lets go of the selection and the window's tap, whatever ended it.
    func endSelection() {
        pendingStart = nil
        startMenu.dismissMenu()
        outsideTap.view?.removeGestureRecognizer(outsideTap)
        if isFirstResponder { _ = resignFirstResponder() }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let start = pendingStart, window != nil, bounds.width > 0 else { return }
        pendingStart = nil
        // After this pass: a menu presented mid-layout lands at the old frame.
        DispatchQueue.main.async { [weak self] in self?.select(at: start) }
    }

    override func willMove(toWindow newWindow: UIWindow?) {
        super.willMove(toWindow: newWindow)
        guard newWindow == nil else { return }
        outsideTap.view?.removeGestureRecognizer(outsideTap)
        startMenu.dismissMenu()
        // Off screen (scrolled away, the cell reused): nothing left selected.
        // On the next turn: this runs inside the collection view's layout,
        // where the message's state can't change.
        DispatchQueue.main.async { [weak selection] in selection?.finish() }
    }

    private func select(at point: CGPoint?) {
        guard let selection, !selection.ended else { return }
        let length = attributedText.length
        guard length > 0, window != nil, becomeFirstResponder() else { return selection.finish() }
        var range = NSRange(location: 0, length: length)
        if let point, let position = closestPosition(to: point),
           let word = tokenizer.rangeEnclosingPosition(position, with: .word, inDirection: .storage(.forward))
            ?? tokenizer.rangeEnclosingPosition(position, with: .word, inDirection: .storage(.backward)),
           let found = NSRange(location: offset(from: beginningOfDocument, to: word.start),
                               length: offset(from: word.start, to: word.end)).within(length) {
            range = found
        }
        selectedRange = range
        started = true
        showMenu()
    }

    /// The selected text's bounds, nil when nothing is laid out for it.
    private var selectionBounds: CGRect? {
        guard let selected = selectedTextRange else { return nil }
        let rect = selectionRects(for: selected).map(\.rect).filter { !$0.isNull && !$0.isInfinite }.reduce(CGRect.null) { $0.union($1) }
        return rect.isNull || rect.isEmpty ? nil : rect
    }

    /// The edit menu over the selection, as after a double tap in Safari.
    /// The text view's own menu has no public way to open, so this one
    /// shows the same items: the system's for the selection (Copy, Look Up,
    /// Translate, Share), then the delegate's.
    private func showMenu() {
        guard let rect = selectionBounds else { return }
        if startMenu.view == nil { addInteraction(startMenu) }
        startMenu.presentEditMenu(with: UIEditMenuConfiguration(identifier: nil, sourcePoint: CGPoint(x: rect.midX, y: rect.minY)))
    }

    override func becomeFirstResponder() -> Bool {
        let became = super.becomeFirstResponder()
        if became, let window, outsideTap.view !== window { window.addGestureRecognizer(outsideTap) }
        return became
    }

    override func resignFirstResponder() -> Bool {
        let resigned = super.resignFirstResponder()
        if resigned {
            outsideTap.view?.removeGestureRecognizer(outsideTap)
            selection?.runDeselected()
        }
        return resigned
    }

    @objc private func tappedOutside(_ tap: UITapGestureRecognizer) {
        guard tap.state == .ended, !bounds.contains(tap.location(in: self)) else { return }
        _ = resignFirstResponder()
    }

    /// Sees every tap in the window and takes none.
    private final class OutsideTap: UITapGestureRecognizer, UIGestureRecognizerDelegate {
        init() {
            super.init(target: nil, action: nil)
            cancelsTouchesInView = false
            delaysTouchesEnded = false
            delegate = self
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
    }
}

extension MessageTextView: UIEditMenuInteractionDelegate {
    func editMenuInteraction(_ interaction: UIEditMenuInteraction, menuFor configuration: UIEditMenuConfiguration,
                             suggestedActions: [UIMenuElement]) -> UIMenu? {
        guard let range = selectedRange.within(attributedText.length) else { return UIMenu(children: suggestedActions) }
        return delegate?.textView?(self, editMenuForTextIn: range, suggestedActions: suggestedActions)
            ?? UIMenu(children: suggestedActions)
    }

    /// Over the selection, not under the finger.
    func editMenuInteraction(_ interaction: UIEditMenuInteraction, targetRectFor configuration: UIEditMenuConfiguration) -> CGRect {
        selectionBounds ?? .null
    }
}
