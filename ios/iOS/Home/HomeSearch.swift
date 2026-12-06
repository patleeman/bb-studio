import SwiftUI

/// The Search tab: conversations, workers, the Bot's places, Studio's items
/// and project threads, from the native search field. A conversation or a
/// place opens in its own tab; anything else pushes here.
struct HomeSearchView: View {
    let bot: BotSpace
    @ObservedObject var store: BotSpacesStore
    @ObservedObject private var router = Router.shared
    @EnvironmentObject private var app: AppModel
    @State private var query = ""
    @StateObject private var projects = HomeProjects()
    @State private var studio: [Studio.SearchAllOutputItem] = []
    @Environment(\.shellColumn) private var column

    private var trimmed: String { query.trimmingCharacters(in: .whitespaces) }

    var body: some View {
        List {
            if column {
                ShellSearchField(text: $query, prompt: "Conversations, Memory and Library", id: "searchColumnField")
                    .listRowSeparator(.hidden)
            }
            if !trimmed.isEmpty {
                HomeSearchResults(bot: bot, store: store, query: query, studio: studio,
                                  projects: projects.groups(query: query))
            }
        }
        .modifier(ShellListStyle())
        .scrollContentBackground(.hidden)
        .overlay {
            if trimmed.isEmpty, !column {
                ContentUnavailableView("Search", systemImage: "magnifyingglass",
                                       description: Text("Conversations, workers, Memory, Library and Studio's items."))
            }
        }
        .modifier(SearchChrome(query: $query))
        .task(id: trimmed) { await searchStudio() }
        .task(id: trimmed.isEmpty) {
            if !trimmed.isEmpty && !projects.loaded { await projects.load(client: app.client, bots: store.spaces?.bots ?? [bot]) }
        }
        .accessibilityIdentifier("search")
    }

    private func searchStudio() async {
        guard trimmed.count >= 2 else {
            if !studio.isEmpty { studio = [] }
            return
        }
        try? await Task.sleep(for: .milliseconds(300))
        guard !Task.isCancelled, let found = try? await app.client.studioSearchAll(trimmed), !Task.isCancelled else { return }
        studio = Array(found.prefix(12))
    }
}

/// Search's title and the native search field, on its own page. As the open
/// Duo's column it has no bar: the field is the list's first row.
private struct SearchChrome: ViewModifier {
    @Binding var query: String
    @Environment(\.shellColumn) private var column

    func body(content: Content) -> some View {
        if column {
            content
        } else {
            content
                .navigationTitle("Search")
                .navigationBarTitleDisplayMode(.large)
                .searchable(text: $query, prompt: "Conversations, Memory and Library")
        }
    }
}

/// What a search finds: conversations, workers, places, Studio's items and project threads.
struct HomeSearchResults: View {
    let bot: BotSpace
    @ObservedObject var store: BotSpacesStore
    let query: String
    let studio: [Studio.SearchAllOutputItem]
    let projects: [ProjectThreads.Group]
    @ObservedObject private var router = Router.shared

    var body: some View {
        let trimmed = query.trimmingCharacters(in: .whitespaces)
        let bots = store.spaces?.bots ?? [bot]
        let lines: [(botId: String, line: BotConversationLine)] = bots.flatMap { each in
            BotShell.lines(store.view(for: each.id))
                .filter { $0.title.localizedCaseInsensitiveContains(trimmed) }
                .map { (each.id, $0) }
        }
        let workers: [(botId: String, worker: BotWorker)] = bots.flatMap { each in
            (store.view(for: each.id)?.workers ?? [])
                .filter { $0.title.localizedCaseInsensitiveContains(trimmed) }
                .map { (each.id, $0) }
        }
        let places = [BotPage.memory, .library, .automations, .archive].filter { $0.title.localizedCaseInsensitiveContains(trimmed) }
        if !lines.isEmpty {
            Section("Conversations") {
                ForEach(lines, id: \.line.threadId) { entry in
                    HomeConversationRow(line: entry.line, current: false) { router.open(item: $0, botId: entry.botId) }
                }
            }
        }
        if !workers.isEmpty {
            Section("Workers") {
                ForEach(workers, id: \.worker.threadId) { entry in
                    HomeWorkerRow(worker: entry.worker, depth: 0) { router.open(item: $0, botId: entry.botId) }
                }
            }
        }
        if !places.isEmpty {
            Section("Places") {
                ForEach(places) { page in
                    Button { router.show(page) } label: { Label(page.title, systemImage: page.symbol) }
                        .accessibilityIdentifier("homePlace-\(page.rawValue)")
                }
            }
        }
        let items = studio.compactMap { item -> (Studio.SearchAllOutputItem, Route)? in
            guard item.kind != "thread", let href = item.href, let route = Route(href: href) else { return nil }
            return (item, route)
        }
        if !items.isEmpty {
            Section("Studio") {
                ForEach(items.indices, id: \.self) { index in
                    let (item, route) = items[index]
                    Button { router.searchPath = [route] } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.title ?? "Untitled").lineLimit(1)
                            if let text = item.snippet?.text, !text.isEmpty {
                                Text(text).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                    }
                    .tint(.primary)
                    .accessibilityIdentifier("homeStudioItem-\(index)")
                }
            }
        }
        if !projects.isEmpty {
            Section("Projects") {
                ForEach(projects) { group in
                    ForEach(group.lines) { line in
                        HomeProjectThread(line: line, project: group.name) { router.searchPath = [.thread(id: line.thread.id)] }
                    }
                }
            }
        }
    }
}
