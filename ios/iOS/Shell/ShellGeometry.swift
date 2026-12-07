import SwiftUI
import UIKit

/// The window, the screen it is on and the hinge: everything `ShellPosture`
/// reads, from UIKit rather than SwiftUI's keyboard-reduced proposal.
struct ShellGeometry: Equatable {
    var window: CGSize = .zero
    var screen: CGSize = .zero
    var phone = UIDevice.current.userInterfaceIdiom == .phone
    var hinge: ShellPosture.Hinge?
    /// The window's trailing safe area: the column the Duo's system keeps for its status (and the tab bar).
    var trailingInset: CGFloat = 0
    /// The window's leading safe area (none on the Duo's inner screen).
    var leadingInset: CGFloat = 0

    @MainActor var posture: ShellPosture {
        ShellPosture.resolve(window: window, screen: screen, phone: phone, hinge: hinge, forced: ShellQA.posture)
    }

    /// The window's size and insets have held for a run loop turn since the
    /// first report: before that the posture is only a guess (a phone's, or
    /// one the insets still change: a window resized at launch gets its safe
    /// area a turn later). Once true it stays true; later resizes lay out anew.
    var settled = false

    /// The room between the safe areas, for the panes (`ShellPanes`).
    var paneWidth: CGFloat { max(0, window.width - leadingInset - trailingInset) }

    /// On the Duo's inner screen, whatever the window: it draws no home
    /// indicator, though iOS reports one (also beside another app).
    var innerScreen: Bool { Self.isInnerScreen(screen, phone: phone) }

    /// The Duo's inner screen, landscape, from the screen rather than the
    /// window: our window there may be a page wide, beside another app. No
    /// iPhone screen is this tall in landscape, and an iPad is not a phone.
    static func isInnerScreen(_ screen: CGSize, phone: Bool) -> Bool {
        phone && screen.width >= 900 && screen.height >= 600 && screen.width > screen.height
    }

    /// Whether a conversation hides the system's tab bar so it doesn't sit
    /// over the bottom composer: one-column layouts without the Duo's 84 pt
    /// reserved trailing column.
    static func hidesConversationTabBar(posture: ShellPosture, trailingInset: CGFloat) -> Bool {
        !posture.splitsWorkbench && trailingInset < 40
    }
}

extension EnvironmentValues {
    @Entry var shellPosture: ShellPosture = .phone
    /// Whether a conversation hides the system's tab bar (`ShellGeometry.hidesConversationTabBar`).
    @Entry var shellHidesConversationTabBar = true
    /// A pane beside others whose trailing edge is the window's (`ShellPages`):
    /// the window's trailing inset is really its own there.
    @Entry var shellPaneAtEdge = false
    /// This screen's page and the Workbench's beside it on the open Duo's stack
    /// (`PaneSplit`): the stack's bar spans both, and each gets its title over it.
    @Entry var shellSplit = ShellSplit()
    /// The window is on the Duo's inner screen (see `ShellGeometry.innerScreen`).
    @Entry var shellInnerScreen = false
    /// The Conversations list is over this screen (`ShellPages`): VoiceOver leaves it, its UIKit views too.
    @Entry var shellCovered = false
    /// A tab's list shown as the open Duo's left column, beside its detail
    /// (`ShellListDetail`): no bar of its own, so its search field and
    /// actions sit in the list, and a row it opens shows selected.
    @Entry var shellColumn = false
}

/// A screen's page and its Workbench's widths on the open Duo's stack; no Workbench: 0.
struct ShellSplit: Equatable {
    var conversation: CGFloat = 0
    var side: CGFloat = 0
}

enum ShellQA {
    /// `-qaPosture folded|book|flat|vertical|phone`: a posture the simulator
    /// can't make (it has no hinge). The window's size still comes from
    /// `bbstudio://qa-duo/…`; `qa-duo/posture?<name>` changes it while running.
    @MainActor static var override: ShellPosture?

    @MainActor static var posture: ShellPosture? {
        #if DEBUG
        if let override { return override }
        let arguments = ProcessInfo.processInfo.arguments
        guard let at = arguments.firstIndex(of: "-qaPosture"), arguments.indices.contains(at + 1) else { return nil }
        return ShellPosture(rawValue: arguments[at + 1])
        #else
        nil
        #endif
    }
}

/// Reports the window's geometry and the hinge's status. The hinge comes
/// from `UIHingeInteraction` (iOS 27.1): nil where there is no hinge.
struct ShellGeometryReader: UIViewRepresentable {
    var changed: (ShellGeometry) -> Void

    func makeUIView(context: Context) -> Probe { Probe(changed: changed) }
    func updateUIView(_ view: Probe, context: Context) { view.changed = changed }

    final class Probe: UIView {
        var changed: (ShellGeometry) -> Void
        private var last: ShellGeometry?
        private var hinge: ShellPosture.Hinge?
        /// Bumped by each change, until one holds across a turn of the main queue.
        private var generation = 0
        private var settled = false

        init(changed: @escaping (ShellGeometry) -> Void) {
            self.changed = changed
            super.init(frame: .zero)
            isUserInteractionEnabled = false
            if #available(iOS 27.1, *) {
                addInteraction(UIHingeInteraction { [weak self] _, update in
                    self?.hinge = update.hinge.flatMap { Self.hinge($0.status) }
                    self?.report()
                })
            }
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

        @available(iOS 27.1, *)
        private static func hinge(_ status: UIHinge.Status) -> ShellPosture.Hinge? {
            switch status {
            case .closed: .closed
            case .partiallyOpen: .partiallyOpen
            case .fullyOpen: .fullyOpen
            default: nil
            }
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            report()
        }

        /// The reserved column can change without a resize (Review S5).
        override func safeAreaInsetsDidChange() {
            super.safeAreaInsetsDidChange()
            report()
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            #if DEBUG
            // The Duo fixture's window hooks (keyboard frames, -qaDark, a cold wide window).
            if let window { DuoDemo.configure(window) }
            #endif
            report()
        }

        func report() {
            guard let window else { return }
            var screen = window.windowScene?.screen.bounds.size ?? .zero
            #if DEBUG
            // The simulator's screen is the outer one; a resized window stands for the inner one.
            if let size = DuoDemo.screenSize { screen = size }
            #endif
            // The root view's safe area: the window's, with what the app adds (the
            // simulator's inner-screen demo takes the outer screen's column away).
            let insets = window.rootViewController?.view.safeAreaInsets ?? window.safeAreaInsets
            let next = ShellGeometry(window: window.bounds.size, screen: screen,
                                     phone: traitCollection.userInterfaceIdiom == .phone, hinge: hinge,
                                     trailingInset: insets.right, leadingInset: insets.left, settled: settled)
            guard next != last else { return }
            if next.window != last?.window || next.trailingInset != last?.trailingInset || next.leadingInset != last?.leadingInset {
                // Keyboard work waits for the window to settle (crash 3, `ResizeSettling`).
                ResizeSettling.shared.changed()
                Breadcrumbs.shared.record(String(format: "window %.0fx%.0f safe %.0f", next.window.width, next.window.height, next.trailingInset))
                #if DEBUG
                RenderCount.bump("write.window")
                #endif
            }
            last = next
            Breadcrumbs.shared.record("posture \(next.posture.rawValue) \(Int(next.window.width))x\(Int(next.window.height))")
            DispatchQueue.main.async { [weak self] in self?.changed(next) }
            guard !settled else { return }
            // Settled once a turn passes with no further change (work queued
            // before it, as a launch's inset change, has run by then).
            generation += 1
            let asked = generation
            DispatchQueue.main.async { [weak self] in
                guard let self, !self.settled, self.generation == asked, var held = self.last else { return }
                self.settled = true
                held.settled = true
                self.last = held
                self.changed(held)
            }
        }
    }
}
