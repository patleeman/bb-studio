import SwiftUI

/// A reminder or to-do (2b): its text, due date, notes, and a checklist
/// whose ticks are edits (`checklist.<n>.done`).
struct FeedTaskBody: View {
    let context: FeedContext
    let payload: Studio.FeedTaskPayload
    @Environment(\.look) private var look

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: "circle").foregroundStyle(.secondary)
                FeedTitle(text: payload.text ?? "")
            }
            if let due = FeedTime.date(payload.due) {
                FeedPill(text: "Due " + due.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day()),
                         tint: due < Date().addingTimeInterval(86_400) ? look.error : nil)
            }
            if let notes = payload.notes, !notes.isEmpty {
                FeedMarkdown(markdown: notes, lines: context.full ? nil : 2).font(.subheadline).foregroundStyle(.secondary)
            }
            if context.full, let checklist = payload.checklist, !checklist.isEmpty {
                ForEach(Array(checklist.enumerated()), id: \.offset) { index, entry in
                    FeedChecklistRow(context: context, index: index, text: entry.text ?? "", done: entry.done ?? false)
                }
            }
        }
    }
}

struct FeedChecklistRow: View {
    let context: FeedContext
    let index: Int
    let text: String
    let done: Bool

    private var key: String { "checklist.\(index).done" }
    private var checked: Bool { context.store.edit(context.item, key)?.boolValue ?? done }

    var body: some View {
        Button { context.store.setEdit(context.item, key, .bool(!checked)) } label: {
            HStack(spacing: 10) {
                Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                Text(text).strikethrough(checked).foregroundStyle(checked ? .secondary : .primary)
                Spacer(minLength: 0)
            }
            .frame(minHeight: 36)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(checked ? .isSelected : [])
        .accessibilityIdentifier("feedChecklist-\(index)")
    }
}

/// The digest (2c): what was handled, each entry with Undo where it can be
/// undone (the `undo` action with edits `{ entry }`).
struct FeedDigestBody: View {
    let context: FeedContext
    let payload: Studio.FeedDigestPayload
    @State private var undone: Set<String> = []

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            FeedTitle(text: context.item.title ?? "")
            if let summary = context.item.summary, !summary.isEmpty, context.full {
                Text(summary).font(.subheadline).foregroundStyle(.secondary)
            }
            Text(payload.period.map { "Handled for you · \($0)" } ?? "Handled for you").font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
            let entries = payload.entries ?? []
            ForEach(Array(entries.prefix(context.full ? entries.count : 3).enumerated()), id: \.offset) { _, entry in
                FeedDigestEntry(entry: entry, undone: undone.contains(entry.id ?? ""), undoable: context.full && canUndo) { undo(entry) }
            }
            if !context.full, entries.count > 3 {
                Text("\(entries.count - 3) more").font(.footnote).foregroundStyle(.secondary)
            }
        }
    }

    /// Undo needs the publisher's `undo` action, as on the desktop.
    private var canUndo: Bool {
        let item = context.item
        return item.actions.map { $0.contains { $0.id == "undo" } }
            ?? (item.primary?.id == "undo" || (item.secondary ?? []).contains { $0.id == "undo" })
    }

    private func undo(_ entry: Studio.FeedDigestPayloadEntriesItem) {
        guard let id = entry.id else { return }
        undone.insert(id)
        Task { await context.store.act(context.item, action: "undo", extra: ["entry": .string(id)]) }
    }
}

struct FeedDigestEntry: View {
    let entry: Studio.FeedDigestPayloadEntriesItem
    let undone: Bool
    /// Undo shows whole only: Home's card is one button that opens it.
    let undoable: Bool
    let undo: () -> Void
    @Environment(\.look) private var look

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "checkmark").font(.caption.weight(.bold)).foregroundStyle(look.success)
            Text(entry.text ?? "").font(.subheadline).strikethrough(undone).foregroundStyle(undone ? .secondary : .primary)
            Spacer(minLength: 4)
            if undoable, entry.undoable == true {
                Button(undone ? "Undoing…" : "Undo", action: undo)
                    .font(.footnote.weight(.medium)).tint(look.accent).disabled(undone)
                    .buttonStyle(.borderless)
                    .frame(minHeight: 32)
                    .accessibilityIdentifier("feedDigestUndo-\(entry.id ?? "")")
            }
        }
    }
}

/// A proposed change (2c): the record, then each field, before → after.
struct FeedDiffBody: View {
    let context: FeedContext
    let payload: Studio.FeedDiffPayload

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            FeedTitle(text: context.item.title ?? "")
            Text(payload.target?.label ?? "").font(.footnote.monospaced()).foregroundStyle(.secondary).lineLimit(1)
            let changes = payload.changes ?? []
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(changes.prefix(context.full ? changes.count : 4).enumerated()), id: \.offset) { _, change in
                    FeedDiffRow(change: change)
                }
            }
            .padding(10)
            .background(.fill.quaternary, in: .rect(cornerRadius: 10))
        }
    }
}

struct FeedDiffRow: View {
    let change: Studio.FeedDiffPayloadChangesItem
    @Environment(\.look) private var look

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(change.field ?? "").font(.footnote).foregroundStyle(.secondary).frame(width: 72, alignment: .leading).lineLimit(1)
            Text(change.before ?? "None").font(.footnote).strikethrough().foregroundStyle(.secondary).lineLimit(2)
            Image(systemName: "arrow.right").font(.caption2).foregroundStyle(.secondary)
            Text(change.after ?? "None").font(.footnote.weight(.semibold)).foregroundStyle(look.success).lineLimit(2)
        }
        .accessibilityElement(children: .combine)
    }
}

/// A pattern turned into a schedule (2d): what was noticed, when it happened,
/// and the schedule to create, its timing editable (`schedule`).
struct FeedScheduleBody: View {
    let context: FeedContext
    let payload: Studio.FeedSuggestedSchedulePayload

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            FeedTitle(text: context.item.title ?? payload.pattern ?? "")
            if let examples = payload.examples, !examples.isEmpty {
                HStack(spacing: 6) {
                    ForEach(Array(examples.prefix(4).enumerated()), id: \.offset) { _, run in
                        if let at = FeedTime.date(run.at) {
                            Text(at.formatted(.dateTime.month(.abbreviated).day())).font(.caption).monospacedDigit()
                                .padding(.horizontal, 6).padding(.vertical, 3)
                                .background(.fill.quaternary, in: .capsule)
                        }
                    }
                }
            }
            if context.full {
                Text(payload.pattern ?? "").font(.subheadline).foregroundStyle(.secondary)
                FeedScheduleField(context: context, original: payload.schedule ?? "")
                if let prompt = payload.prompt {
                    FeedDraftEditor(context: context, key: "prompt", original: prompt, label: "What runs", placeholder: "What runs")
                }
            } else {
                Label(context.store.editText(context.item, "schedule") ?? payload.schedule ?? "", systemImage: "clock")
                    .font(.subheadline)
            }
        }
    }
}

struct FeedScheduleField: View {
    let context: FeedContext
    let original: String
    @FocusState private var focused: Bool
    @Environment(\.feedEditing) private var editing

    var body: some View {
        LabeledContent("Runs") {
            TextField("Every weekday at 9:00", text: Binding(
                get: { context.store.editText(context.item, "schedule") ?? original },
                set: { context.store.setEdit(context.item, "schedule", .string($0)) }))
                .multilineTextAlignment(.trailing)
                .focused($focused)
                .modifier(FeedEditingFocus(focused: $focused, editing: editing))
                .accessibilityIdentifier("feedSchedule")
        }
        .font(.subheadline)
        .padding(10)
        .background(.fill.quaternary, in: .rect(cornerRadius: 10))
    }
}

/// A worker's question (2d): the options, one chosen (the suggested one
/// first), and "Something else…" where allowed. The answer travels as
/// edits `{ choice, note? }`.
struct FeedDecisionBody: View {
    let context: FeedContext
    let payload: Studio.FeedDecisionPayload

    /// The store's value, which is the recommended option until the user picks: what's shown chosen is what Answer sends.
    private var choice: String? { context.store.editText(context.item, "choice") }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            FeedTitle(text: payload.question ?? context.item.title ?? "")
            if let text = payload.context, !text.isEmpty {
                FeedMarkdown(markdown: text, lines: context.full ? nil : 2).font(.subheadline).foregroundStyle(.secondary)
            }
            ForEach(Array((payload.options ?? []).enumerated()), id: \.offset) { _, option in
                FeedDecisionOption(option: option, chosen: option.id == choice, suggested: option.id == payload.recommended,
                                   detail: context.full) { choose(option.id) }
            }
            if payload.allowOther == true, context.full {
                FeedDecisionOther(context: context, chosen: choice == "other") { choose("other") }
            }
        }
    }

    private func choose(_ id: String?) {
        guard let id else { return }
        context.store.setEdit(context.item, "choice", .string(id))
    }
}

struct FeedDecisionOption: View {
    let option: Studio.FeedDecisionPayloadOptionsItem
    let chosen: Bool
    let suggested: Bool
    let detail: Bool
    let choose: () -> Void
    @Environment(\.look) private var look

    var body: some View {
        // On Home's card (one button that opens it) the options are only shown.
        if detail {
            Button(action: choose) { label }
                .buttonStyle(.plain)
                .accessibilityAddTraits(chosen ? .isSelected : [])
                .accessibilityIdentifier("feedOption-\(option.id ?? "")")
        } else {
            label
        }
    }

    private var label: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: chosen ? "largecircle.fill.circle" : "circle").foregroundStyle(chosen ? look.accent : .secondary)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(option.label ?? "").font(.subheadline.weight(.medium))
                    if suggested { FeedPill(text: "Suggested") }
                }
                if detail, let text = option.detail, !text.isEmpty {
                    Text(text).font(.footnote).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, detail ? 6 : 1)
        .frame(minHeight: detail ? 44 : 0)
        .contentShape(.rect)
    }
}

struct FeedDecisionOther: View {
    let context: FeedContext
    let chosen: Bool
    let choose: () -> Void
    @FocusState private var focused: Bool
    @Environment(\.feedEditing) private var editing

    var body: some View {
        TextField("Something else…", text: Binding(
            get: { context.store.editText(context.item, "note") ?? "" },
            set: {
                context.store.setEdit(context.item, "note", .string($0))
                if !chosen { choose() }
            }), axis: .vertical)
            .font(.subheadline)
            .padding(10)
            .background(.fill.quaternary, in: .rect(cornerRadius: 10))
            .focused($focused)
            .modifier(FeedEditingFocus(focused: $focused, editing: editing))
            .accessibilityIdentifier("feedOther")
    }
}

/// Markdown, for anything with a ready action and no richer shape. An
/// update's HTML is its body when the item shows whole; Home's card keeps
/// the Markdown's first lines.
struct FeedTextBody: View {
    let title: String
    let markdown: String
    var html: String? = nil
    let full: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            FeedTitle(text: title)
            if full, let html {
                FeedHTMLView(html: html)
            } else {
                FeedMarkdown(markdown: markdown, lines: full ? nil : 4).font(.subheadline)
            }
        }
    }
}

/// A plain text field on a pushed item, tied to the screen's editing state:
/// focused, the bar turns to Done and the primary; Done gives the keyboard back.
struct FeedEditingFocus: ViewModifier {
    var focused: FocusState<Bool>.Binding
    let editing: Binding<Bool>

    func body(content: Content) -> some View {
        content
            .onChange(of: focused.wrappedValue) { _, now in if now != editing.wrappedValue { editing.wrappedValue = now } }
            .onChange(of: editing.wrappedValue) { _, now in if !now, focused.wrappedValue { focused.wrappedValue = false } }
    }
}
