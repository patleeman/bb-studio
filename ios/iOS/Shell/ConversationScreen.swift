import SwiftUI

/// A conversation (or any thread) on a stack, under its native bar: the
/// system's Back, the title, the Workbench button (the tab count in its
/// label: SwiftUI's toolbar items take no badge), and ⋯
/// (round 8). A long press on the Workbench button opens the Workbench
/// menu: the tabs, the desktop's New page, New whiteboard, New design, New
/// app, Open link and New tab…; what it adds opens shown. The Workbench shows in the chat's place with the composer
/// kept; its title is then the tab, which opens the tab menu. The button or
/// a sideways swipe flips Chat and Workbench.
///
/// Beside two pages (`pane`, the open Duo) the chat is alone: the Workbench
/// is the side pane's, its tab's actions first in ⋯, and the Workbench
/// button hides or shows that pane, remembered per conversation
/// (`WorkbenchPaneChoice`). With no tab the phone can show there is no pane:
/// the tab menu takes the button's place. Home's button and New are the
/// stack's (`ShellPages`); the system puts them all in the control strip.
struct ConversationScreen: View {
    let threadId: String
    var pane = false
    @ObservedObject private var session: ConversationSession
    @ObservedObject private var model: ThreadModel
    @ObservedObject private var router = Router.shared
    @State private var workbench = WorkbenchStore.shared
    @State private var paneChoice = WorkbenchPaneChoice.shared
    @State private var adding: WorkbenchAdd?
    @Environment(\.botConversation) private var shell
    @Environment(\.shellPaneAtEdge) private var atEdge
    @Environment(\.shellSplit) private var split
    @Environment(\.shellPosture) private var posture
    @EnvironmentObject private var app: AppModel

    init(threadId: String, pane: Bool = false) {
        self.threadId = threadId
        self.pane = pane
        let session = ConversationSessions.shared.session(threadId)
        self.session = session
        model = session.model
    }

    private var title: String {
        model.thread.map { ThreadTitles.resolve($0.displayTitle) } ?? shell?.conversation?.title ?? "Conversation"
    }

    private var showsWorkbench: Bool { !pane && session.showsWorkbench && !session.askLocked }
    /// Still an Instant chat (Studio's Ask): its profile under the title, and Hand off in the bar.
    private var instant: Bool { session.ask?.handsOff == true }
    /// The shown tab's actions lead ⋯ while its Workbench shows: in the chat's
    /// place, or beside two pages in the side pane (which has no bar of its own).
    private var showsTabActions: Bool { showsWorkbench || (pane && !atEdge) }

    var body: some View {
        ThreadView(session: session, workbench: showsWorkbench ? { AnyView(workbenchView) } : nil, flips: !pane)
            .id(threadId)
            // A pane left of another: its stack still hands it the window's
            // trailing inset (the status column, a screen away), which it never reaches.
            .ignoresSafeArea(.container, edges: pane && !atEdge ? .trailing : [])
            .navigationTitle(title)
            .toolbar { toolbar }
            // On the iPhone a conversation has the screen to itself, as in a messaging app: the
            // composer at the bottom, no tab bar under it. The Duo keeps the system's column.
            .toolbar(posture == .phone ? .hidden : .automatic, for: .tabBar)
            .sensoryFeedback(.selection, trigger: session.showsWorkbench)
            // A tab you add yourself is one you want to see: the Workbench comes into view.
            .workbenchAdding(threadId, projectId: model.thread?.projectId, request: $adding, reveal: reveal)
            .task(id: threadId) {
                // A conversation is the one on screen (the open Duo's column); a worker or reply pushed over it isn't.
                if shell?.threadId == threadId, shell?.kind == .conversation { router.shown(threadId) }
                workbench.attach(app.realtime)
                async let ask: Void = session.loadAsk(app)
                await workbench.load(threadId)
                await ask
            }
            .sensoryFeedback(.success, trigger: session.handedOff)
            .alert("Couldn't hand it off", isPresented: Binding(get: { session.handOffError != nil }, set: { if !$0 { session.handOffError = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(session.handOffError ?? "")
            }
            // Studio counts the phone as showing it, so an agent's workbench_open lands here.
            .onAppear { WorkbenchShown.shared.show(threadId) }
            .onDisappear { WorkbenchShown.shared.hide(threadId) }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("conversation-\(threadId)")
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .principal) {
            if showsWorkbench {
                WorkbenchTitleMenu(threadId: threadId, subtitle: title) { adding = $0 }
            } else if split.side > 0 {
                PaneTitles(title: title, threadId: threadId, split: split) { adding = $0 }
            } else if instant {
                InstantTitle(title: title)
            } else {
                Text(title).font(.headline).lineLimit(1).accessibilityAddTraits(.isHeader).accessibilityIdentifier("conversationTitle")
            }
        }
        if instant {
            // An Instant chat: Hand off to thread where the Workbench button was (⌥⌘↵ on a keyboard, as on the desktop).
            ToolbarItem(placement: .topBarTrailing) { HandOffButton(session: session) }
        } else if !session.askLocked {
            // (Not known yet whether a hidden thread is an Instant chat: no Workbench until it's known.)
            if !pane {
                ToolbarItem(placement: .topBarTrailing) { workbenchButton }
            } else if split.side > 0 || (workbench.selected(threadId) != nil && !paneChoice.shown(threadId)) {
                // The pane beside the chat, or hidden by hand: its button. No pane to hide: the tab menu.
                ToolbarItem(placement: .topBarTrailing) { workbenchPaneButton }
            } else {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu { WorkbenchTabMenuItems(threadId: threadId) { adding = $0 } } label: {
                        Label(Self.tabs(workbench.count(threadId)), systemImage: "rectangle.split.2x1")
                    }
                    .menuOrder(.fixed)
                    .accessibilityIdentifier("workbenchTabs")
                }
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            Menu { ConversationMenuItems(session: session, conversation: shell, tabActions: showsTabActions ? session.tabActions : []) } label: {
                Label("Conversation menu", systemImage: "ellipsis")
            }
            .menuOrder(.fixed)
            .accessibilityIdentifier("conversationMore")
        }
    }

    /// A tap flips Chat and Workbench; a long press opens the Workbench menu.
    private var workbenchButton: some View {
        let count = workbench.count(threadId)
        return Menu { WorkbenchTabMenuItems(threadId: threadId) { adding = $0 } } label: {
            Label(showsWorkbench ? "Show chat" : Self.tabs(count), systemImage: showsWorkbench ? "bubble.left" : "rectangle.split.2x1")
        } primaryAction: {
            flip(to: !showsWorkbench)
        }
        .menuOrder(.fixed)
        .accessibilityIdentifier("workbenchButton")
    }

    /// Beside two pages: a tap hides the Workbench pane beside the chat, or
    /// shows it again; a long press opens the Workbench menu.
    private var workbenchPaneButton: some View {
        let shown = paneChoice.shown(threadId)
        return Menu { WorkbenchTabMenuItems(threadId: threadId) { adding = $0 } } label: {
            Label(shown ? "Hide Workbench" : Self.tabs(workbench.count(threadId)), systemImage: "rectangle.split.2x1")
                .symbolVariant(shown ? .fill : .none)
        } primaryAction: {
            withAnimation(.snappy(duration: 0.25)) { paneChoice.toggle(threadId) }
        }
        .menuOrder(.fixed)
        .sensoryFeedback(.selection, trigger: shown)
        .accessibilityIdentifier("workbenchButton")
    }

    /// After the menu added a tab: the Workbench in the chat's place, or its pane beside two pages.
    private func reveal() {
        if pane { paneChoice.show(threadId) } else { flip(to: true) }
    }

    // MARK: The Workbench in the chat's place

    private var workbenchView: some View {
        WorkbenchView(threadId: threadId, webURL: model.thread.map { app.client.webURL(forThread: $0) },
                      projectId: model.thread?.projectId,
                      openThread: { router.push(.thread(id: $0)) },
                      actionsChanged: { if session.tabActions != $0 { session.tabActions = $0 } })
            .simultaneousGesture(DragGesture(minimumDistance: 30).onEnded { drag in
                // A swipe to the right, back to the chat; not a scroll.
                let dx = drag.predictedEndTranslation.width
                if dx > ThreadView.flipDistance * 2, abs(drag.translation.width) > abs(drag.translation.height) * 2 { flip(to: false) }
            })
    }

    /// The Workbench button's name, with its tab count: SwiftUI's toolbar items take no badge.
    static func tabs(_ count: Int) -> String { count == 1 ? "Workbench, 1 tab" : "Workbench, \(count) tabs" }

    private func flip(to workbench: Bool) {
        guard session.showsWorkbench != workbench else { return }
        withAnimation(.snappy(duration: 0.25)) { session.showsWorkbench = workbench }
    }
}

/// The bar's title on the open Duo with the Workbench beside the chat (the
/// stack's bar spans both): the chat's title over its page, the shown tab's
/// over the Workbench, which opens the tab menu.
private struct PaneTitles: View {
    let title: String
    let threadId: String
    let split: ShellSplit
    let add: (WorkbenchAdd) -> Void

    var body: some View {
        // As wide as the stack: centred in its bar, each title sits over its own page.
        HStack(spacing: 0) {
            Text(title).font(.headline).lineLimit(1).accessibilityAddTraits(.isHeader).accessibilityIdentifier("conversationTitle")
                .padding(.horizontal, 16)
                .frame(width: split.conversation)
            WorkbenchTitleMenu(threadId: threadId, subtitle: nil, add: add)
                .padding(.horizontal, 16)
                .frame(width: split.side)
        }
    }
}

/// The Workbench's title in a bar: the shown tab (and the conversation under
/// it), which opens the tab menu.
struct WorkbenchTitleMenu: View {
    let threadId: String
    let subtitle: String?
    let add: (WorkbenchAdd) -> Void
    @State private var workbench = WorkbenchStore.shared

    var body: some View {
        let tab = workbench.selected(threadId)
        Menu { WorkbenchTabMenuItems(threadId: threadId, add: add) } label: {
            VStack(spacing: 0) {
                HStack(spacing: 4) {
                    Text(tab?.title ?? "Workbench").font(.headline).lineLimit(1)
                    Image(systemName: "chevron.down").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                }
                if let subtitle { Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
            }
            .foregroundStyle(.primary)
            .frame(minHeight: 44)
        }
        .menuOrder(.fixed)
        .accessibilityLabel("Tab: \(tab?.title ?? "none"). Show tabs")
        .accessibilityIdentifier("workbenchTitle")
    }
}

/// An Instant chat's title: the chat, and under it its profile ("ϟ Instant"),
/// the one sign it's a lightweight chat (no banner).
private struct InstantTitle: View {
    let title: String

    var body: some View {
        VStack(spacing: 0) {
            Text(title).font(.headline).lineLimit(1)
            HStack(spacing: 3) {
                Text("ϟ").foregroundStyle(.orange)
                Text("Instant")
            }
            .font(.caption.weight(.medium))
            .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(title), Instant")
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier("instantLabel")
    }
}

/// Hand off to thread, in an Instant chat's bar: Studio makes the chat a
/// full thread of Work (its hand-off profile), and the screen goes on as it.
struct HandOffButton: View {
    @ObservedObject var session: ConversationSession
    @EnvironmentObject private var app: AppModel

    var body: some View {
        Button { session.handOff(app) } label: {
            Label("Hand off to thread", systemImage: "arrowshape.turn.up.right")
                .labelStyle(.iconOnly)
                .opacity(session.handingOff ? 0 : 1)
                .overlay { if session.handingOff { ProgressView() } }
        }
        .disabled(session.handingOff)
        .keyboardShortcut(.return, modifiers: [.command, .option])
        .accessibilityIdentifier("handOff")
    }
}
