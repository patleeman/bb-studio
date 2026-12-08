import SwiftUI

/// What a renderer gets: the item, the store (for its edits), and whether it
/// shows whole (pushed, or the open Duo's right page) or as Home's card.
struct FeedContext {
    let item: Studio.FeedItem
    let store: FeedStore
    let full: Bool

    var id: String { item.id ?? "" }
}

/// The frame every item shares (2f): the source line on top, the kind's
/// body, then Working…, a failure or the outcome. The actions sit under it
/// on Home's card and in the bottom bar on a pushed screen.
struct FeedCardContent: View {
    let context: FeedContext
    var position: (index: Int, count: Int)?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            FeedSourceLine(item: context.item, position: position)
            FeedRenderer(context: context)
            FeedStatusLine(item: context.item, store: context.store)
        }
    }
}

/// The source line: the kind's glyph, the publisher, why it's here, and on Home "1 of 6".
struct FeedSourceLine: View {
    let item: Studio.FeedItem
    var position: (index: Int, count: Int)?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: FeedKindStyle.symbol(item.kind)).imageScale(.small)
            Text(line).lineLimit(1)
            Spacer(minLength: 4)
            if let position { Text("\(position.index) of \(position.count)").monospacedDigit().fixedSize() }
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("feedSource")
    }

    private var line: String {
        [item.publisher?.title, item.reason].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: " · ")
    }
}

/// Working… while the publisher acts, its failure (the item stays open), or a send that didn't reach the server.
struct FeedStatusLine: View {
    let item: Studio.FeedItem
    let store: FeedStore
    @Environment(\.look) private var look

    var body: some View {
        if item.working != nil {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Working…")
            }
            .font(.subheadline).foregroundStyle(.secondary)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("feedWorking")
        } else if let failure = store.failures[item.id ?? ""] {
            Label("Didn't send: \(failure)", systemImage: "exclamationmark.triangle")
                .font(.subheadline).foregroundStyle(look.error)
                .accessibilityIdentifier("feedFailure")
        } else if let outcome = store.failedOutcome(item) {
            Label(outcome.note.map { "It didn't work: \($0)" } ?? "It didn't work. Try again?", systemImage: "exclamationmark.triangle")
                .font(.subheadline).foregroundStyle(look.error)
                .accessibilityIdentifier("feedOutcome")
        } else if let outcome = item.outcome, outcome.ok == true, let note = outcome.note {
            Label(note, systemImage: "checkmark.circle").font(.subheadline).foregroundStyle(look.success)
                .accessibilityIdentifier("feedOutcome")
        }
    }
}

/// The kind's renderer, or the plain title and summary when there's none
/// for it or its payload didn't decode. Each renderer is its own type
/// behind `AnyView`, so a card's type stays shallow.
struct FeedRenderer: View {
    let context: FeedContext

    var body: some View {
        view(FeedBody(context.item))
    }

    private func view(_ body: FeedBody) -> AnyView {
        switch body {
        case .email(let p): AnyView(FeedEmailBody(context: context, payload: p))
        case .event(let p): AnyView(FeedEventBody(context: context, event: FeedEventFields(p)))
        case .invite(let p): AnyView(FeedInviteBody(context: context, payload: p))
        case .task(let p): AnyView(FeedTaskBody(context: context, payload: p))
        case .waiting(let p): AnyView(FeedWaitingBody(context: context, payload: p))
        case .digest(let p): AnyView(FeedDigestBody(context: context, payload: p))
        case .githubPR(let p): AnyView(FeedPullRequestBody(context: context, payload: p))
        case .diff(let p): AnyView(FeedDiffBody(context: context, payload: p))
        case .schedule(let p): AnyView(FeedScheduleBody(context: context, payload: p))
        case .decision(let p): AnyView(FeedDecisionBody(context: context, payload: p))
        case .text(let markdown, let html): AnyView(FeedTextBody(title: context.item.title ?? "", markdown: markdown, html: html, full: context.full))
        case .brief(let p): AnyView(FeedBriefBody(context: context, payload: p))
        case .custom(let key, let html): AnyView(FeedCustomBody(context: context, key: key, html: html))
        case .mini(let id): AnyView(FeedMiniBody(context: context, miniId: id))
        case .fallback: AnyView(FeedFallbackBody(item: context.item))
        }
    }
}

/// The plain fallback: the title, and the summary under it.
struct FeedFallbackBody: View {
    let item: Studio.FeedItem

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            FeedTitle(text: item.title ?? "")
            if let summary = item.summary, !summary.isEmpty {
                Text(summary).font(.subheadline).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("feedFallback")
    }
}

/// A card's headline.
struct FeedTitle: View {
    let text: String

    var body: some View {
        Text(text).font(.headline).fixedSize(horizontal: false, vertical: true)
    }
}

/// A body's Markdown, drawn as the thread draws a reply (`MarkdownText`):
/// headings, lists with hanging indents, paragraphs apart, links, bold and
/// code. With `lines`, a preview instead: the plain text in that many lines.
struct FeedMarkdown: View {
    let markdown: String
    var lines: Int?

    var body: some View {
        if let lines {
            Text(FeedHomeFormat.plain(markdown)).lineLimit(lines)
        } else {
            MarkdownText(markdown)
        }
    }
}

/// A sunken block: a quoted message, a draft, a code excerpt.
struct FeedSunken<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        content
            .padding(.horizontal, 11)
            .padding(.vertical, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.fill.quaternary, in: .rect(cornerRadius: 10))
    }
}

/// A round avatar with someone's initials, its tint from their name.
struct FeedAvatar: View {
    let name: String
    var size: CGFloat = 34

    var body: some View {
        Text(FeedTime.initials(name))
            .font(.system(size: size * 0.37, weight: .semibold))
            .foregroundStyle(.black.opacity(0.8))
            .frame(width: size, height: size)
            .background(Self.tint(name), in: .circle)
            .accessibilityHidden(true)
    }

    /// A soft pastel, the same for the same name.
    static func tint(_ name: String) -> Color {
        let hash = name.unicodeScalars.reduce(UInt32(5381)) { ($0 &<< 5) &+ $0 &+ $1.value }
        return Color(hue: Double(hash % 360) / 360, saturation: 0.32, brightness: 0.93)
    }
}

// MARK: Home inline triage cards

/// Compact preview data extracted from a feed item for Home's inline triage cards.
struct FeedCardPreview: Equatable {
    struct SectionPill: Equatable, Identifiable {
        let id: String
        let label: String
        let count: Int
        let accent: Studio.FeedBriefPayloadSectionsItemAccent?

        var title: String { "\(label) · \(count)" }
    }

    /// Plain-text body preview (capped at 3 lines on the card).
    let body: String?
    /// Compact quoted draft snippet for email, waiting, or PR items with a draft.
    let draftSnippet: String?
    /// Compact section count pills for Daily Briefs (`AI labs · 4`, etc.).
    let briefPills: [SectionPill]
    /// Number of additional non-empty brief sections beyond `briefPills`.
    let briefOverflow: Int
    /// Whether a non-empty draft is ready to send.
    let hasDraft: Bool
    /// Whether the card should surface an amber attention indicator.
    let needsAttention: Bool

    static let maxBriefPills = 3

    static func extract(
        from item: Studio.FeedItem,
        editedDraft: String? = nil,
        detail: String? = nil,
        overdue: Bool = false,
        toAnswer: Bool = false
    ) -> FeedCardPreview {
        let draftSnippet = extractDraftSnippet(from: item, editedDraft: editedDraft)
        let (briefPills, briefOverflow) = extractBriefPills(from: item)
        let body = extractBody(from: item, detail: detail)
        let needsAttention = overdue || toAnswer || item.priority == .high || item.kind == .decision
        return FeedCardPreview(
            body: body,
            draftSnippet: draftSnippet,
            briefPills: briefPills,
            briefOverflow: briefOverflow,
            hasDraft: draftSnippet != nil,
            needsAttention: needsAttention
        )
    }

    private static func extractDraftSnippet(from item: Studio.FeedItem, editedDraft: String?) -> String? {
        guard [.email, .waiting, .github_pr].contains(item.kind) else { return nil }
        let raw = editedDraft ?? item.payload?["draft"]?.objectValue?["body"]?.stringValue
        guard let raw else { return nil }
        let cleaned = FeedHomeFormat.plain(raw).trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? nil : cleaned
    }

    private static func extractBriefPills(from item: Studio.FeedItem) -> ([SectionPill], Int) {
        guard item.kind == .brief, let sections = item.payload?["sections"]?.arrayValue else { return ([], 0) }
        var all: [SectionPill] = []
        for (index, entry) in sections.enumerated() {
            guard let obj = entry.objectValue,
                  let label = obj["label"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !label.isEmpty,
                  let items = obj["items"]?.arrayValue,
                  !items.isEmpty
            else { continue }
            let accent = parseBriefAccent(obj["accent"]?.stringValue)
            all.append(SectionPill(id: "\(index)-\(label)", label: label, count: items.count, accent: accent))
        }
        let shown = Array(all.prefix(maxBriefPills))
        return (shown, max(0, all.count - shown.count))
    }

    private static func parseBriefAccent(_ value: String?) -> Studio.FeedBriefPayloadSectionsItemAccent? {
        switch value {
        case "blue": .blue
        case "green": .green
        case "amber": .amber
        case "violet": .violet
        case "red": .red
        case "gray": .gray
        default: nil
        }
    }

    private static func extractBody(from item: Studio.FeedItem, detail: String?) -> String? {
        if let detail = detail?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty {
            return detail
        }
        let summary = item.summary.map(FeedHomeFormat.plain)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let reason = item.reason.map(FeedHomeFormat.plain)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let marker = FeedHomeFormat.marker(item)

        switch item.kind {
        case .brief:
            let lead = item.payload?["lead"]?.stringValue.map(FeedHomeFormat.plain)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            return lead ?? summary ?? FeedHomeFormat.briefLine(item)
        case .email:
            if let summary, summary != marker { return summary }
            let mailBody = item.payload?["body"]?.stringValue.map(FeedHomeFormat.plain)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            return mailBody ?? reason ?? summary
        case .text:
            let markdown = item.payload?["markdown"]?.stringValue.map(FeedHomeFormat.plain)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            return summary ?? markdown ?? reason
        case .waiting:
            if let summary, summary != marker { return summary }
            let what = item.payload?["what"]?.stringValue.map(FeedHomeFormat.plain)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            return what ?? reason ?? summary
        case .github_pr:
            if let summary, summary != marker { return summary }
            let comment = item.payload?["comment"]?.objectValue?["body"]?.stringValue.map(FeedHomeFormat.plain)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            let prTitle = item.payload?["title"]?.stringValue.map(FeedHomeFormat.plain)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            return comment ?? prTitle ?? reason ?? summary
        case .decision:
            let question = item.payload?["question"]?.stringValue.map(FeedHomeFormat.plain)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            return summary ?? question ?? reason
        default:
            return summary ?? reason
        }
    }

    /// Compact source label for the card's meta line (`Mail · Alex Rivera`, `Daily Brief · Morning desk`, etc.).
    static func sourceLabel(for item: Studio.FeedItem) -> String {
        let sender = FeedHomeFormat.sender(item)
        let publisher = FeedHomeFormat.publisher(item)
        switch item.kind {
        case .email:
            return sender.isEmpty ? "Mail" : "Mail · \(sender)"
        case .brief:
            return publisher.isEmpty ? "Daily Brief" : "Daily Brief · \(publisher)"
        case .waiting:
            return sender.isEmpty ? "Waiting" : "Waiting · \(sender)"
        case .github_pr:
            return publisher.isEmpty ? "Pull Request" : publisher
        default:
            return sender.isEmpty ? publisher : sender
        }
    }
}

/// Self-contained compact triage card for Home's Inbox and Now & next lists.
struct FeedTriageCard: View {
    let store: FeedStore
    let row: FeedHomeRow
    let asks: FeedAsks
    var botName: String? = nil
    var timedWhen: (when: String, soon: String?, overdue: Bool)? = nil
    var age: String? = nil
    var detail: String? = nil
    var selected = false
    var faint = false
    @State private var askingWhy = false
    @EnvironmentObject private var app: AppModel
    @Environment(\.look) private var look
    @Environment(\.shellColumn) private var column

    var body: some View {
        let item = row.item
        let editedDraft = FeedBody.draftKey(item).flatMap { store.editText(item, $0) }
        let preview = FeedCardPreview.extract(
            from: item,
            editedDraft: editedDraft,
            detail: detail,
            overdue: row.overdue,
            toAnswer: row.toAnswer
        )
        let runner = FeedActionRunner(item: item, store: store, app: app, asks: asks)
        let radius: CGFloat = column ? 14 : 16

        VStack(alignment: .leading, spacing: column ? 7 : 8) {
            Button { FeedNav.open(row.id) } label: {
                VStack(alignment: .leading, spacing: column ? 5 : 6) {
                    metaLine(item: item, preview: preview)
                    if let title = item.title, !title.isEmpty {
                        Text(title)
                            .font((column ? Font.subheadline : Font.callout).weight(.semibold))
                            .foregroundStyle(titleColor(item))
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let body = preview.body {
                        Text(body)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .lineLimit(3)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let draft = preview.draftSnippet {
                        draftQuote(draft)
                    }
                    if !preview.briefPills.isEmpty {
                        briefPillRow(pills: preview.briefPills, overflow: preview.briefOverflow)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityIdentifier("feedRow-\(row.id)")

            if store.failures[row.id] != nil || store.failedOutcome(item) != nil {
                FeedStatusLine(item: item, store: store)
            }

            if askingWhy {
                FeedDownPrompt(item: item, store: store, cancel: { askingWhy = false }, sent: { askingWhy = false })
            } else {
                FeedInlineActionsRow(
                    item: item,
                    store: store,
                    needsAttention: preview.needsAttention,
                    runner: runner,
                    askWhy: { askingWhy = true }
                )
                .padding(.top, 2)
            }
        }
        .padding(.horizontal, column ? 13 : 14)
        .padding(.vertical, column ? 11 : 12)
        .background(cardBackground, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .strokeBorder(borderColor(preview: preview), lineWidth: selected ? 1.5 : 1)
        }
        .opacity(faint ? 0.6 : 1)
    }

    @ViewBuilder
    private func metaLine(item: Studio.FeedItem, preview: FeedCardPreview) -> some View {
        HStack(alignment: .center, spacing: 6) {
            Circle()
                .fill(dotColor(item: item, needsAttention: preview.needsAttention))
                .frame(width: 7, height: 7)
                .accessibilityHidden(true)

            if let timedWhen {
                Text(timedWhen.when)
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .foregroundStyle(timedWhen.overdue ? AnyShapeStyle(look.error) : AnyShapeStyle(.primary))
                    .fixedSize()
                if let soon = timedWhen.soon {
                    Text(soon)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(look.success)
                        .fixedSize()
                }
                let pub = FeedHomeFormat.publisher(item)
                if !pub.isEmpty {
                    Text("· \(pub)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            } else {
                Text(FeedCardPreview.sourceLabel(for: item))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            if let botName, !botName.isEmpty {
                Text(botName)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1.5)
                    .background(.fill.tertiary, in: Capsule())
                    .fixedSize()
                    .accessibilityIdentifier("feedBotBadge-\(row.id)")
            }

            if let progress = FeedHomeFormat.progress(item) {
                FeedRowTag(text: progress)
                    .fixedSize()
            } else if preview.hasDraft {
                Text("Draft ready")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(look.success)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1.5)
                    .background(look.success.opacity(0.14), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    .fixedSize()
            }

            Spacer(minLength: 4)

            if selected && column {
                Text("Open →")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(look.accentText)
                    .fixedSize()
                    .accessibilityLabel("Open")
            }

            if let age, !age.isEmpty {
                Text(age)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .fixedSize()
            }
        }
    }

    private func draftQuote(_ text: String) -> some View {
        HStack(spacing: 0) {
            Text("Draft: ").fontWeight(.semibold) + Text(text)
        }
        .font(.caption)
        .foregroundStyle(.primary.opacity(0.85))
        .lineLimit(2)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, 7)
        .padding(.leading, 10)
        .padding(.trailing, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.fill.quaternary, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(alignment: .leading) {
            UnevenRoundedRectangle(topLeadingRadius: 9, bottomLeadingRadius: 9)
                .fill(look.success)
                .frame(width: 2.5)
        }
        .accessibilityIdentifier("feedCardDraft-\(row.id)")
    }

    private func briefPillRow(pills: [FeedCardPreview.SectionPill], overflow: Int) -> some View {
        FlowLayout(spacing: 6) {
            ForEach(pills) { pill in
                let tint = FeedBriefAccent.color(pill.accent, look: look)
                Text(pill.title)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(tint)
                    .lineLimit(1)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            if overflow > 0 {
                Text("+\(overflow)")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(.fill.tertiary, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
        }
        .accessibilityIdentifier("feedCardBriefPills-\(row.id)")
    }

    private func dotColor(item: Studio.FeedItem, needsAttention: Bool) -> Color {
        if needsAttention { return look.needsYou }
        switch item.kind {
        case .email, .waiting, .github_pr: return Color(.systemBlue)
        case .brief, .digest, .text: return Color(.systemPurple)
        case .event, .invite, .task: return look.success
        default: return Color(.secondaryLabel)
        }
    }

    private func titleColor(_ item: Studio.FeedItem) -> Color {
        if timedWhen != nil || item.unread != false { return .primary }
        return .primary.opacity(0.84)
    }

    private var cardBackground: Color {
        if selected { return look.accent.opacity(0.12) }
        return Color(.secondarySystemGroupedBackground).opacity(look.showsScene ? 0.85 : 0.96)
    }

    private func borderColor(preview: FeedCardPreview) -> Color {
        if selected { return look.accent.opacity(0.55) }
        if preview.needsAttention { return look.needsYou.opacity(0.4) }
        return Color.primary.opacity(0.09)
    }
}
