import SwiftUI

extension StudioView {
    /// Sheets, tag alerts, and delete confirmation dialogs.
    var withDialogs: some View {
        withChrome
        .task(id: query) { await search() }
        .refreshable { await store.load(client) }
        .task(id: app.serverURL) {
            store.restore()
            store.attach(app)
            await store.load(client)
        }
        .onAppear { store.appeared(client) }
        .onDisappear { store.disappeared() }
        .sheet(item: $recordingKind) { kind in
            DictationView(threadId: nil, autoStart: true, kind: kind)
                .onDisappear { Task { await store.load(client) } }
        }
        .sheet(isPresented: $dictatingPage) {
            DictationView(threadId: nil, autoStart: true, insertLabel: ("Create Page", "doc.richtext")) { text in
                Task { await createPage(text) }
            }
        }
        .alert("New Tag", isPresented: Binding(get: { tagging != nil }, set: { if !$0 { tagging = nil } })) {
            TextField("Name", text: $newTag)
            Button("Cancel", role: .cancel) { newTag = "" }
            Button("Add") {
                guard let item = tagging else { return }
                let name = newTag.trimmingCharacters(in: .whitespacesAndNewlines)
                newTag = ""
                guard !name.isEmpty else { return }
                Task { await addTag(name, to: item) }
            }
        } message: {
            Text("Tags work across every kind of Studio item.")
        }
        .alert("New Tag", isPresented: $taggingSelected) {
            TextField("Name", text: $newTag)
            Button("Cancel", role: .cancel) { newTag = "" }
            Button("Add") {
                let name = newTag.trimmingCharacters(in: .whitespacesAndNewlines)
                newTag = ""
                guard !name.isEmpty else { return }
                Task { await addTag(name, toSelected: selected) }
            }
        } message: {
            Text("Adds it to the \(selection.count) selected items.")
        }
        .alert("Rename Tag", isPresented: Binding(get: { renamingTag != nil }, set: { if !$0 { renamingTag = nil } })) {
            TextField("Name", text: $newTag)
            Button("Cancel", role: .cancel) { newTag = "" }
            Button("Rename") {
                guard let tag = renamingTag else { return }
                let name = newTag.trimmingCharacters(in: .whitespacesAndNewlines)
                newTag = ""
                guard !name.isEmpty, name != tag.name else { return }
                Task { await attempt { try await store.renameTag(tag, to: name, client: client) } }
            }
        }
        .confirmationDialog(
            "Delete the tag \u{201C}\(deletingTag?.name ?? "")\u{201D}?",
            isPresented: Binding(get: { deletingTag != nil }, set: { if !$0 { deletingTag = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete Tag", role: .destructive) {
                guard let tag = deletingTag else { return }
                if tagFilter == tag.id { tagFilter = nil }
                Task { await attempt { try await store.deleteTag(tag, client: client) } }
            }
        } message: {
            Text("It comes off every item. The items stay.")
        }
        .confirmationDialog(
            "Delete \(selection.count) items?", isPresented: $deletingSelected, titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) { Task { await bulk("Deleted") { await store.delete(selected, client: client) } } }
        } message: {
            Text(selected.contains { $0.kind == "page" } ? "Sub-pages of any pages go too. This can't be undone." : "This can't be undone.")
        }
        .confirmationDialog(
            "Delete \u{201C}\(deleting?.displayTitle ?? "")\u{201D}?",
            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                guard let item = deleting else { return }
                Task { await delete(item) }
            }
        } message: {
            Text(deleting?.kind == "page" ? "Its sub-pages go too. This can't be undone." : "This can't be undone.")
        }
    }
}
