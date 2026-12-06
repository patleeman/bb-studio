import SwiftUI

enum MemoryLayer: String, CaseIterable, Identifiable {
    case core, skills, history
    var id: String { rawValue }
    var title: String { rawValue.capitalized }
}

/// Memory on one page, pushed on Home (designs 8d, 8g, 9g): Core | Skills |
/// History, its large title, optional BotScopePills when multiple bots exist,
/// the layer switch under the bar, and Search in the bar.
struct MemoryPageView: View {
    let botId: String?
    var open: (BotShellItem) -> Void
    @ObservedObject private var spaces = BotSpacesStore.shared
    @EnvironmentObject private var app: AppModel
    @State private var selectedScope: String?
    @State private var store: MemoryStore?

    private var bots: [BotSpace] { spaces.spaces?.bots ?? [] }
    private var multiBot: Bool { bots.count > 1 }
    private var activeScope: String? {
        BotScope.defaultActive(chosen: selectedScope, bots: bots, activeBotId: botId)
    }
    private var isAll: Bool { multiBot && activeScope == BotScope.all }
    private var targetBotId: String? { isAll ? nil : activeScope }
    private var scopeBinding: Binding<String> {
        Binding(get: { activeScope ?? BotScope.all }, set: { selectedScope = $0 })
    }

    var body: some View {
        Group {
            if isAll {
                MemoryAllBotsLayeredPage(bots: bots, scope: scopeBinding, open: open)
            } else if let store, store.botId == targetBotId {
                MemoryLayeredPage(store: store, bots: bots, scope: scopeBinding, open: open)
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: "\(app.client.baseURL.absoluteString)|\(targetBotId ?? "")|\(isAll)") {
            #if DEBUG
            RenderCount.bump("memory.open")
            #endif
            guard !isAll else { return }
            // Kept across pushes and pops: only another Bot or server makes a new one.
            if store?.botId != targetBotId || store?.client !== app.client {
                store = MemoryStore.shared(botId: targetBotId, client: app.client)
            }
        }
        .onChange(of: botId) { _, _ in selectedScope = nil }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("memory-page")
    }
}

/// The page on one screen: optional BotScopePills + layer switch under the bar, Search in it.
private struct MemoryLayeredPage: View {
    let store: MemoryStore
    var bots: [BotSpace] = []
    @Binding var scope: String
    var open: (BotShellItem) -> Void
    @State private var layer: MemoryLayer = .core
    @State private var searching = false

    var body: some View {
        MemoryPageContent(store: store, layer: $layer, searching: $searching, open: open)
            .sensoryFeedback(.selection, trigger: layer)
            .safeAreaInset(edge: .top, spacing: 0) {
                VStack(spacing: 6) {
                    if bots.count > 1 {
                        BotScopePills(bots: bots, selection: $scope, includeAll: true)
                            .padding(.horizontal, 16)
                    }
                    MemoryLayerPicker(layer: $layer)
                        .padding(.horizontal, 16)
                        .frame(height: 36)
                }
                .padding(.vertical, 6)
            }
            .navigationTitle("Memory")
            .navigationBarTitleDisplayMode(.large)
            .toolbar { ToolbarItem(placement: .primaryAction) { MemorySearchButton(searching: $searching) } }
    }
}

/// All-bots Memory on one screen: renders per-bot sections so every write/edit targets that specific bot.
private struct MemoryAllBotsLayeredPage: View {
    let bots: [BotSpace]
    @Binding var scope: String
    var open: (BotShellItem) -> Void
    @State private var layer: MemoryLayer = .core

    var body: some View {
        MemoryAllBotsList(bots: bots, layer: layer, open: open)
            .sensoryFeedback(.selection, trigger: layer)
            .safeAreaInset(edge: .top, spacing: 0) {
                VStack(spacing: 6) {
                    BotScopePills(bots: bots, selection: $scope, includeAll: true)
                        .padding(.horizontal, 16)
                    MemoryLayerPicker(layer: $layer)
                        .padding(.horizontal, 16)
                        .frame(height: 36)
                }
                .padding(.vertical, 6)
            }
            .navigationTitle("Memory")
            .navigationBarTitleDisplayMode(.large)
    }
}

/// Per-bot sections for `All` scope in Memory: every edit, toggle, and tap targets its own bot's `MemoryStore`.
struct MemoryAllBotsList: View {
    let bots: [BotSpace]
    let layer: MemoryLayer
    var open: (BotShellItem) -> Void
    @EnvironmentObject private var app: AppModel

    var body: some View {
        List {
            ForEach(bots) { each in
                let botStore = MemoryStore.shared(botId: each.id, client: app.client)
                Section {
                    switch layer {
                    case .core:
                        CoreLayerContent(store: botStore, showInlineLoad: true, inSection: true)
                    case .skills:
                        SkillsLayerContent(store: botStore, newSkillRow: true, showInlineLoad: true, inSection: true)
                    case .history:
                        HistoryLayerContent(store: botStore, mode: .summaries, query: "", open: { item in
                            Router.shared.shownBotId = each.id
                            open(item)
                        }, showInlineLoad: true)
                    }
                } header: {
                    HStack(spacing: 6) {
                        BotAvatar(BotLook(shape: each.shape, color: each.color, emoji: each.avatar), size: 16)
                        Text(each.name).font(.subheadline.weight(.semibold)).foregroundStyle(.primary)
                    }
                    .textCase(nil)
                    .accessibilityIdentifier("memoryBotSection-\(each.id)")
                }
            }
        }
        .listStyle(.plain)
        .refreshable {
            for each in bots {
                await MemoryStore.shared(botId: each.id, client: app.client).refresh(layer)
            }
        }
        .accessibilityIdentifier("memoryAllBots")
    }
}

/// What the page shows under its bar: the layer, or the search across all three.
private struct MemoryPageContent: View {
    let store: MemoryStore
    @Binding var layer: MemoryLayer
    @Binding var searching: Bool
    var open: (BotShellItem) -> Void

    var body: some View {
        if searching {
            MemorySearchView(store: store, open: open) { next in
                layer = next
                searching = false
            }
        } else {
            switch layer {
            case .core: CoreLayerView(store: store)
            case .skills: SkillsLayerView(store: store)
            case .history: HistoryLayerView(store: store, open: open)
            }
        }
    }
}

struct MemoryLayerPicker: View {
    @Binding var layer: MemoryLayer
    var layers: [MemoryLayer] = MemoryLayer.allCases

    var body: some View {
        Picker("Memory layer", selection: $layer) {
            ForEach(layers) { Text($0.title).tag($0) }
        }
        .pickerStyle(.segmented)
        .accessibilityIdentifier("memoryLayer")
    }
}

private struct MemorySearchButton: View {
    @Binding var searching: Bool

    var body: some View {
        Button { withAnimation(.snappy) { searching.toggle() } } label: {
            Label(searching ? "Close search" : "Search memory", systemImage: searching ? "xmark" : "magnifyingglass")
        }
        .accessibilityIdentifier("memorySearch")
    }
}

/// Memory on the open Duo's stack (9g), pushed over Home's conversation
/// column: Core on page one, Skills | History on page two, under the
/// stack's one bar ("Memory" over Core, the layer switch over page two;
/// Search across all three layers and, on Skills, + New skill). What they
/// open pushes on the stack, over both pages. Where the stack has no room
/// for two pages, the one-page Memory: the same view either way, so page
/// two's layer and search outlast a pass through one page.
struct MemoryPages: View {
    let botId: String?
    /// The stack's room as `ShellPanes` splits it: Core's width, then page two's.
    let split: ShellSplit
    var open: (BotShellItem) -> Void
    @ObservedObject private var spaces = BotSpacesStore.shared
    @EnvironmentObject private var app: AppModel
    @State private var selectedScope: String?
    @State private var layer: MemoryLayer = .skills
    @State private var searching = false

    private var bots: [BotSpace] { spaces.spaces?.bots ?? [] }
    private var multiBot: Bool { bots.count > 1 }
    private var activeScope: String? {
        BotScope.defaultActive(chosen: selectedScope, bots: bots, activeBotId: botId)
    }
    private var isAll: Bool { multiBot && activeScope == BotScope.all }
    private var targetBotId: String? { isAll ? nil : activeScope }
    private var scopeBinding: Binding<String> {
        Binding(get: { activeScope ?? BotScope.all }, set: { selectedScope = $0 })
    }

    var body: some View {
        if split.side > 0 {
            pages
                .onChange(of: botId) { _, _ in selectedScope = nil }
        } else {
            MemoryPageView(botId: botId, open: open)
        }
    }

    private var pages: some View {
        HStack(spacing: 0) {
            Group {
                if isAll {
                    MemoryAllBotsList(bots: bots, layer: .core, open: open)
                } else {
                    CoreLayerView(store: MemoryStore.shared(botId: targetBotId, client: app.client))
                }
            }
            .frame(width: split.conversation)
            // A page left of another: SwiftUI hands it the window's trailing inset, a page away.
            .ignoresSafeArea(.container, edges: .trailing)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("memory-page")

            Group {
                if isAll {
                    MemoryAllBotsList(bots: bots, layer: layer, open: open)
                } else {
                    MemoryBrowsePage(store: MemoryStore.shared(botId: targetBotId, client: app.client), layer: $layer, searching: $searching, open: open)
                }
            }
            .frame(maxWidth: .infinity)
            .overlay(alignment: .leading) { Divider().ignoresSafeArea() }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if multiBot {
                BotScopePills(bots: bots, selection: scopeBinding, includeAll: true)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 6)
            }
        }
        .navigationTitle("Memory")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) { MemoryPagesTitle(layer: $layer, split: split) }
            if !isAll {
                ToolbarItem(placement: .primaryAction) { MemorySearchButton(searching: $searching) }
                if layer == .skills, !searching {
                    ToolbarItem(placement: .primaryAction) {
                        Button { Router.shared.push(.memoryNewSkill(botId: targetBotId)) } label: { Label("New skill", systemImage: "plus") }
                            .accessibilityIdentifier("memorySkillNew")
                    }
                }
            }
        }
        .onChange(of: layer) { _, _ in searching = false }
        .sensoryFeedback(.selection, trigger: layer)
    }
}

/// The bar's title over the two pages: "Memory" over Core, Skills | History over page two.
private struct MemoryPagesTitle: View {
    @Binding var layer: MemoryLayer
    let split: ShellSplit

    var body: some View {
        HStack(spacing: 0) {
            Text("Memory").font(.headline).lineLimit(1).accessibilityAddTraits(.isHeader)
                .padding(.horizontal, 16)
                .frame(width: split.conversation)
            MemoryLayerPicker(layer: $layer, layers: [.skills, .history])
                .frame(maxWidth: 240)
                .padding(.horizontal, 16)
                .frame(width: split.side)
        }
    }
}

/// Page two beside Core: Skills or History, or the search across all three.
private struct MemoryBrowsePage: View {
    let store: MemoryStore
    @Binding var layer: MemoryLayer
    @Binding var searching: Bool
    var open: (BotShellItem) -> Void

    var body: some View {
        Group {
            if searching {
                MemorySearchView(store: store, open: open) { next in
                    if next != .core { layer = next }
                    searching = false
                }
            } else if layer == .skills {
                SkillsLayerView(store: store, newSkillRow: false)
            } else {
                HistoryLayerView(store: store, open: open)
            }
        }
        .scrollContentBackground(.hidden)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("memory-browse")
    }
}
