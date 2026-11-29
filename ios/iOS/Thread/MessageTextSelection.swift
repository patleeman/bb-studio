import SwiftUI
import UIKit

/// Selecting a message's text in place, as in Messages or Safari.
///
/// Rows draw their text with SwiftUI `Text`, which can't select part of
/// itself. A double tap on a message's text, or Select Text in its menu,
/// switches that one message into selection: its runs of text (paragraphs,
/// headings, lists, quotes) draw as read-only `UITextView`s with the same
/// rendered text, the tapped word (or all of it) selected, handles and the
/// system edit menu. Cards, code blocks, tables and images stay as they are.
/// The message goes back to `Text` when the selection is cleared: a tap
/// elsewhere, or a tap in the text.
@MainActor
final class MessageTextSelection {
    /// The coordinate space the start point and the runs' frames share.
    nonisolated static let space = "messageTextSelection"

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
    private var ended = false

    init(rowId: String, start: CGPoint?, actions: Actions, end: @escaping (MessageTextSelection) -> Void) {
        self.rowId = rowId
        self.start = start
        self.actions = actions
        self.end = end
        // A double tap beside every run (a card's edge): nothing to select.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            if self?.claimed == false { self?.finish() }
        }
    }

    private struct Weak { weak var view: UITextView? }

    func register(_ view: UITextView) { views.append(Weak(view: view)) }

    /// Whether this run takes the start: the one under the point, or the first.
    func claims(frame: CGRect, first: Bool) -> Bool {
        guard !claimed else { return false }
        let takes = start.map { frame.insetBy(dx: -4, dy: -4).contains($0) } ?? first
        if takes { claimed = true }
        return takes
    }

    /// A run lost its selection: done, unless another run of this message has one.
    func runDeselected() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let selecting = self.views.contains { ($0.view?.isFirstResponder ?? false) && ($0.view?.selectedRange.length ?? 0) > 0 }
            if !selecting { self.finish() }
        }
    }

    func finish() {
        guard !ended else { return }
        ended = true
        for box in views where box.view?.isFirstResponder == true { box.view?.resignFirstResponder() }
        end(self)
    }
}

extension EnvironmentValues {
    /// Set on a message whose text is being selected: its `MarkdownText` draws selectable runs.
    @Entry var messageTextSelection: MessageTextSelection?
}

/// A message's text: a double tap starts selecting it, the menu (when not
/// selecting) has the message's actions.
struct MessageTextSelecting<Menu: View>: ViewModifier {
    let selection: MessageTextSelection?
    let start: (CGPoint) -> Void
    @ViewBuilder let menu: () -> Menu

    func body(content: Content) -> some View {
        let text = content
            .environment(\.messageTextSelection, selection)
            .coordinateSpace(.named(MessageTextSelection.space))
        if selection == nil {
            text
                .simultaneousGesture(SpatialTapGesture(count: 2, coordinateSpace: .named(MessageTextSelection.space))
                    .onEnded { start($0.location) })
                .contextMenu { menu() }
        } else {
            text
        }
    }
}

/// `MarkdownText` while its message is selected: runs of text blocks as
/// selectable text views, everything else as `MarkdownText` draws it.
struct SelectableMarkdown: View {
    let blocks: [MarkdownBlock]
    let selection: MessageTextSelection

    var body: some View {
        let segments = MarkdownSelectionSegment.split(blocks)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(segments.enumerated()), id: \.offset) { index, segment in
                switch segment {
                case .text(let text):
                    SelectableTextRun(text: text, selection: selection, first: index == segments.firstIndex(where: \.isText))
                case .block(let block):
                    MarkdownText(blocks: [block]).environment(\.messageTextSelection, nil)
                }
            }
        }
    }
}

enum MarkdownSelectionSegment {
    case text(NSAttributedString)
    case block(MarkdownBlock)

    var isText: Bool { if case .text = self { true } else { false } }

    /// Consecutive text blocks become one run, so a selection can cross them.
    static func split(_ blocks: [MarkdownBlock]) -> [Self] {
        var segments: [Self] = []
        var run: [MarkdownBlock] = []
        func flush() {
            if !run.isEmpty { segments.append(.text(MarkdownAttributed.string(run))) }
            run = []
        }
        for block in blocks {
            if MarkdownAttributed.isText(block) {
                run.append(block)
            } else {
                flush()
                segments.append(.block(block))
            }
        }
        flush()
        return segments
    }
}

/// The rendered text of markdown blocks for a text view, laid out as
/// `MarkdownText` draws them: the same fonts, list markers and spacing.
enum MarkdownAttributed {
    static func isText(_ block: MarkdownBlock) -> Bool {
        switch block {
        case .heading, .paragraph, .list, .quote: true
        default: false
        }
    }

    /// A message as it reads, for Copy: text blocks as drawn, code as is,
    /// table rows tab-separated; cards and images left out.
    static func plainText(_ source: String) -> String {
        MarkdownSelectionSegment.split(MarkdownBlock.parse(source)).compactMap { segment -> String? in
            switch segment {
            case .text(let text): text.string
            case .block(.code(_, let code)): code
            case .block(.table(let header, let rows)):
                ([header] + rows).map { $0.map { String(MarkdownText.inline($0).characters) }.joined(separator: "\t") }.joined(separator: "\n")
            case .block: nil
            }
        }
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
                let markerWidth = (marker as NSString).size(withAttributes: [.font: body]).width
                let style = paragraph(indent: lead + markerWidth + 6)
                style.firstLineHeadIndent = lead
                style.tabStops = [NSTextTab(textAlignment: .left, location: lead + markerWidth + 6)]
                style.paragraphSpacing = index < items.count - 1 ? 4 : 0
                let line = NSMutableAttributedString(string: marker + "\t", attributes: [
                    .font: body, .foregroundColor: UIColor.secondaryLabel, .paragraphStyle: style,
                ])
                line.append(inline(MarkdownText.inline(item.text), font: body, color: color, style: style))
                out.append(line)
            }
        case .quote(let text):
            out.append(string(MarkdownBlock.parse(text).filter(isText), color: .secondaryLabel, indent: indent + 13))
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
        let style = current.mutableCopy() as! NSMutableParagraphStyle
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

/// One run of a selected message's text.
struct SelectableTextRun: View {
    let text: NSAttributedString
    let selection: MessageTextSelection
    let first: Bool
    @State private var frame: CGRect?

    var body: some View {
        SelectableTextView(text: text, selection: selection, first: first, frame: frame)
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
        view.onResign = { [weak coordinator = context.coordinator] in coordinator?.parent.selection.runDeselected() }
        selection.register(view)
        return view
    }

    func updateUIView(_ view: MessageTextView, context: Context) {
        context.coordinator.parent = self
        if !view.attributedText.isEqual(to: text) { view.attributedText = text }
        if let frame, !context.coordinator.placed {
            context.coordinator.placed = true
            if selection.claims(frame: frame, first: first) {
                view.startSelection(at: selection.start.map { CGPoint(x: $0.x - frame.minX, y: $0.y - frame.minY) })
            }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: MessageTextView, context: Context) -> CGSize? {
        let width = proposal.width ?? UIView.layoutFittingExpandedSize.width
        return CGSize(width: width, height: uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height)
    }

    static func dismantleUIView(_ view: MessageTextView, coordinator: Coordinator) {
        if view.isFirstResponder { _ = view.resignFirstResponder() }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: SelectableTextView
        var placed = false
        init(_ parent: SelectableTextView) { self.parent = parent }

        func textViewDidChangeSelection(_ textView: UITextView) {
            guard let view = textView as? MessageTextView, view.started, textView.selectedRange.length == 0 else { return }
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
            let actions = parent.selection.actions
            let excerpt = (textView.text as NSString).substring(with: range)
            var own: [UIMenuElement] = [
                UIAction(title: "Copy as Markdown", image: UIImage(systemName: "text.document")) { _ in
                    UIPasteboard.general.string = actions.markdown
                },
                UIAction(title: "Quote", image: UIImage(systemName: "text.quote")) { [weak self] _ in
                    actions.quote(excerpt)
                    self?.parent.selection.finish()
                },
            ]
            if !actions.reactionItems.isEmpty {
                own.append(UIMenu(title: "React", image: UIImage(systemName: "face.smiling"), children: actions.reactionItems.map { item in
                    UIAction(title: item) { [weak self] _ in
                        actions.react(item, excerpt)
                        self?.parent.selection.finish()
                    }
                }))
            }
            return UIMenu(children: suggestedActions + own)
        }
    }
}

/// A read-only, selectable text view sized to its text. A tap outside it
/// ends the selection, as a tap off a selection in Safari does.
final class MessageTextView: UITextView {
    private(set) var started = false
    /// It stopped being first responder: the tap outside, or the window's `endEditing`.
    var onResign: (() -> Void)?
    private var pendingStart: CGPoint??
    private let outsideTap = OutsideTap()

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

    /// Selects the word at `point` (in this view), or everything, once laid out.
    func startSelection(at point: CGPoint?) {
        pendingStart = .some(point)
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let start = pendingStart, window != nil, bounds.width > 0 else { return }
        pendingStart = nil
        // After this pass: a menu presented mid-layout lands at the old frame.
        DispatchQueue.main.async { [weak self] in self?.select(at: start) }
    }

    private func select(at point: CGPoint?) {
        var range = NSRange(location: 0, length: attributedText.length)
        if let point, let position = closestPosition(to: point),
           let word = tokenizer.rangeEnclosingPosition(position, with: .word, inDirection: .storage(.forward))
            ?? tokenizer.rangeEnclosingPosition(position, with: .word, inDirection: .storage(.backward)) {
            range = NSRange(location: offset(from: beginningOfDocument, to: word.start), length: offset(from: word.start, to: word.end))
        }
        guard becomeFirstResponder() else { return }
        selectedRange = range
        started = true
        showMenu()
    }

    /// The edit menu over the selection, as after a double tap in Safari.
    /// The text view's own menu has no public way to open, so this one
    /// shows the same items: the system's for the selection (Copy, Look Up,
    /// Translate, Share), then the delegate's.
    private func showMenu() {
        guard let selected = selectedTextRange else { return }
        if startMenu.view == nil { addInteraction(startMenu) }
        let rect = selectionRects(for: selected).map(\.rect).reduce(CGRect.null) { $0.union($1) }
        startMenu.presentEditMenu(with: UIEditMenuConfiguration(identifier: nil, sourcePoint: CGPoint(x: rect.midX, y: rect.minY)))
    }

    private lazy var startMenu = UIEditMenuInteraction(delegate: self)

    override func becomeFirstResponder() -> Bool {
        let became = super.becomeFirstResponder()
        if became, let window, outsideTap.view !== window { window.addGestureRecognizer(outsideTap) }
        return became
    }

    override func resignFirstResponder() -> Bool {
        let resigned = super.resignFirstResponder()
        if resigned {
            outsideTap.view?.removeGestureRecognizer(outsideTap)
            onResign?()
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
        delegate?.textView?(self, editMenuForTextIn: selectedRange, suggestedActions: suggestedActions)
            ?? UIMenu(children: suggestedActions)
    }

    /// Over the selection, not under the finger.
    func editMenuInteraction(_ interaction: UIEditMenuInteraction, targetRectFor configuration: UIEditMenuConfiguration) -> CGRect {
        guard let selected = selectedTextRange else { return .null }
        return selectionRects(for: selected).map(\.rect).reduce(CGRect.null) { $0.union($1) }
    }
}
