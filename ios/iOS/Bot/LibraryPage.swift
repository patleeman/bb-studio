import SwiftUI

/// Library as a full page (design 8e): every page, design, recording, drawing
/// and app the Bot made, newest first, filtered by kind. One line per item:
/// its title, its kind and when. An item opens pushed, in its own viewer.
struct LibraryPageView: View {
    let botId: String?
    @ObservedObject private var spaces = BotSpacesStore.shared
    @EnvironmentObject private var app: AppModel
    @State private var selectedScope: String?
    @State private var load = PageLoad<[BotLibraryItem]>()
    @State private var query = ""
    @State private var filter: LibraryPage.Filter = .all
    @State private var refreshed = 0
    @State private var making = false
    @Environment(\.shellColumn) private var column

    private var bots: [BotSpace] { spaces.spaces?.bots ?? [] }
    private var multiBot: Bool { bots.count > 1 }
    private var effectiveBotId: String? {
        guard multiBot else { return botId }
        return BotScope.defaultAll(chosen: selectedScope, bots: bots, fallback: botId ?? "")
    }
    private var isAll: Bool { multiBot && effectiveBotId == BotScope.all }
    private var botNames: [String: String] {
        guard isAll else { return [:] }
        return Dictionary(uniqueKeysWithValues: bots.map { ($0.id, $0.name) })
    }
    private var scopeBinding: Binding<String> {
        Binding(get: { effectiveBotId ?? BotScope.all }, set: { selectedScope = $0 })
    }
    private var scope: String { "\(app.client.baseURL.absoluteString)|\(effectiveBotId ?? "")" }

    var body: some View {
        List {
            if column { LibraryColumnTop(query: $query, making: making) { Task { await makePage() } } }
            if multiBot {
                BotScopePills(bots: bots, selection: scopeBinding, includeAll: true)
                    .padding(.horizontal, 16)
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 2, trailing: 0))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
            BotPageChips(choices: LibraryPage.Filter.allCases.map { ($0, $0.title) }, selection: $filter)
            if load.value != nil, let error = load.error {
                PageLoadErrorRow(message: error, id: "libraryRowRetry") { load.retry() }
            }
            if let items = load.value {
                LibrarySections(sections: LibraryPage.sections(items, query: query, filter: filter), empty: items.isEmpty, botNames: botNames)
            }
        }
        .listStyle(.plain)
        .overlay { LibraryLoadState(load: load) }
        .modifier(LibraryChrome(query: $query, making: making) { Task { await makePage() } })
        .refreshable {
            await load.reload()
            refreshed += 1
        }
        .sensoryFeedback(.selection, trigger: filter)
        .sensoryFeedback(.impact(weight: .light), trigger: refreshed)
        .task(id: scope) { start() }
        .onChange(of: effectiveBotId) { _, _ in
            query = ""
            filter = .all
        }
        .accessibilityIdentifier("library-page")
    }

    private func start() {
        #if DEBUG
        RenderCount.bump("library.open")
        #endif
        let (client, targetBotId) = (app.client, effectiveBotId)
        load.describe = { BBClient.describe($0, server: client.baseURL) }
        load.run(key: scope) { try await client.botLibrary(botId: targetBotId) }
    }

    /// + New page: a blank page, opened pushed for writing.
    private func makePage() async {
        making = true
        defer { making = false }
        do {
            let page = try await app.client.createPage(title: "Untitled", markdown: "")
            Router.shared.select(.page(id: page.id))
        } catch {
            app.flash("The page wasn't made: " + BBClient.describe(error, server: app.client.baseURL))
        }
    }
}

private struct LibrarySections: View {
    let sections: [LibraryPage.Section]
    let empty: Bool
    var botNames: [String: String] = [:]

    var body: some View {
        if sections.isEmpty {
            ContentUnavailableView(empty ? "Nothing yet" : "Nothing matches", systemImage: "books.vertical",
                                   description: Text(empty ? "Pages, designs, recordings, drawings and apps the Bot makes show here." : ""))
                .listRowSeparator(.hidden)
        }
        ForEach(sections) { section in
            Section(section.title) {
                ForEach(section.items) { item in
                    LibraryRow(item: item, botName: item.botId.flatMap { botNames[$0] })
                }
            }
        }
    }
}

private struct LibraryRow: View {
    let item: BotLibraryItem
    var botName: String? = nil
    @ObservedObject private var router = Router.shared
    @Environment(\.shellColumn) private var column

    var body: some View {
        if let route = item.route {
            Button { router.tab == .library ? router.select(route) : router.push(route) } label: {
                HStack {
                    LibraryRowLabel(item: item, botName: botName)
                    Spacer(minLength: 0)
                    if !column { Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary) }
                }
                .contentShape(.rect)
            }
            .tint(.primary)
            .listRowBackground(column && router.libraryPath.first == route ? Rectangle().fill(.fill.secondary) : nil)
            .accessibilityIdentifier("library-row-\(item.itemId)")
        } else {
            LibraryRowLabel(item: item, botName: botName).opacity(0.6)
                .accessibilityHint("Opens in BB on your Mac")
                .accessibilityIdentifier("library-row-\(item.itemId)")
        }
    }
}

/// The kind's glyph, the title (with subtle bot badge in All view), and "Kind · when" under it.
private struct LibraryRowLabel: View {
    let item: BotLibraryItem
    var botName: String? = nil

    var body: some View {
        let kind = StudioKind.of(item.studioKind)
        HStack(spacing: 12) {
            Image(systemName: kind.symbol)
                .font(.subheadline)
                .foregroundStyle(kind.tint)
                .frame(width: 34, height: 34)
                .background(kind.tint.opacity(0.12), in: .rect(cornerRadius: 8))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(item.title).lineLimit(1)
                    if let botName {
                        Text(botName)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(.fill.tertiary, in: .rect(cornerRadius: 4))
                            .accessibilityIdentifier("libraryBotBadge-\(item.itemId)")
                    }
                }
                Text(LibraryPage.meta(item)).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .combine)
    }
}

/// Library's title, its search in the bar's drawer and + New page in the bar,
/// on its own page. As the open Duo's column it has no bar: those sit at the
/// top of the list instead (`LibraryColumnTop`).
private struct LibraryChrome: ViewModifier {
    @Binding var query: String
    let making: Bool
    let make: () -> Void
    @Environment(\.shellColumn) private var column

    func body(content: Content) -> some View {
        if column {
            content
        } else {
            content
                .navigationTitle("Library")
                .navigationBarTitleDisplayMode(.large)
                .shellSearchable(text: $query, prompt: "Search library")
                .toolbar { LibraryNewPageButton(making: making, make: make) }
        }
    }
}

/// The column's search field and + New page.
private struct LibraryColumnTop: View {
    @Binding var query: String
    let making: Bool
    let make: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            ShellSearchField(text: $query, prompt: "Search library", id: "librarySearchField")
            Button(action: make) { Image(systemName: "plus").frame(minWidth: 44, minHeight: 44) }
                .disabled(making)
                .accessibilityLabel("New page")
                .accessibilityIdentifier("libraryNewPage")
        }
        .listRowSeparator(.hidden)
    }
}

/// + New page in Library's bar.
private struct LibraryNewPageButton: ToolbarContent {
    let making: Bool
    let make: () -> Void

    var body: some ToolbarContent {
        ToolbarItem(placement: .primaryAction) {
            Button(action: make) { Label("New page", systemImage: "plus") }
                .disabled(making)
                .accessibilityIdentifier("libraryNewPage")
        }
    }
}

private struct LibraryLoadState: View {
    let load: PageLoad<[BotLibraryItem]>

    var body: some View {
        if load.value == nil {
            if let error = load.error {
                PageLoadFailed(title: "The library didn't load", message: error, id: "libraryRetry") { load.retry() }
            } else {
                ProgressView().accessibilityIdentifier("libraryLoading")
            }
        }
    }
}
