import SwiftUI

/// A news brief: the title, the lead as a headline, then each section under
/// its accented label with its items as cards (a bold title, the summary's
/// inline Markdown, a source chip and link buttons that open in the browser).
/// On Home's card, a preview: the lead and the count.
struct FeedBriefBody: View {
    let context: FeedContext
    let payload: Studio.FeedBriefPayload

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            FeedTitle(text: context.item.title ?? "")
            if let lead = payload.lead, !lead.isEmpty {
                Text(lead)
                    .font(.title3.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("feedBriefLead")
            }
            if context.full {
                ForEach(Array(sections.enumerated()), id: \.offset) { _, section in FeedBriefSection(section: section) }
            } else if let line = FeedHomeFormat.briefLine(context.item) {
                Text(line).font(.subheadline).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feedBrief")
    }

    private var sections: [Studio.FeedBriefPayloadSectionsItem] { (payload.sections ?? []).filter { $0.items?.isEmpty == false } }
}

/// A brief section's accent: green, amber and red from the theme; blue,
/// violet and gray from the system, which follow light and dark.
enum FeedBriefAccent {
    static func color(_ accent: Studio.FeedBriefPayloadSectionsItemAccent?, look: Look) -> Color {
        switch accent {
        case .blue: Color(.systemBlue)
        case .green: look.success
        case .amber: look.warningText
        case .violet: Color(.systemPurple)
        case .red: look.error
        case .gray, .unknown, nil: Color(.secondaryLabel)
        }
    }
}

/// One section: its label in its accent, the item count, then the item cards.
struct FeedBriefSection: View {
    let section: Studio.FeedBriefPayloadSectionsItem
    @Environment(\.look) private var look

    var body: some View {
        let accent = FeedBriefAccent.color(section.accent, look: look)
        let items = section.items ?? []
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                Circle().fill(accent).frame(width: 7, height: 7)
                Text((section.label ?? "").uppercased())
                    .font(.caption.weight(.semibold)).tracking(0.6).foregroundStyle(accent)
                Spacer(minLength: 6)
                Text("\(items.count)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            .padding(.top, 6)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in FeedBriefItemCard(item: item, accent: accent) }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feedBriefSection")
    }
}

/// One item: a card with an accent edge.
struct FeedBriefItemCard: View {
    let item: Studio.FeedBriefPayloadSectionsItemItemsItem
    let accent: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(item.title ?? "").font(.body.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
            if let summary = item.summary, !summary.isEmpty {
                Text(FeedBriefText.inline(summary))
                    .font(.subheadline)
                    .foregroundStyle(.primary.opacity(0.85))
                    .fixedSize(horizontal: false, vertical: true)
            }
            if item.source?.isEmpty == false || !links.isEmpty {
                FlowLayout(spacing: 6) {
                    if let source = item.source, !source.isEmpty { FeedBriefSource(text: source) }
                    ForEach(Array(links.enumerated()), id: \.offset) { _, link in FeedBriefLink(label: link.label, url: link.url) }
                }
                .padding(.top, 4)
            }
        }
        .padding(.vertical, 12)
        .padding(.leading, 15)
        .padding(.trailing, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.fill.quaternary, in: .rect(cornerRadius: 12))
        .overlay(alignment: .leading) { UnevenRoundedRectangle(topLeadingRadius: 12, bottomLeadingRadius: 12).fill(accent).frame(width: 3) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feedBriefItem")
    }

    private var links: [(label: String, url: URL)] {
        (item.links ?? []).compactMap { link in
            guard let label = link.label, let url = FeedBriefText.https(link.url) else { return nil }
            return (label, url)
        }
    }
}

struct FeedBriefSource: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.caption.weight(.medium)).foregroundStyle(.secondary).lineLimit(1)
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(.fill.tertiary, in: .capsule)
            .accessibilityLabel("Source: \(text)")
    }
}

/// A link button: it opens in the browser.
struct FeedBriefLink: View {
    let label: String
    let url: URL
    @Environment(\.openURL) private var openURL

    var body: some View {
        Button { openURL(url) } label: {
            Label(label, systemImage: "arrow.up.right").font(.caption.weight(.medium)).lineLimit(1)
        }
        .buttonStyle(.bordered)
        .buttonBorderShape(.capsule)
        .controlSize(.small)
        .accessibilityIdentifier("feedBriefLink")
    }
}

/// A brief's words: a summary's inline Markdown (bold, italic, code, https
/// links; block syntax stays text), and the https check its links pass.
enum FeedBriefText {
    static func inline(_ markdown: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace, failurePolicy: .returnPartiallyParsedIfPossible)
        guard var text = try? AttributedString(markdown: markdown, options: options) else { return AttributedString(markdown) }
        // Only https links stay links; any other keeps its label as text.
        for run in text.runs where run.link != nil && https(run.link?.absoluteString) == nil {
            text[run.range].link = nil
        }
        return text
    }

    static func https(_ string: String?) -> URL? {
        guard let string, let url = URL(string: string), url.scheme?.lowercased() == "https", url.host?.isEmpty == false else { return nil }
        return url
    }
}
