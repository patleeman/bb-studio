import SwiftUI

extension EnvironmentValues {
    /// The pushed item's draft has the keyboard: its bar shows Done and Send above it.
    @Entry var feedEditing: Binding<Bool> = .constant(false)
}

/// A draft the user can change in place (2a, 3b). On Home's card it's three
/// lines; whole, it is the shared composer's field, and its edits travel
/// with the primary action. "Undo edits" puts the publisher's draft back.
struct FeedDraftEditor: View {
    let context: FeedContext
    let key: String
    let original: String
    var label = "Your reply"
    var placeholder = "Reply"
    @Environment(\.feedEditing) private var editing
    @Environment(\.look) private var look

    private var text: String { context.store.editText(context.item, key) ?? original }
    private var edited: Bool { text != original }

    var body: some View {
        if context.full {
            VStack(alignment: .leading, spacing: 6) {
                header
                ComposerField(text: binding, focused: editing, placeholder: placeholder, maxLines: 30) { _ in }
                    .background(.fill.quaternary, in: .rect(cornerRadius: 10))
                    .accessibilityIdentifier("feedDraft")
            }
        } else {
            FeedSunken { Text(text).font(.subheadline).lineLimit(3) }
                .accessibilityIdentifier("feedDraft")
        }
    }

    private var header: some View {
        HStack(spacing: 6) {
            Text(label).font(.footnote.weight(.semibold))
            Text(edited ? "Edited · goes out with \(context.item.cardActions.first?.label ?? "Send")" : editing.wrappedValue ? "" : "Tap to edit")
                .font(.footnote).foregroundStyle(.secondary).lineLimit(1)
            Spacer(minLength: 4)
            if edited {
                Button("Undo edits") { context.store.setEdit(context.item, key, .string(original)) }
                    .font(.footnote.weight(.medium)).tint(look.accent)
                    .accessibilityIdentifier("feedUndoEdits")
            }
        }
    }

    private var binding: Binding<String> {
        Binding(get: { text }, set: { context.store.setEdit(context.item, key, .string($0)) })
    }
}

/// Email (2a): drawn as mail. The sender, the subject, the latest message
/// (whole only) and the drafted reply, edited in place.
struct FeedEmailBody: View {
    let context: FeedContext
    let payload: Studio.FeedEmailPayload

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            FeedPersonLine(name: payload.from?.name ?? "", detail: payload.from?.address, at: FeedTime.date(payload.received))
            if !payload.replyElsewhere.isEmpty {
                Text("Reply goes to \(payload.replyElsewhere.joined(separator: ", "))")
                    .font(.footnote.weight(.medium)).foregroundStyle(.orange).accessibilityIdentifier("feedReplyTo")
            }
            Text(payload.subject ?? "").font(.headline)
            if context.full {
                if let size = payload.threadSize, size > 1 {
                    Text(size == 2 ? "1 earlier message" : "\(size - 1) earlier messages")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                if let body = payload.body, !body.isEmpty {
                    Text(body).font(.body).textSelection(.enabled).accessibilityIdentifier("feedEmailMessage")
                }
            }
            if let draft = payload.draft?.body {
                FeedDraftEditor(context: context, key: "draft.body", original: draft)
            } else if !context.full, let body = payload.body {
                Text(body).font(.subheadline).foregroundStyle(.secondary).lineLimit(3)
            }
        }
    }
}

/// Someone, with an avatar: a name, a quiet detail, and a time on the right.
struct FeedPersonLine: View {
    let name: String
    var detail: String?
    var at: Date?

    var body: some View {
        HStack(spacing: 10) {
            FeedAvatar(name: name)
            VStack(alignment: .leading, spacing: 1) {
                Text(name).font(.subheadline.weight(.semibold)).lineLimit(1)
                if let line = [detail, at.map { FeedTime.short($0) }].compactMap({ $0 }).joined(separator: " · ").nilIfEmpty {
                    Text(line).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// Waiting on someone (2b): what, since when, what you last said, and a nudge drafted.
struct FeedWaitingBody: View {
    let context: FeedContext
    let payload: Studio.FeedWaitingPayload

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            FeedTitle(text: context.item.title ?? payload.what ?? "")
            Text(sinceLine).font(.footnote).foregroundStyle(.secondary)
            if context.full, let what = payload.what, what != context.item.title {
                FeedSunken { Text(what).font(.subheadline).italic() }
            }
            if let draft = payload.draft?.body {
                FeedDraftEditor(context: context, key: "draft.body", original: draft, label: "Nudge", placeholder: "Nudge")
            }
        }
    }

    private var sinceLine: String {
        var parts = ["Waiting on \(payload.who?.name ?? "them")"]
        if let since = FeedTime.date(payload.since) { parts.append("since \(FeedTime.short(since))") }
        if let last = FeedTime.date(payload.lastContact) { parts.append("last contact \(FeedTime.short(last))") }
        return parts.joined(separator: " · ")
    }
}

/// A pull request reply (2c): the PR, its checks, the comment to answer
/// (with its file and line) and the reply drafted.
struct FeedPullRequestBody: View {
    let context: FeedContext
    let payload: Studio.FeedGithubPrPayload

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            FeedTitle(text: context.item.title ?? payload.title ?? "")
            HStack(spacing: 6) {
                if let state = payload.state { FeedPill(text: Self.stateName(state)) }
                Text("\(payload.repo ?? "") #\(payload.number ?? 0) · \(payload.title ?? "")")
                    .font(.footnote.monospaced()).foregroundStyle(.secondary).lineLimit(1)
            }
            if let checks = payload.checks { FeedChecksLine(checks: checks) }
            if let comment = payload.comment {
                FeedSunken {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(commentHeader(comment)).font(.footnote.weight(.semibold))
                        Text(comment.body ?? "").font(.subheadline).lineLimit(context.full ? nil : 3)
                    }
                }
            }
            if let draft = payload.draft?.body {
                FeedDraftEditor(context: context, key: "draft.body", original: draft)
            }
        }
    }

    private func commentHeader(_ comment: Studio.FeedGithubPrPayloadComment) -> String {
        let place = comment.path.map { path in comment.line.map { "\(path):\($0)" } ?? path }
        return [comment.author, place].compactMap { $0 }.joined(separator: " · ")
    }

    static func stateName(_ state: Studio.FeedGithubPrPayloadState) -> String {
        switch state {
        case .open: "Open"
        case .draft: "Draft"
        case .merged: "Merged"
        case .closed: "Closed"
        case .unknown(let value): value.capitalized
        }
    }
}

struct FeedChecksLine: View {
    let checks: Studio.FeedGithubPrPayloadChecks
    @Environment(\.look) private var look

    var body: some View {
        HStack(spacing: 10) {
            if let passed = checks.passed, passed > 0 { Label("\(passed) passed", systemImage: "checkmark.circle").foregroundStyle(look.success) }
            if let failed = checks.failed, failed > 0 { Label("\(failed) failed", systemImage: "xmark.circle").foregroundStyle(look.error) }
            if let pending = checks.pending, pending > 0 { Label("\(pending) pending", systemImage: "circle.dotted").foregroundStyle(.secondary) }
        }
        .font(.footnote)
        .accessibilityElement(children: .combine)
    }
}

/// A small rounded tag: a PR's state, "Suggested", a due date.
struct FeedPill: View {
    let text: String
    var tint: Color?
    @Environment(\.look) private var look

    var body: some View {
        Text(text)
            .font(.caption.weight(.semibold))
            .padding(.horizontal, 7).padding(.vertical, 2)
            .foregroundStyle(tint ?? look.accent)
            .background((tint ?? look.accent).opacity(0.15), in: .capsule)
    }
}

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
