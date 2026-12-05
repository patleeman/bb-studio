import SwiftUI

/// A design's comments, as the desktop's drawer: Open | Resolved, each with
/// its pin's number, screen and element, its sketch and its replies; tap one
/// to see it pinned on its screen with its thread open; Send to Agent,
/// Resolve or Reopen, and Delete.
struct DesignCommentsSheet: View {
    @ObservedObject var model: DesignModel
    /// Opens the player at a comment's screen with its pin active.
    let show: (DesignComment) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var resolved = false
    @State private var error: String?

    private var shown: [DesignComment] { model.comments.filter { $0.resolved == resolved } }

    var body: some View {
        NavigationStack {
            List {
                if let error { Text(error).font(.footnote).foregroundStyle(.red) }
                ForEach(shown) { comment in
                    Button {
                        dismiss()
                        show(comment)
                    } label: {
                        DesignCommentRow(comment: comment)
                    }
                    .foregroundStyle(.primary)
                    .swipeActions(edge: .trailing) { actions(comment) }
                    .contextMenu { actions(comment) }
                    .accessibilityIdentifier("designComment-\(comment.number)")
                }
            }
            .overlay {
                if shown.isEmpty {
                    ContentUnavailableView(resolved ? "No resolved comments" : "No open comments", systemImage: "text.bubble",
                                           description: Text(resolved ? "" : "Open a screen and long-press a spot to pin a comment, or sketch on it."))
                }
            }
            .navigationTitle("Comments")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .principal) {
                    Picker("Show", selection: $resolved) {
                        Text("Open (\(model.openComments.count))").tag(false)
                        Text("Resolved").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("designCommentsFilter")
                }
            }
            .refreshable { await model.load() }
        }
    }

    @ViewBuilder private func actions(_ comment: DesignComment) -> some View {
        if !comment.sent, !comment.resolved, model.design?.threadId != nil {
            Button { act { try await $0.sendDesignComment(comment.id) } } label: { Label("Send to Agent", systemImage: "paperplane") }
                .tint(.blue)
        }
        Button { act { try await $0.resolveDesignComment(comment.id, resolved: !comment.resolved) } } label: {
            Label(comment.resolved ? "Reopen" : "Resolve", systemImage: comment.resolved ? "arrow.uturn.backward" : "checkmark.circle")
        }
        .tint(.green)
        Button(role: .destructive) { act { try await $0.deleteDesignComment(comment.id) } } label: { Label("Delete", systemImage: "trash") }
    }

    private func act(_ change: @escaping (BBClient) async throws -> Void) {
        Task { error = await model.run(change) }
    }
}

private struct DesignCommentRow: View {
    let comment: DesignComment

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            DesignPinBadge(number: comment.number, sent: comment.sent, resolved: comment.resolved)
                .scaleEffect(0.8)
                .frame(width: 28, height: 28)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(comment.summary).font(.subheadline).lineLimit(4)
                Text(note).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                if let last = comment.replies.last {
                    Label("\(comment.replies.count == 1 ? "1 reply" : "\(comment.replies.count) replies") · \(last.fromAgent ? "Agent" : "You"): \(last.body)",
                          systemImage: "arrowshape.turn.up.left")
                        .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }

    /// The desktop's line: "Pin 3 · 1a · step · Sent to the agent", with what it's on.
    private var note: String {
        var parts = ["Pin \(comment.number)", comment.screenId]
        if !comment.step.isEmpty { parts.append(comment.step) }
        if comment.sent { parts.append("Sent to the agent") }
        return "\(parts.joined(separator: " · "))\n\(DesignPins.label(comment))"
    }
}
