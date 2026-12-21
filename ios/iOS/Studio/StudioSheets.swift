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
