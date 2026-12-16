import ImageIO
import SwiftUI

struct MessageBubble: View {
    let row: TimelineRow
    var projectId: String?
    var react: (String) -> Void = { _ in }
    var reactionItems: [String] = ReactionSettings.defaults.items
    var quote: (String) -> Void = { _ in }
    /// A reaction drafted with selected text quoted.
    var reactToExcerpt: (_ reaction: String, _ excerpt: String) -> Void = { _, _ in }
    /// Only on the newest message the user sent.
    var edit: ((String) -> Void)?
    /// Saves the files this reply produced to Studio; nil without the artifacts plugin.
    var saveFiles: ((Int?) -> Void)?
    var thread: BotSideThread? = nil
    var replier: BotLook? = nil
    var replyInThread: (() -> Void)? = nil
    var fork: (() -> Void)? = nil
    /// Opens an existing side thread (a fork made at this message).
    var openSideThread: ((String) -> Void)? = nil
    /// Persistent emoji reaction badges attached to this message.
    var reactions: [MessageReactionBadge] = []
    /// Toggles a persistent emoji reaction on this message without drafting a chat message.
    var toggleReaction: ((String) -> Void)? = nil
    /// Opens the full Bufo & Emoji reaction picker sheet for this message.
    var openReactionPicker: (() -> Void)? = nil
    @EnvironmentObject private var app: AppModel
    /// Its text selected in place (`MessageTextSelection`).
    @State private var selection: MessageTextSelection?

    private var text: String { row.text ?? "" }

    var body: some View {
        if row.isUser {
            VStack(alignment: .trailing, spacing: 6) {
                attachments
                if !text.isEmpty {
                    ClampedText(text: text)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(Color.accentColor.opacity(0.18), in: .rect(cornerRadius: 18))
                        .contentShape(.contextMenuPreview, .rect(cornerRadius: 18))
                        .modifier(MessageTextSelecting(selection: activeSelection, text: text, start: { startSelecting(at: $0) }) { menu })
                }
                if !reactions.isEmpty {
                    MessageReactionBadges(
                        badges: reactions,
                        alignment: .trailing,
                        onToggle: { emoji in toggleReaction?(emoji) },
                        onAdd: openReactionPicker
                    )
                }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.leading, 40)
        } else if row.isPassReply {
            // The agent had nothing to say (docs/silent-output.md).
            QuietCheckMarker()
        } else {
            VStack(alignment: .leading, spacing: 10) {
                MarkdownText(text)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(.contextMenuPreview, .rect(cornerRadius: 8))
                    .modifier(MessageTextSelecting(selection: activeSelection, text: text, start: { startSelecting(at: $0) }) { menu })
                if !reactions.isEmpty {
                    MessageReactionBadges(
                        badges: reactions,
                        alignment: .leading,
                        onToggle: { emoji in toggleReaction?(emoji) },
                        onAdd: openReactionPicker
                    )
                }
                let lastDirective = Directive.last(in: text)
                let reactions = Directive.reactions(from: lastDirective)
                if !reactions.isEmpty {
                    ReactionChips(items: reactions, react: react)
                }
                let next = Directive.next(from: lastDirective)
                if !next.isEmpty {
                    NextCard(next: next, react: react)
                }
                if let replyInThread, ConversationReplyRow.shows(thread, forks: openSideThread != nil) {
                    ConversationReplyRow(messageId: row.id, thread: thread, look: replier, open: replyInThread, openFork: openSideThread)
                }
            }
        }
    }

    /// Only this row's: a reused cell keeps no other message's selection.
    private var activeSelection: MessageTextSelection? {
        selection?.rowId == row.id ? selection : nil
    }

    /// Selects the text in place: the word at `point`, or all of it.
    private func startSelecting(at point: CGPoint?) {
        let actions = MessageTextSelection.Actions(
            markdown: plainText, quote: quote, reactionItems: row.isUser ? [] : reactionItems, react: reactToExcerpt)
        selection = MessageTextSelection(rowId: row.id, start: point, actions: actions) { [selection = $selection] ended in
            if selection.wrappedValue === ended { selection.wrappedValue = nil }
        }
    }

    /// The text without directive lines, for quoting and Copy as Markdown.
    private var plainText: String {
        text.components(separatedBy: "\n")
            .filter { Directive(line: $0.trimmingCharacters(in: .whitespaces)) == nil }
            .joined(separator: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    @ViewBuilder
    private var menu: some View {
        if let toggleReaction {
            ControlGroup {
                ForEach(MessageReactions.quickEmojis, id: \.self) { emoji in
                    let active = reactions.contains { $0.emoji == emoji && $0.userReacted }
                    Toggle(isOn: Binding(get: { active }, set: { isOn in
                        if isOn { ReactionPacksStore.shared.recordRecent(emoji) }
                        toggleReaction(emoji)
                    })) {
                        Text(emoji)
                    }
                    .accessibilityLabel(active ? "Remove \(emoji) reaction" : "Add \(emoji) reaction")
                }
            }
            .controlGroupStyle(.palette)
        }
        if let openReactionPicker {
            Button(action: openReactionPicker) {
                Label("React", systemImage: "face.smiling")
            }
            .accessibilityIdentifier("message-context-react")
        }
        if let createdAt = row.createdAt {
            Section {
                Text(Self.sentLabel(createdAt))
            }
        }
        Button { UIPasteboard.general.string = MarkdownAttributed.plainText(plainText) } label: { Label("Copy", systemImage: "doc.on.doc") }
        Button { UIPasteboard.general.string = plainText } label: { Label("Copy as Markdown", systemImage: "text.document") }
        Button { startSelecting(at: nil) } label: { Label("Select Text", systemImage: "selection.pin.in.out") }
        Button { quote(plainText) } label: { Label("Quote", systemImage: "text.quote") }
        if let edit {
            Button { edit(plainText) } label: { Label("Edit", systemImage: "pencil") }
        }
        if let replyInThread {
            Button(action: replyInThread) {
                Label(thread == nil ? ConversationReplies.replyTitle : "Open thread", systemImage: "bubble.left.and.bubble.right")
            }
        }
        if let fork {
            Button(action: fork) { Label(ConversationReplies.forkTitle, systemImage: "arrow.triangle.branch") }
        }
        ShareLink(item: plainText) { Label("Share", systemImage: "square.and.arrow.up") }
        if !row.isUser, let saveFiles {
            Button { saveFiles(row.sourceSeqEnd.map { Int($0) }) } label: {
                Label("Save Files to Studio…", systemImage: "square.and.arrow.down.on.square")
            }
        }
        if !row.isUser {
            Section("React") {
                ForEach(reactionItems, id: \.self) { item in
                    Button(item) { react(item) }
                }
            }
        }
    }

    /// "Sent Today at 2:46 PM", or the date for older messages.
    static func sentLabel(_ createdAt: Double) -> String {
        let date = Date(timeIntervalSince1970: createdAt / 1000)
        let time = date.formatted(date: .omitted, time: .shortened)
        if Calendar.current.isDateInToday(date) { return "Sent Today at \(time)" }
        if Calendar.current.isDateInYesterday(date) { return "Sent Yesterday at \(time)" }
        return "Sent \(date.formatted(date: .abbreviated, time: .shortened))"
    }

    @ViewBuilder
    private var attachments: some View {
        let images = (row.attachments?.imageUrls ?? []) + (row.attachments?.localImagePaths ?? [])
        let files = row.attachments?.localFilePaths ?? []
        if !images.isEmpty, let projectId {
            // Three to a row, so a batch of screenshots wraps instead of running off screen.
            let side: CGFloat = images.count == 1 ? 160 : 96
            Grid(horizontalSpacing: 6, verticalSpacing: 6) {
                ForEach(Array(stride(from: 0, to: images.count, by: 3)), id: \.self) { start in
                    GridRow {
                        ForEach(images[start..<min(start + 3, images.count)], id: \.self) { path in
                            if let url = app.client.attachmentURL(projectId: projectId, path: path) {
                                AttachmentImage(url: url, side: side)
                            }
                        }
                    }
                }
            }
        }
        ForEach(files, id: \.self) { path in
            Label(URL(fileURLWithPath: path).lastPathComponent, systemImage: "doc")
                .font(.footnote)
                .lineLimit(1)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(.fill.tertiary, in: .capsule)
        }
    }
}

struct RelayedRow: View {
    @Environment(\.look) private var look
    let relayed: RelayedMessage
    var quiet = false
    var title: String?
    var foldedActivity: [[TimelineRow]] = []
    var foldedReply: String?
    var loadedTurnChildren: [String: [TimelineRow]] = [:]
    var loadTurnDetails: ((TimelineRow) async -> [TimelineRow]?)? = nil
    @State private var expanded = false

    private var symbol: String {
        switch relayed.kind {
        case .agent: "arrow.turn.down.right"
        case .runner: "figure.run"
        case .automation: "clock"
        case .system, .studio: relayed.urgent ? "exclamationmark.triangle" : "info.circle"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.snappy) { expanded.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: symbol).font(.caption.weight(.semibold)).frame(width: 16)
                    Text(relayed.line(title: title)).font(.footnote).lineLimit(expanded ? 3 : 1)
                    Spacer(minLength: 4)
                    if quiet {
                        Image(systemName: "checkmark").font(.caption2.weight(.semibold))
                    }
                    Image(systemName: "chevron.right").font(.caption2.weight(.semibold))
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .foregroundStyle(relayed.urgent ? AnyShapeStyle(look.needsYou) : AnyShapeStyle(.secondary))
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(relayed.line(title: title) + (quiet ? ", no reply needed" : ""))
            .accessibilityHint(expanded ? "Hides the message" : "Shows the whole message")
            .accessibilityIdentifier("relayedRow")
            if expanded {
                VStack(alignment: .leading, spacing: 10) {
                    MarkdownText(relayed.body)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    if !foldedActivity.isEmpty {
                        Divider().opacity(0.4)
                        ForEach(Array(foldedActivity.enumerated()), id: \.offset) { _, rows in
                            ActivityGroup(
                                rows: rows,
                                loadedTurnChildren: loadedTurnChildren,
                                loadTurnDetails: loadTurnDetails
                            )
                        }
                    }
                    if let foldedReply {
                        Text(foldedReply)
                            .font(.caption.monospaced())
                            .foregroundStyle(.tertiary)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .transition(.opacity)
            }
        }
        .background(.fill.quaternary, in: .rect(cornerRadius: 12, style: .continuous))
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct QuietCheckMarker: View {
    var body: some View {
        Label {
            Text("Quiet check")
        } icon: {
            Image(systemName: "checkmark").font(.caption2.weight(.semibold))
        }
        .labelStyle(.titleAndIcon)
        .font(.caption)
        .foregroundStyle(.secondary)
        .padding(.horizontal, 8)
        .padding(.vertical, 2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Quiet check")
        .accessibilityIdentifier("quietCheck")
    }
}

/// A sent message, cut to about 15 lines with Show more when longer, as in BB web.
struct ClampedText: View {
    let text: String
    @State private var expanded = false
    @State private var fullHeight: CGFloat = 0
    @ScaledMetric(relativeTo: .body) private var lineHeight: CGFloat = 22

    private var limit: CGFloat { lineHeight * 15 }
    private var clamped: Bool { !expanded && fullHeight > limit + 1 }

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            MarkdownText(text)
                .environment(\.threadId, nil)
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                    if abs(height - fullHeight) >= 0.5 { fullHeight = height }
                }
                .frame(maxHeight: expanded ? nil : limit, alignment: .top)
                .clipped()
                .mask {
                    VStack(spacing: 0) {
                        Rectangle()
                        LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
                            .frame(height: clamped ? lineHeight * 1.5 : 0)
                    }
                }
            if fullHeight > limit + 1 {
                Button(expanded ? "Show less" : "Show more") {
                    withAnimation(.snappy) { expanded.toggle() }
                }
                .font(.footnote.weight(.medium))
                .foregroundStyle(.secondary)
                .buttonStyle(.plain)
            }
        }
    }
}

/// A sent photo. Tap to see it full screen; after a failed load, tap to try again.
///
/// Not `AsyncImage`: it started a fresh download each time its view was
/// built again (a transcript cell reconfigured, scrolled away and back),
/// kept nothing (URLSession's shared cache skips a multi-megabyte camera
/// photo), and decoded the full photo (a 4194 × 6102 JPEG is 100 MB) to
/// show it 200 points wide. Over a slow link the box could spin for good.
/// `AttachmentImages` shares one download per photo, outliving the cell,
/// keeps a thumbnail at the size shown, and gives up after a timeout.
struct AttachmentImage: View {
    let url: URL
    let side: CGFloat
    @Environment(\.displayScale) private var displayScale
    @State private var image: UIImage?
    @State private var failed = false
    @State private var attempt = 0
    @State private var viewing = false

    init(url: URL, side: CGFloat) {
        self.url = url
        self.side = side
        _image = State(initialValue: AttachmentImages.shared.cached(url, pixels: AttachmentImages.pixels(side)))
    }

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else if failed {
                Image(systemName: "arrow.clockwise").foregroundStyle(.secondary)
                    .accessibilityLabel("Couldn't load the photo. Try again")
            } else {
                ProgressView()
            }
        }
        // A small tile until the photo is in, not an empty box of its full size.
        .frame(width: image == nil ? min(side, 120) : side, height: image == nil ? min(side, 72) : side)
        .background(.fill.tertiary)
        .clipShape(.rect(cornerRadius: 14))
        .contentShape(.rect)
        .onTapGesture {
            if failed { failed = false; attempt += 1 } else { viewing = true }
        }
        .task(id: attempt) {
            guard image == nil else { return }
            if let loaded = await AttachmentImages.shared.image(url, pixels: AttachmentImages.pixels(side)) {
                image = loaded
            } else if !Task.isCancelled {
                failed = true
            }
        }
        .fullScreenCover(isPresented: $viewing) {
            ImageViewer(url: url)
        }
        .accessibilityLabel("Attached image")
        .accessibilityAddTraits(.isButton)
    }
}

/// Sent photos, loaded once each and kept as thumbnails.
@MainActor
final class AttachmentImages {
    static let shared = AttachmentImages()

    /// Twice the points shown, at 3x: sharp in the box and in a zoomed preview.
    static func pixels(_ side: CGFloat) -> Int { Int(side * 3 * 2) }

    private let cache = NSCache<NSString, UIImage>()
    private var loads: [NSString: Task<UIImage?, Never>] = [:]
    private nonisolated let session: URLSession = {
        let config = URLSessionConfiguration.default
        // A stalled transfer fails rather than spinning for good; the box offers a retry.
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 180
        config.urlCache = URLCache(memoryCapacity: 8 << 20, diskCapacity: 200 << 20)
        return URLSession(configuration: config)
    }()

    private init() { cache.totalCostLimit = 64 << 20 }

    private static func key(_ url: URL, _ pixels: Int) -> NSString { "\(pixels)|\(url.absoluteString)" as NSString }

    func cached(_ url: URL, pixels: Int) -> UIImage? { cache.object(forKey: Self.key(url, pixels)) }

    /// The photo as a thumbnail, or nil if it can't be had. One download per
    /// photo at a time, kept going when the view that asked goes away.
    func image(_ url: URL, pixels: Int) async -> UIImage? {
        let key = Self.key(url, pixels)
        if let hit = cache.object(forKey: key) { return hit }
        let load = loads[key] ?? Task.detached(priority: .userInitiated) { [session] in
            guard let (data, response) = try? await session.data(from: url) else { return nil }
            if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) { return nil }
            return Self.thumbnail(data, pixels: pixels)
        }
        loads[key] = load
        let image = await load.value
        loads[key] = nil
        if let image {
            cache.setObject(image, forKey: key, cost: Int(image.size.width * image.size.height * image.scale * image.scale * 4))
        }
        return image
    }

    /// Decoded straight to `pixels` on its long side, never at full size.
    nonisolated static func thumbnail(_ data: Data, pixels: Int) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: pixels,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }
}

struct ImageViewer: View {
    let url: URL
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            AsyncImage(url: url) { image in
                // Pinch to zoom and stay zoomed, drag to pan, double-tap for 2.5×.
                Zoomable(maximum: 8) {
                    image.resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } placeholder: {
                ProgressView()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(.black)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .topBarTrailing) { ShareLink(item: url) }
            }
            .toolbarBackground(.hidden, for: .navigationBar)
        }
    }
}

/// Pages' Next row as a two-tier briefing card, matching BB web:
/// muted eyebrow summary + crisp result at the top, full-width reply/request
/// chips in the middle, and a quiet tinted By the way footer with inline action chips.
struct NextCard: View {
    let next: Directive.Next
    let react: (String) -> Void
    @State private var taps = 0

    private var hasBriefing: Bool { next.summary != nil || !next.tldr.isEmpty }
    private var hasActions: Bool { !next.reply.isEmpty || !next.ask.isEmpty }

    private func sectionHeader(_ title: String) -> some View {
        Text(title.uppercased())
            .font(.system(size: 10, weight: .semibold))
            .tracking(0.5)
            .foregroundStyle(.secondary)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if hasBriefing {
                VStack(alignment: .leading, spacing: 6) {
                    if let summary = next.summary {
                        Text(summary)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("next-summary")
                    }
                    if !next.tldr.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(Array(next.tldr.enumerated()), id: \.offset) { idx, bullet in
                                HStack(alignment: .top, spacing: 6) {
                                    Text("•")
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(.secondary)
                                    Text(bullet)
                                        .font(.subheadline)
                                        .foregroundStyle(.primary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .accessibilityIdentifier(idx == 0 ? "next-result" : "next-tldr-\(idx)")
                            }
                        }
                        .accessibilityIdentifier("next-tldr")
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            } else {
                Text("What next?")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 12)
                    .padding(.top, 10)
                    .padding(.bottom, 6)
            }

            if hasActions {
                if hasBriefing { Divider() }
                VStack(alignment: .leading, spacing: 10) {
                    if !next.reply.isEmpty {
                        VStack(alignment: .leading, spacing: 5) {
                            sectionHeader("Continue")
                            ReactionChips(items: next.reply, react: react)
                        }
                    }
                    if !next.ask.isEmpty {
                        VStack(alignment: .leading, spacing: 5) {
                            sectionHeader("Expand / Cut")
                            ReactionChips(items: next.ask, request: true, react: react)
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            }

            if !next.notes.isEmpty {
                Divider()
                VStack(alignment: .leading, spacing: 8) {
                    sectionHeader("By the way")
                    ForEach(next.notes, id: \.self) { note in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(alignment: .top, spacing: 6) {
                                Text(note.emoji)
                                    .font(.caption)
                                Text(note.text)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            FlowLayout(spacing: 6) {
                                ForEach(note.resolvedActions, id: \.self) { action in
                                    Button {
                                        taps += 1
                                        react("\(action): \(note.text)")
                                    } label: {
                                        Text(action)
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(.primary)
                                            .padding(.horizontal, 9)
                                            .padding(.vertical, 5)
                                            .background(.fill.tertiary, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                                    .strokeBorder(.separator, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                                            )
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityIdentifier("next-btw-action")
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.primary.opacity(0.03))
                .sensoryFeedback(.selection, trigger: taps)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(.separator))
        .accessibilityIdentifier("next-card")
    }

    /// Chip labels and draft text for By the way notes, matching BB web.
    static func noteChips(for notes: [Directive.Note]) -> [String] {
        notes.map { "\($0.emoji) \($0.text)" }
    }
}

/// Suggested replies under an assistant message. A tap drafts the reply.
struct ReactionChips: View {
    let items: [String]
    /// Things the agent does (the Next row's Ask for and By the way items),
    /// drawn as dashed rounded squares as in BB web; replies are capsules.
    var request = false
    let react: (String) -> Void
    @State private var taps = 0

    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: request ? 8 : 100, style: .continuous) }

    var body: some View {
        FlowLayout(spacing: 8) {
            ForEach(items, id: \.self) { item in
                Button {
                    taps += 1
                    react(item)
                } label: {
                    Text(item)
                        .font(.subheadline)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(.fill.secondary, in: shape)
                        .overlay(shape.strokeBorder(.separator, style: StrokeStyle(lineWidth: 1, dash: request ? [4, 3] : [])))
                }
                .buttonStyle(.plain)
                .accessibilityHint(request ? "Drafts this request" : "Drafts this reply")
                .accessibilityIdentifier(request ? "next-request" : "reaction")
            }
        }
        .sensoryFeedback(.selection, trigger: taps)
    }
}

/// Compact persistent Bufo & emoji reaction pills attached to a message.
/// Tapping a pill immediately toggles the user's reaction without drafting a message.
struct MessageReactionBadges: View {
    let badges: [MessageReactionBadge]
    var alignment: HorizontalAlignment = .leading
    let onToggle: (String) -> Void
    var onAdd: (() -> Void)? = nil
    @Environment(\.look) private var look
    @State private var taps = 0

    var body: some View {
        FlowLayout(spacing: 6, alignment: alignment) {
            ForEach(badges) { badge in
                let isBufo = parseBufoShortcode(badge.emoji) != nil
                let accessibleName = parseBufoShortcode(badge.emoji)?
                    .replacingOccurrences(of: "-", with: " ") ?? badge.emoji
                Button {
                    taps += 1
                    onToggle(badge.emoji)
                } label: {
                    HStack(spacing: 4) {
                        if isBufo {
                            BufoReactionImage(shortcode: badge.emoji, size: 22)
                        } else {
                            Text(badge.emoji)
                                .font(.subheadline)
                        }
                        if badge.count > 1 {
                            Text("\(badge.count)")
                                .font(.caption2.weight(.medium))
                                .monospacedDigit()
                        }
                    }
                    .padding(.horizontal, isBufo ? 6 : 8)
                    .frame(minWidth: 32, minHeight: 28)
                    .frame(height: 28)
                    .foregroundStyle(badge.userReacted ? AnyShapeStyle(.primary) : AnyShapeStyle(.secondary))
                    .background(
                        badge.userReacted ? AnyShapeStyle(look.accent.opacity(0.14)) : AnyShapeStyle(.fill.tertiary),
                        in: .capsule
                    )
                    .overlay(
                        Capsule().strokeBorder(
                            badge.userReacted ? look.accent.opacity(0.45) : Color.secondary.opacity(0.25),
                            lineWidth: 1
                        )
                    )
                    .contentShape(.capsule)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(badge.count > 1 ? "\(accessibleName) reaction, \(badge.count)" : "\(accessibleName) reaction")
                .accessibilityAddTraits(badge.userReacted ? [.isButton, .isSelected] : [.isButton])
                .accessibilityIdentifier("message-reaction-\(badge.emoji)")
            }
            if let onAdd {
                Button {
                    taps += 1
                    onAdd()
                } label: {
                    HStack(spacing: 2) {
                        Image(systemName: "face.smiling")
                            .font(.caption.weight(.medium))
                        Image(systemName: "plus")
                            .font(.system(size: 9, weight: .bold))
                    }
                    .padding(.horizontal, 8)
                    .frame(minWidth: 32, minHeight: 28)
                    .frame(height: 28)
                    .foregroundStyle(.secondary)
                    .background(.fill.tertiary, in: .capsule)
                    .overlay(
                        Capsule().strokeBorder(Color.secondary.opacity(0.25), lineWidth: 1)
                    )
                    .contentShape(.capsule)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Add reaction")
                .accessibilityIdentifier("message-reaction-add")
            }
        }
        .sensoryFeedback(.selection, trigger: taps)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("message-reactions")
    }
}

/// Lays children out left to right, wrapping onto new lines. A child wider
/// than `maxItemWidth` (or the row) is constrained to that width so it wraps or truncates.
struct FlowLayout: Layout {
    var spacing: CGFloat = 8
    var maxItemWidth: CGFloat = .infinity
    var alignment: HorizontalAlignment = .leading

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(width: proposal.width ?? .infinity, subviews: subviews)
        let width = rows.map { $0.width }.max() ?? 0
        let height = rows.reduce(0) { $0 + $1.height } + spacing * CGFloat(max(0, rows.count - 1))
        return CGSize(width: proposal.width ?? width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in arrange(width: bounds.width, subviews: subviews) {
            var x: CGFloat = switch alignment {
            case .trailing: bounds.maxX - row.width
            case .center: bounds.minX + (bounds.width - row.width) / 2
            default: bounds.minX
            }
            for (index, size) in row.items {
                subviews[index].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
            y += row.height + spacing
        }
    }

    private struct Row {
        var items: [(Int, CGSize)] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func arrange(width: CGFloat, subviews: Subviews) -> [Row] {
        let limit = min(width, maxItemWidth)
        var rows: [Row] = []
        var row = Row()
        for index in subviews.indices {
            let ideal = subviews[index].sizeThatFits(.unspecified)
            let size = ideal.width > limit ? subviews[index].sizeThatFits(ProposedViewSize(width: limit, height: nil)) : ideal
            let needed = row.items.isEmpty ? size.width : row.width + spacing + size.width
            if !row.items.isEmpty, needed > width {
                rows.append(row)
                row = Row()
            }
            row.width = row.items.isEmpty ? size.width : row.width + spacing + size.width
            row.height = max(row.height, size.height)
            row.items.append((index, size))
        }
        if !row.items.isEmpty { rows.append(row) }
        return rows
    }
}

/// A run of tool calls and reasoning (including BB's `kind == "turn"` rows),
/// collapsed to one desktop-style summary line. Expanded, it hydrates any lazy
/// `turn` children and shows each thinking block and tool call with its output.
struct ActivityGroup: View {
    @Environment(\.look) private var look
    let rows: [TimelineRow]
    var loadedTurnChildren: [String: [TimelineRow]] = [:]
    var loadTurnDetails: ((TimelineRow) async -> [TimelineRow]?)? = nil
    @State private var expanded = false
    @State private var localChildren: [String: [TimelineRow]] = [:]
    @State private var loadingTurns = false

    private var unhydratedTurns: [TimelineRow] {
        rows.filter { row in
            row.kind == "turn"
                && row.children == nil
                && loadedTurnChildren[row.id] == nil
                && localChildren[row.id] == nil
        }
    }

    private var resolvedRows: [TimelineRow] {
        var out: [TimelineRow] = []
        func appendSteps(_ list: [TimelineRow]) {
            for row in list {
                if row.kind == "turn" {
                    if let kids = row.children ?? loadedTurnChildren[row.id] ?? localChildren[row.id] {
                        appendSteps(kids)
                    }
                } else if row.kind == "work" || row.kind == "system" {
                    if !row.isQuietThought { out.append(row) }
                }
            }
        }
        appendSteps(rows)
        return out
    }

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(resolvedRows) { row in ActivityStep(row: row) }
                if loadingTurns {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini)
                        Text("Loading steps…")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 2)
                }
            }
            .padding(.top, 6)
        } label: {
            HStack(spacing: 6) {
                if running {
                    RunningGlyph().accessibilityHidden(true)
                } else if failed {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red)
                }
                Text(summary).lineLimit(1)
                if !running, let stats = diffStats { DiffStats(stats: stats) }
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
        }
        .tint(.secondary)
        .task(id: expanded) {
            guard expanded, let loadTurnDetails else { return }
            let pending = unhydratedTurns
            guard !pending.isEmpty else { return }
            loadingTurns = true
            defer { loadingTurns = false }
            for turnRow in pending {
                if let fetched = await loadTurnDetails(turnRow) {
                    localChildren[turnRow.id] = fetched
                }
            }
        }
    }

    private var diffStats: TimelineRow.FileChange.Stats? {
        var added = 0
        var removed = 0
        var found = false
        for row in resolvedRows {
            if let stats = row.change?.diffStats {
                added += stats.added
                removed += stats.removed
                found = true
            }
        }
        return found ? .init(added: added, removed: removed) : nil
    }

    private var running: Bool {
        let all = resolvedRows.isEmpty ? rows : resolvedRows
        return all.contains { $0.status == "inProgress" || $0.status == "running" || $0.status == "pending" }
    }

    private var failed: Bool {
        let all = resolvedRows.isEmpty ? rows : resolvedRows
        return all.contains { $0.status == "failed" || $0.status == "error" }
    }

    private var durationSuffix: String {
        guard !running else { return "" }
        let starts = rows.compactMap(\.startedAt)
        let ends = rows.compactMap(\.completedAt)
        if let start = starts.min(), let end = ends.max(), end > start {
            let seconds = Int(((end - start) / 1000).rounded())
            if seconds >= 60 {
                return " · \(seconds / 60)m \(seconds % 60)s"
            }
            if seconds > 0 {
                return " · \(seconds)s"
            }
        }
        return ""
    }

    private var summary: String {
        let steps = resolvedRows
        if steps.isEmpty {
            let unhydrated = unhydratedTurns
            if !unhydrated.isEmpty {
                let total = unhydrated.reduce(0) { $0 + max(1, $1.summaryCount ?? 0) }
                let label = unhydrated.count == 1 && !(unhydrated[0].title ?? "").isEmpty
                    ? (unhydrated[0].title ?? "")
                    : "\(total) \(total == 1 ? "step" : "steps")"
                return label + durationSuffix
            }
            return (rows.last?.title ?? "Thinking") + durationSuffix
        }

        var workCount = 0
        var commands = 0
        var reads = 0
        var searches = 0
        var tools = 0
        var thoughts = 0
        var editedPaths = Set<String>()
        var lastWork: TimelineRow?
        for row in steps {
            if row.operationKind == "reasoning" {
                thoughts += 1
                continue
            }
            guard row.kind == "work" else { continue }
            workCount += 1
            lastWork = row
            switch row.workKind {
            case "command": commands += 1
            case "file-read": reads += 1
            case "file-change":
                if let path = row.change?.path ?? row.path { editedPaths.insert(path) }
            case "web-search", "search", "web-fetch": searches += 1
            case "tool": tools += 1
            default: break
            }
        }
        if workCount == 0 {
            if thoughts > 0 {
                return (running ? "Thinking" : "Thought") + durationSuffix
            }
            return (steps.last?.title ?? "Thinking") + durationSuffix
        }
        if running, let lastWork { return ActivityStep.label(for: lastWork) }
        var counts: [String] = []
        if thoughts > 0 { counts.append("thought") }
        let edits = editedPaths.count
        if commands > 0 { counts.append("\(commands) command\(commands == 1 ? "" : "s")") }
        if reads > 0 { counts.append("read \(reads) file\(reads == 1 ? "" : "s")") }
        if edits > 0 { counts.append("edited \(edits) file\(edits == 1 ? "" : "s")") }
        if searches > 0 { counts.append("\(searches) search\(searches == 1 ? "" : "es")") }
        if tools > 0 { counts.append("\(tools) tool call\(tools == 1 ? "" : "s")") }
        let body = counts.isEmpty ? "\(workCount) step\(workCount == 1 ? "" : "s")" : counts.joined(separator: ", ").capitalizedFirst
        return body + durationSuffix
    }
}

struct ActivityStep: View {
    let row: TimelineRow
    @Environment(\.openURL) private var openURL
    @State private var showingOutput = false

    private var isReasoning: Bool { row.operationKind == "reasoning" }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                if hasDetail { withAnimation(.snappy) { showingOutput.toggle() } }
            } label: {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: icon).frame(width: 16).foregroundStyle(tint)
                    Text(Self.label(for: row))
                        .font(row.workKind == "command" ? .caption.monospaced() : .caption)
                        .lineLimit(showingOutput ? nil : 2)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                    if let stats = row.change?.diffStats { DiffStats(stats: stats) }
                    if hasDetail {
                        Image(systemName: "chevron.right")
                            .font(.caption2)
                            .rotationEffect(.degrees(showingOutput ? 90 : 0))
                    }
                }
                .foregroundStyle(.secondary)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .contextMenu {
                if let path = filePath {
                    if row.change?.kind != "delete", let url = FilePathLink.url(path) {
                        Button { openURL(url) } label: { Label("Open File", systemImage: "doc.text") }
                    }
                    Button { UIPasteboard.general.string = path } label: { Label("Copy Path", systemImage: "doc.on.doc") }
                }
                if let command = row.command {
                    Button { UIPasteboard.general.string = command } label: { Label("Copy Command", systemImage: "doc.on.doc") }
                }
            }
            if showingOutput, let diff = row.change?.diff {
                DiffView(diff: diff)
                    .frame(maxHeight: 360)
                    .padding(.leading, 24)
            } else if showingOutput, isReasoning, let detail {
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(.fill.tertiary, in: .rect(cornerRadius: 8))
                    .padding(.leading, 24)
            } else if showingOutput, let detail {
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(detail)
                        .font(.caption2.monospaced())
                        .textSelection(.enabled)
                        .padding(8)
                }
                .frame(maxHeight: 240)
                .background(.fill.tertiary, in: .rect(cornerRadius: 8))
                .padding(.leading, 24)
            }
        }
    }

    private var detail: String? {
        let text = isReasoning ? (row.detail ?? row.text ?? row.output) : (row.output ?? row.detail)
        guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        let lines = text.components(separatedBy: "\n")
        return lines.count > 60 ? lines.prefix(60).joined(separator: "\n") + "\n… \(lines.count - 60) more lines" : text
    }

    /// The file an edit or read touched.
    private var filePath: String? {
        row.change?.path ?? (["file-change", "file-read"].contains(row.workKind ?? "") ? row.path : nil)
    }

    private var hasDetail: Bool {
        if row.change?.diff?.isEmpty == false { return true }
        let text = isReasoning ? (row.detail ?? row.text ?? row.output) : (row.output ?? row.detail)
        guard let text else { return false }
        return text.contains { !$0.isWhitespace && !$0.isNewline }
    }

    private var icon: String {
        if row.status == "failed" || row.status == "error" { return "xmark.circle" }
        if isReasoning { return "brain" }
        switch row.workKind {
        case "command": return "terminal"
        case "file-read": return "doc.text"
        case "file-change": return "pencil"
        case "web-search", "search": return "magnifyingglass"
        case "web-fetch": return "globe"
        case "delegation": return "arrow.triangle.branch"
        case "tool": return "wrench.and.screwdriver"
        case "workflow": return "flowchart"
        default: return row.systemKind == "operation" ? "sparkle" : "circle.dotted"
        }
    }

    private var tint: Color {
        row.status == "failed" || row.status == "error" ? .red : .secondary
    }

    static func label(for row: TimelineRow) -> String {
        if row.operationKind == "reasoning" {
            let done = !(row.status == "inProgress" || row.status == "running" || row.status == "pending")
            if let title = row.title, !title.isEmpty { return title }
            return done ? "Thought" : "Thinking"
        }
        if let command = row.command { return "$ \(command)" }
        let done = !(row.status == "inProgress" || row.status == "running" || row.status == "pending")
        if let path = row.change?.path {
            let verb = switch row.change?.kind {
            case "add": done ? "Created" : "Creating"
            case "delete": done ? "Deleted" : "Deleting"
            default: done ? "Edited" : "Editing"
            }
            return "\(verb) \(URL(fileURLWithPath: path).lastPathComponent)"
        }
        if (row.workKind == "web-search" || row.workKind == "search"), let query = row.query, !query.isEmpty {
            return (done ? "Searched " : "Searching ") + query
        }
        if row.workKind == "web-fetch", let url = row.url, !url.isEmpty {
            return (done ? "Fetched " : "Fetching ") + url
        }
        let verb = done ? row.presentation?.label?.completed : row.presentation?.label?.pending
        let subject = row.presentation?.title ?? row.path.map { URL(fileURLWithPath: $0).lastPathComponent }
        if let verb, let subject { return "\(verb) \(subject)" }
        if let tool = row.toolName {
            return (verb ?? "Ran") + " " + (tool.split(separator: ":").last.map(String.init) ?? tool)
        }
        return verb ?? subject ?? row.title ?? row.workKind ?? row.systemKind ?? row.kind
    }
}

private extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}
