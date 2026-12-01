import SwiftUI

struct StudioView: View {
    @Environment(\.look) var look
    @ObservedObject var router = Router.shared
    var selectsDetail = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @EnvironmentObject var app: AppModel
    let operation = ServerOperation()
    var client: BBClient { operation.client }
    @ObservedObject var store = StudioStore.shared
    @AppStorage(ServerScope.key("studioProject")) var project = ""
    @State var query = ""
    /// Content matches, keyed like items, with the matching text.
    @State var folder: String?
    @State var contentMatches: [String: String] = [:]
    @State var externalMatches: [Studio.SearchAllOutputItem] = []
    @State var recordingKind: String?
    @State var dictatingPage = false
    @State var deleting: StudioItem?
    @State var showArchived = false
    @State var notice: String?
    @State var tagFilter: String?
    @State var tagging: StudioItem?
    @State var newTag = ""
    @State var editMode: EditMode = .inactive
    @State var selection: Set<String> = []
    @State var deletingSelected = false
    @State var taggingSelected = false
    @State var renamingTag: StudioTag?
    @State var deletingTag: StudioTag?

    init(selectsDetail: Bool = false) {
        self.selectsDetail = selectsDetail
    }

    var selecting: Bool { editMode.isEditing }
    var selected: [StudioItem] { store.items.filter { selection.contains($0.id) } }

    var body: some View {
        withDialogs
    }

    // `body` in parts, so each type-checks quickly: whole, Xcode 26 took 15 s on it.

    /// The pages, their overlays, title and the Duo header.
    var withChrome: some View {
        studioPages
        .overlay {
            if !store.loaded { ProgressView() }
        }
        .overlay(alignment: .bottom) {
            if let notice {
                Text(notice)
                    .font(.subheadline.weight(.medium))
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(.regularMaterial, in: .capsule)
                    .padding(.bottom, 12)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: notice)
        .safeAreaInset(edge: .bottom) {
            if selecting { selectionBar }
        }
        .containerBackground(Color(uiColor: .systemBackground), for: .navigation)
        .environment(\.editMode, $editMode)
        .shellSearchable(text: $query, prompt: "Search Studio")
        // Keep Select reachable, so search results can be acted on together.
        .searchPresentationToolbarBehavior(.avoidHidingContent)
        .screenToolbar(title, actions: actions, displayMode: selecting ? .inline : .automatic)
    }

    private var title: String {
        if selecting { return selection.isEmpty ? "Select Items" : "\(selection.count) Selected" }
        return showArchived ? "Archived" : "Studio"
    }

    /// The bar's items as one list (the bar's): Done and Select All
    /// while selecting; else New and Select first, then the project filter.
    private var actions: [ScreenAction] {
        if selecting {
            let all = Set(visible.map(\.id))
            let everything = all.isSubset(of: selection) && !all.isEmpty
            return [
                ScreenAction(id: "done", title: "Done", systemImage: "checkmark", run: { endSelecting() }),
                // Read when tapped: the shown items can change while the title stays the same.
                ScreenAction(id: "selectAll", title: everything ? "Deselect All" : "Select All",
                             systemImage: everything ? "circle" : "checkmark.circle", run: {
                                 let shown = Set(visible.map(\.id))
                                 selection = shown.isSubset(of: selection) && !shown.isEmpty ? [] : shown
                             }),
            ]
        }
        var list: [ScreenAction] = []
        if !store.creatable.isEmpty {
            list.append(ScreenAction(id: "new", title: "New", systemImage: "plus", children: store.creatable.map { kind in
                ScreenAction(id: "new-\(kind.id)", title: "New \(kind.label)", systemImage: StudioKind.of(kind.id).symbol,
                             run: { Task { await create(kind) } })
            }))
        }
        if store.viaStudio, !visible.isEmpty {
            list.append(ScreenAction(id: "select", title: "Select", systemImage: "checkmark.circle", run: { withAnimation { editMode = .active } }))
        }
        let choices = [("", "All Projects"), ("none", "No Project")] + projects.map { ($0.id, $0.name) }
        list.append(ScreenAction(id: "project", title: "Project", systemImage: project.isEmpty ? "folder" : "folder.fill",
                                 children: choices.map { choice in
                                     ScreenAction(id: "project-\(choice.0.isEmpty ? "all" : choice.0)", title: choice.1, systemImage: "folder",
                                                  checked: project == choice.0, run: { project = choice.0 })
                                 }))
        return list
    }

    // MARK: Pages

    /// Each kind is a page, All first, in the chips' order: a horizontal swipe
    /// moves between them, as a pager. Search is one list.
    @ViewBuilder
    private var studioPages: some View {
        if selectsDetail {
            // Keep filters above the folder/item list, as in the phone pager,
            // without nesting its page controller inside the sidebar.
            studioList(kind: router.studioKind, chips: false)
                .safeAreaBar(edge: .top) {
                    if showsFilter {
                        kindFilter
                            .contentMargins(.leading, SidebarContentInsets.leading, for: .scrollContent)
                            .contentMargins(.trailing, SidebarContentInsets.trailing, for: .scrollContent)
                            .padding(.vertical, 6)
                    }
                }
        } else if query.isEmpty {
            TabView(selection: Binding(get: { router.studioKind ?? "" }, set: { router.studioKind = $0.isEmpty ? nil : $0 })) {
                ForEach(kindPages, id: \.self) { kind in
                    studioList(kind: kind.isEmpty ? nil : kind, chips: false)
                        .background(YieldsRowSwipesToPager())
                        .tag(kind)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .safeAreaBar(edge: .top) {
                if showsFilter {
                    kindFilter
                        .contentMargins(.horizontal, 20, for: .scrollContent)
                        .padding(.vertical, 6)
                }
            }
            .sensoryFeedback(.selection, trigger: router.studioKind)
        } else {
            studioList(kind: router.studioKind, chips: true)
        }
    }

    /// "" is All; a kind chosen elsewhere keeps its page even with nothing in it.
    private var kindPages: [String] {
        let kinds = store.kinds.map(\.id)
        return [""] + kinds + (router.studioKind.map { kinds.contains($0) ? [] : [$0] } ?? [])
    }

    private var showsFilter: Bool {
        store.kinds.count > 1 || hasArchived || !usedTags.isEmpty
    }

    private func studioList(kind: String?, chips: Bool) -> some View {
        let visible = visible(kind: kind)
        return List(selection: $selection) {
            if let error = store.error {
                Section { PagesErrorRow(message: error) { await store.load(client) } }
            }
            if !query.isEmpty, !externalMatches.isEmpty {
                Section("Threads") {
                    ForEach(Array(externalMatches.enumerated()), id: \.offset) { _, match in
                        if let id = match.ref?.id {
                            NavigationLink(value: Route.thread(id: id)) {
                                Label(match.title ?? "Thread", systemImage: Symbols.thread)
                            }
                        }
                    }
                }
            }
            if query.isEmpty, !selecting, !selectsDetail, store.hasTalk || store.hasPages {
                Section { quickActions }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            }
            if query.isEmpty, !selecting, store.plugins.contains(VisualChatPlugin.id) {
                Section { visualChatCard }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            }
            if showsStarred(kind: kind) {
                Section {
                    ForEach(starredShown, id: \.starredKey) { entry in starredRow(entry) }
                } header: {
                    Text("Starred").foregroundStyle(Color.primary.opacity(0.75))
                }
            }
            if chips, showsFilter {
                Section { kindFilter }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            }
            if selectsDetail, query.isEmpty {
                let parentKeys: Set<String> = Set(store.items.compactMap { item in
                    item.parentId.map { "\(item.pluginId):\($0)" }
                })
                let folders = store.items.filter { parent in
                    !parent.archived && parentKeys.contains("\(parent.pluginId):\(parent.itemId)")
                }
                if !folders.isEmpty {
                    Section("Folders") {
                        Button { folder = nil } label: { Label("All items", systemImage: "tray") }
                            .modifier(SidebarRowContent(enabled: true))
                            .accessibilityIdentifier("studio-folder-all")
                            .accessibilityAddTraits(folder == nil ? .isSelected : [])
                            .listRowBackground(SidebarSelectionBackground(selected: folder == nil))
                        ForEach(folders) { parent in
                            Button { folder = parent.itemId } label: {
                                Label(parent.displayTitle, systemImage: "folder")
                            }
                            .modifier(SidebarRowContent(enabled: true))
                            .accessibilityIdentifier("studio-folder")
                            .accessibilityAddTraits(folder == parent.itemId ? .isSelected : [])
                            .listRowBackground(SidebarSelectionBackground(selected: folder == parent.itemId))
                        }
                    }
                }
            }
            ForEach(sections(visible), id: \.title) { section in
                Section {
                    ForEach(section.items) { item in
                        row(item)
                    }
                } header: {
                    Text(section.title).foregroundStyle(Color.primary.opacity(0.75))
                }
            }
        }
        .listSectionSpacing(.compact)
        .overlay {
            if !store.loaded {
            } else if !query.isEmpty, visible.isEmpty, externalMatches.isEmpty {
                ContentUnavailableView.search(text: query)
            } else if visible.isEmpty, showArchived {
                ContentUnavailableView("Nothing archived", systemImage: "archivebox")
            } else if visible.isEmpty, store.error == nil {
                let known = kind.flatMap { $0.isEmpty ? nil : StudioKind.of($0) }
                ContentUnavailableView(known.map { "No \($0.plural.lowercased()) yet" } ?? "Nothing here yet",
                    systemImage: known?.symbol ?? "square.stack", description: Text(emptyText(kind)))
            }
        }
    }

    // MARK: Header

    /// Capture first, file later: each tile opens straight into typing or recording.
    private var quickActions: some View {
        let count = store.hasTalk || dynamicTypeSize.isAccessibilitySize ? 2 : 1
        return LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: count), spacing: 10) {
            if store.hasTalk {
                tile("Dictate", "mic.fill", .pink) { recordingKind = "dictation" } menu: {
                    if store.hasPages {
                        Button("Dictate a Page", systemImage: "doc.badge.plus") { dictatingPage = true }
                    }
                    Button("Record", systemImage: "record.circle") { recordingKind = "recording" }
                }
            }
            tile("Write", "square.and.pencil", .blue) { router.sheet = .write } menu: {
                ForEach(store.creatable, id: \.id) { kind in
                    Button("New \(kind.label)", systemImage: StudioKind.of(kind.id).symbol) {
                        Task { await create(kind) }
                    }
                }
            }
        }
        .padding(.vertical, 4)
    }

    /// Visual Chat (its own plugin): its chats and New chat.
    private var visualChatCard: some View {
        Button { router.path.append(.visualChats) } label: {
            HStack(spacing: 12) {
                Image(systemName: "rectangle.3.group.bubble").font(.title2).foregroundStyle(.purple)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Visual Chat").font(.subheadline.weight(.semibold)).foregroundStyle(.primary)
                    Text("Ask anything; the answer is a board.").font(.footnote).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 14)
            .frame(maxWidth: .infinity, minHeight: 60)
            .background(Color(.secondarySystemGroupedBackground), in: .rect(cornerRadius: 14))
            .contentShape(.rect(cornerRadius: 14))
        }
        .buttonStyle(.plain)
        .padding(.vertical, 4)
        .accessibilityIdentifier("studioVisualChat")
    }

    private func tile(
        _ title: String, _ symbol: String, _ tint: Color, action: @escaping () -> Void,
        @ViewBuilder menu: () -> some View
    ) -> some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: symbol).font(.title2).foregroundStyle(tint)
                Text(title).font(.footnote.weight(.medium)).foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, minHeight: 72)
            .background(Color(.secondarySystemGroupedBackground), in: .rect(cornerRadius: 14))
            .contentShape(.contextMenuPreview, .rect(cornerRadius: 14))
        }
        .buttonStyle(.plain)
        .contextMenu(menuItems: menu)
        .accessibilityIdentifier("studioAction")
    }

    private var kindFilter: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    chip("All", nil, selected: router.studioKind == nil) { withAnimation { router.studioKind = nil } }
                        .id("")
                        .accessibilityIdentifier("studio-kind-all")
                    ForEach(store.kinds) { kind in
                        chip(kind.plural, kind.symbol, selected: router.studioKind == kind.id) {
                            withAnimation { router.studioKind = router.studioKind == kind.id ? nil : kind.id }
                        }
                        .id(kind.id)
                        .accessibilityIdentifier("studio-kind-" + kind.id)
                    }
                    ForEach(usedTags) { tag in
                        chip(tag.name, "tag.fill", selected: tagFilter == tag.id, tint: Color(hex: tag.color)) {
                            tagFilter = tagFilter == tag.id ? nil : tag.id
                        }
                        .contextMenu {
                            Button {
                                newTag = tag.name
                                renamingTag = tag
                            } label: { Label("Rename Tag…", systemImage: "pencil") }
                            Button(role: .destructive) { deletingTag = tag } label: { Label("Delete Tag…", systemImage: "trash") }
                        }
                    }
                    if hasArchived {
                        chip("Archived", "archivebox", selected: showArchived) { showArchived.toggle() }
                    }
                }
                .padding(.vertical, 2)
            }
            .scrollClipDisabled()
            // A swipe to another kind brings its chip into view.
            .onChange(of: router.studioKind) { withAnimation { proxy.scrollTo(router.studioKind ?? "", anchor: .center) } }
        }
    }

    private func chip(_ title: String, _ symbol: String?, selected: Bool, tint: Color? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let symbol { Image(systemName: symbol).font(.caption).foregroundStyle(selected ? .white : tint ?? .primary) }
                Text(title).font(.subheadline.weight(.medium))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .foregroundStyle(selected ? Color.white : .primary)
            .background(selected ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.background.secondary), in: .capsule)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .sensoryFeedback(.selection, trigger: selected)
    }

    /// Tags on at least one item, plus the one being filtered by.
    private var usedTags: [StudioTag] {
        let used = Set(store.items.flatMap { $0.tags ?? [] })
        return store.tags.filter { used.contains($0.id) || $0.id == tagFilter }
    }

    private var projects: [(id: String, name: String)] {
        Set(store.items.compactMap(\.projectId))
            .map { ($0, store.projectNames[$0] ?? "Project") }
            .sorted { $0.1.localizedStandardCompare($1.1) == .orderedAscending }
    }
}
