import SwiftUI

/// Above the message that continued a handed-off Instant chat, as the
/// desktop draws it: the chat's earlier questions and answers ("Earlier in
/// Instant", open when the chat itself became the thread, folded when a new
/// thread took over; BB's timeline starts at the hand-off, so they show
/// nowhere else), then a hairline with "Handed off to Work · now a
/// conversation with <Bot>".
struct HandoffDivider: View {
    let mark: HandoffMark
    @State private var open: Bool?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !mark.earlier.isEmpty { earlier }
            HStack(spacing: 8) {
                line
                Text(mark.text)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .layoutPriority(1)
                line
            }
            .padding(.vertical, 4)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("handoffDivider")
        }
    }

    private var line: some View {
        Rectangle().fill(.separator).frame(height: 1 / UIScreen.main.scale).frame(maxWidth: .infinity)
    }

    private var isOpen: Bool { open ?? mark.inPlace }

    private var earlier: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.snappy(duration: 0.2)) { open = !isOpen }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: isOpen ? "chevron.down" : "chevron.right").font(.caption2.weight(.semibold))
                    Text("Earlier in Instant (\(mark.earlier.count))").font(.footnote.weight(.medium))
                }
                .foregroundStyle(.secondary)
                .frame(minHeight: 28)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("handoffEarlier")
            if isOpen {
                ForEach(Array(mark.earlier.enumerated()), id: \.offset) { _, exchange in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(exchange.question).font(.subheadline.weight(.medium))
                        Text(Self.inline(exchange.answer)).font(.subheadline).foregroundStyle(.secondary).lineLimit(4)
                    }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.fill.quaternary, in: .rect(cornerRadius: 12))
    }

    /// An answer's inline Markdown (bold, code, links) drawn, not shown as marks; plain text if it doesn't parse.
    static func inline(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text)
    }
}
