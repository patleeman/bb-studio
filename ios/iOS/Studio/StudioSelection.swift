import SwiftUI

extension StudioView {
    // MARK: Selection

    var selectionBar: some View {
        let items = selected
        let archivable = !items.isEmpty && items.allSatisfy { store.info($0)?.canArchive == true }
        let restoring = !items.isEmpty && items.allSatisfy(\.archived)
        // Add-on actions work when everything picked is the same kind.
        let kinds = Set(items.map { "\($0.pluginId):\($0.kind)" })
        let actions = kinds.count == 1 ? store.info(items[0])?.actions ?? [] : []
        return HStack(spacing: 0) {
            if archivable {
                barButton(restoring ? "Restore" : "Archive", restoring ? "tray.and.arrow.up" : "archivebox") {
                    Task { await bulk(restoring ? "Restored" : "Archived") { await store.archive(items, !restoring, client: client) } }
                }
            }
            Menu {
                ForEach(moveChoices, id: \.id) { choice in
                    Button(choice.name) {
                        Task {
                            await bulk(choice.id.flatMap { store.projectNames[$0] }.map { "Moved to \($0)" } ?? "Moved out of projects") {
                                await store.move(items, to: choice.id, client: client)
                            }
                        }
                    }
                }
            } label: { barLabel("Move", "folder") }
            if store.supportsTags {
                Menu {
                    ForEach(store.tags) { tag in
                        Button { Task { await attempt { try await store.toggle(tag, on: items, client: client) } } } label: {
                            if items.allSatisfy({ $0.tags?.contains(tag.id) == true }) { Label(tag.name, systemImage: "checkmark") } else { Text(tag.name) }
                        }
                    }
                    Button { taggingSelected = true } label: { Label("New Tag…", systemImage: "plus") }
                } label: { barLabel("Tags", "tag") }
            }
            if !actions.isEmpty {
                Menu {
                    ForEach(actions, id: \.id) { action in
                        Button(action.label.replacingOccurrences(of: "{count}", with: "\(items.count)")) {
                            Task { await run(action, on: items) }
                        }
                    }
                } label: { barLabel("More", "ellipsis.circle") }
            }
            barButton("Delete", "trash", role: .destructive) { deletingSelected = true }
        }
        .disabled(items.isEmpty)
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .glassEffect(in: .capsule)
        .padding(.horizontal)
        .padding(.bottom, 4)
        .accessibilityIdentifier("studioSelectionBar")
    }

    private func barLabel(_ title: String, _ symbol: String) -> some View {
        VStack(spacing: 3) {
            Image(systemName: symbol).font(.body)
            Text(title).font(.caption2)
        }
        .frame(maxWidth: .infinity, minHeight: 44)
        .contentShape(.rect)
    }

    private func barButton(_ title: String, _ symbol: String, role: ButtonRole? = nil, action: @escaping () -> Void) -> some View {
        Button(role: role, action: action) { barLabel(title, symbol) }
            .buttonStyle(.plain)
            .foregroundStyle(role == .destructive ? Color.red : .accentColor)
            .accessibilityLabel(title)
    }

    func endSelecting() {
        withAnimation { editMode = .inactive }
        selection = []
    }

    /// A bulk change: says what happened, or what didn't work.
    func bulk(_ done: String, _ change: () async -> [String]) async {
        let count = selection.count
        let failures = await change()
        if failures.isEmpty {
            flash("\(done) \(count) item\(count == 1 ? "" : "s")")
            endSelecting()
        } else {
            flash(failures.count == 1 ? failures[0] : "\(failures.count) couldn't be changed: \(failures[0])")
        }
    }

    func attempt(_ change: () async throws -> Void) async {
        do { try await change() } catch { flash(BBClient.describe(error, server: client.baseURL)) }
    }

    func addTag(_ name: String, toSelected items: [StudioItem]) async {
        await attempt {
            let tag = try await client.createStudioTag(name)
            await store.load(client)
            let fresh = store.items.filter { item in items.contains { $0.id == item.id } }
            if !fresh.allSatisfy({ $0.tags?.contains(tag.id) == true }) {
                try await store.toggle(tag, on: fresh, client: client)
            }
            flash("Tagged \(name)")
        }
    }

    private func run(_ action: StudioKindInfo.Action, on items: [StudioItem]) async {
        guard let pluginId = items.first?.pluginId else { return }
        do {
            let result = try await client.studioAction(pluginId: pluginId, action: action.id, ids: items.map(\.itemId))
            if action.result == "copy", let text = result.text, !text.isEmpty {
                UIPasteboard.general.string = text
                flash(result.message ?? "Copied")
            } else {
                flash(result.message ?? "Done")
            }
            endSelecting()
        } catch {
            flash(BBClient.describe(error, server: client.baseURL))
        }
    }

    func flash(_ message: String) {
        notice = message
        Task {
            try? await Task.sleep(for: .seconds(2.5))
            if notice == message { notice = nil }
        }
    }
}
