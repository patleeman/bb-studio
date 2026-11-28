import SwiftUI

enum MemoryLayer: String, CaseIterable, Identifiable {
    case core, skills, history
    var id: String { rawValue }
    var title: String { rawValue.capitalized }
}

/// Memory on one page, pushed on Home (designs 8d, 8g, 9g): Core | Skills |
/// History, its large title, the layer switch under the bar, and Search in
/// the bar. Where the open Duo's stack fits two pages, `MemoryPages` instead.
struct MemoryPageView: View {
    let botId: String?
    var open: (BotShellItem) -> Void
    @EnvironmentObject private var app: AppModel
    @State private var store: MemoryStore?

    var body: some View {
        Group {
            if let store, store.botId == botId {
                MemoryLayeredPage(store: store, open: open)
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: "\(app.client.baseURL.absoluteString)|\(botId ?? "")") {
            #if DEBUG
            RenderCount.bump("memory.open")
            #endif
            // Kept across pushes and pops: only another Bot or server makes a new one.
            if store?.botId != botId || store?.client !== app.client { store = MemoryStore.shared(botId: botId, client: app.client) }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("memory-page")
    }
}

/// The page on one screen: the layer switch under the bar, Search in it.
private struct MemoryLayeredPage: View {
    let store: MemoryStore
    var open: (BotShellItem) -> Void
    @State private var layer: MemoryLayer = .core
    @State private var searching = false

    var body: some View {
        MemoryPageContent(store: store, layer: $layer, searching: $searching, open: open)
            .sensoryFeedback(.selection, trigger: layer)
            .safeAreaInset(edge: .top, spacing: 0) {
                MemoryLayerPicker(layer: $layer)
                    .padding(.horizontal, 16)
                    .frame(height: 44)
            }
            .navigationTitle("Memory")
            .navigationBarTitleDisplayMode(.large)
            .toolbar { ToolbarItem(placement: .primaryAction) { MemorySearchButton(searching: $searching) } }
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
    @EnvironmentObject private var app: AppModel
    @State private var layer: MemoryLayer = .skills
    @State private var searching = false

    var body: some View {
        if split.side > 0 {
            pages
        } else {
            MemoryPageView(botId: botId, open: open)
        }
    }

    private var pages: some View {
        let store = MemoryStore.shared(botId: botId, client: app.client)
        return HStack(spacing: 0) {
            CoreLayerView(store: store)
                .frame(width: split.conversation)
                // A page left of another: SwiftUI hands it the window's trailing inset, a page away.
                .ignoresSafeArea(.container, edges: .trailing)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("memory-page")
            MemoryBrowsePage(store: store, layer: $layer, searching: $searching, open: open)
                .frame(maxWidth: .infinity)
                .overlay(alignment: .leading) { Divider().ignoresSafeArea() }
        }
        .navigationTitle("Memory")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) { MemoryPagesTitle(layer: $layer, split: split) }
            ToolbarItem(placement: .primaryAction) { MemorySearchButton(searching: $searching) }
            if layer == .skills, !searching {
                ToolbarItem(placement: .primaryAction) {
                    Button { Router.shared.push(.memoryNewSkill(botId: botId)) } label: { Label("New skill", systemImage: "plus") }
                        .accessibilityIdentifier("memorySkillNew")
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
