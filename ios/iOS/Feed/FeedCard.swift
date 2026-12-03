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
