import SwiftUI
import UIKit
import os

/// Where the composer rests, where rows sit, and when the transcript counts
/// as at its end or its top. Set by the app per layout (phone, Duo pages).
struct TranscriptChrome: Equatable {
    /// Between the composer and the keyboard, or the bottom edge when there's none.
    var composerGap: CGFloat = 8
    /// The composer rests `composerGap` above the window's bottom edge rather
    /// than above the home indicator: the Duo's inner screen, two pages or
    /// iOS's two-app split.
    var composerIgnoresBottomSafeArea = false
    /// How far the composer's own bottom padding may sit inside the bottom
    /// safe area while that inset is only a home indicator's (no keyboard,
    /// no tab bar): the card then rests on the indicator's inset itself.
    /// The strip under it, to the window's edge, is filled with
    /// `restingBackdrop`, so rows don't scroll by under the composer.
    var composerRestDrop: CGFloat = 0
    var restingBackdrop: UIColor?
    var stackBand: UIColor?
    /// The composer and pill run under the trailing safe area: the Duo's
    /// status column beside two pages.
    var composerIgnoresTrailingSafeArea = false
    var rows = TranscriptListLayout.Metrics()
    /// Kept clear of rows at the trailing edge; nil is the safe area.
    var rowsTrailingClear: CGFloat?
    var pill = PillPlacement.trailing
    /// Rows fade softly under the header (iOS's scroll edge effect).
    var softTopEdge = false
    /// The pill shows while the end is further than this below the view.
    var nearEnd: CGFloat = 80
    /// `onNearTop` fires when the top of what the reader sees is this close to the first row.
    var nearTop: CGFloat = 600

    enum PillPlacement: Equatable {
        /// Floating over the rows at the trailing edge, just above the
        /// composer, like Messages: no lane, the composer keeps its width.
        case trailing
        /// Centred in a band above the composer, which the bottom inset includes (beside two pages).
        case center
    }
}

/// The "jump to latest" pill: shown while the reader is up in the history,
/// with how many rows came in meanwhile.
struct TranscriptPillState: Equatable, Hashable {
    var shown = false
    var unseen = 0
    /// The app's word for something waiting at the end (a question), shown
    /// on the pill in its own style.
    var note: String?
}

enum TranscriptRowPosition: Equatable { case top, center }

/// The transcript and its composer, in UIKit: a plain scroll view.
///
/// - The collection view, composer, pill and header live in one view; the
///   container ends at the keyboard's top and the composer rests on it.
/// - The bottom content inset is the composer's frame (and the pill's band),
///   written only when it changes.
/// - Scrolling is UIKit's. The one automatic move: the view at the end when
///   the end moves (content grows, the composer grows) stays at the end.
///   Only "↓", the pill and sending (`jumpToLatest`) go to the end otherwise.
/// - A touch ends "at the end" at once. While a finger is down or a fling
///   runs nothing is written, beyond UIKit's own adjustment for a row above
///   the view that resizes.
/// - The view never rests past the end: one clamp, `keepInRange()`.
/// - Older rows paged in at the top keep what the reader sees in place.
///
/// Rows are `AnyHashable` ids with a SwiftUI builder; nothing here knows
/// what a message is.
@MainActor
final class TranscriptController: UIViewController, UICollectionViewDelegate, UIGestureRecognizerDelegate, TranscriptLayoutAnchoring {
    let layout = TranscriptListLayout()
    private(set) var collectionView: TranscriptCollectionView!
    private var dataSource: UICollectionViewDiffableDataSource<Int, TranscriptRowID>!
    private(set) var ids: [AnyHashable] = []

    /// A row's view. Called when a cell shows and when its row changes.
    var content: (AnyHashable) -> AnyView = { _ in AnyView(EmptyView()) }
    var pillContent: (TranscriptPillState, @escaping () -> Void) -> AnyView = { _, _ in AnyView(EmptyView()) }

    var onNearTop: (() -> Void)?
    var onEmptyTap: (() -> Void)?
    /// A sideways drag across the messages: the translation while it moves
    /// (`predicted` nil), then once more as it ends with where it would land.
    /// Nil: no paging (only the room pages between conversations).
    var onPage: ((_ translation: CGFloat, _ predicted: CGFloat?) -> Void)? {
        didSet { pagePan?.isEnabled = onPage != nil }
    }
    private var pagePan: UIPanGestureRecognizer?
    var rowsHidden = false {
        didSet {
            guard rowsHidden != oldValue, isViewLoaded else { return }
            collectionView.accessibilityElementsHidden = rowsHidden
            composerHost.view.accessibilityElementsHidden = rowsHidden
            topHost.view.accessibilityElementsHidden = rowsHidden
        }
    }
    /// Scroll log lines: geometry, numbers and ids only.
    var log: ((String) -> Void)?
    /// A row id as the log writes it. An app whose ids could carry text
    /// passes a filter (BB: `ScrollLog.id`).
    var describe: (AnyHashable) -> String = { "\($0)" }
    /// Ends editing after a tap on the transcript. The default waits a run
    /// loop turn; an app can hold it further (BB waits out window resizes).
    var dismissKeyboard: (UIWindow) -> Void = { window in
        DispatchQueue.main.async { window.endEditing(true) }
    }

    var chrome = TranscriptChrome() {
        didSet { if chrome != oldValue, isViewLoaded { applyChrome() } }
    }

    /// The view is at the end and stays there as the end moves. Decided
    /// only where the reader's scroll comes to rest, by `jumpToLatest` and
    /// by `scrollTo`; a touch clears it at once.
    private(set) var atEnd = true {
        didSet { layout.holdsEnd = atEnd }
    }
    /// Rows that came in at the end while not at it, for the pill.
    private(set) var unseen = 0
    private(set) var pill = TranscriptPillState()
    /// Within this of the end counts as at it.
    static let atEndSlack: CGFloat = 4

    private let createdAt = AccessibilityTurnOn.watch()
    private let composerHost = TranscriptHost()
    private let topHost = TranscriptHost()
    private let pillHost = TranscriptHost()
    /// Over the rows, from the header to the composer: the Workbench, with the composer kept below it.
    private let coverHost = TranscriptCoverHost()
    /// Active only while the cover shows: hidden, it must not hold the composer up.
    private var coverConstraints: [NSLayoutConstraint] = []
    private var composerHeight: NSLayoutConstraint!
    private var topHeight: NSLayoutConstraint!
    private var composerBottom: NSLayoutConstraint!
    private var composerFloor: NSLayoutConstraint?
    /// Under the composer to the window's edge, while it rests on a home indicator's inset.
    private let backdrop = UIView()
    private let band = UIView()
    private var bandToComposer: NSLayoutConstraint!
    private var bandToPill: NSLayoutConstraint!
    private var backdropTop: NSLayoutConstraint!
    /// The bottom safe area is a home indicator's alone (no keyboard, no tab bar).
    private var restsOnIndicator = false
    private var composerEdges: [NSLayoutConstraint] = []
    private var pillPlacement: [NSLayoutConstraint] = []
    private var hasTop = false
    private var appearedAt: TimeInterval?
    private var accessibilityTurnedOnBeforeAppearing = false

    /// Which conversation this is, for its reading spot: a transcript rebuilt
    /// in place (the Duo folding or unfolding, the window resizing) opens
    /// where the one it replaces was, not at the end. Nil: always the end.
    var spotKey: String?
    /// The spot to open at, once its row is laid out.
    private var pendingSpot: TranscriptReadingSpots.Spot?
    /// The restored spot, held while the rows above it measure themselves
    /// (their heights at this width aren't known yet), until a touch or this time.
    private var spotHold: (spot: TranscriptReadingSpots.Spot, until: TimeInterval)?
    static let spotHoldTime: TimeInterval = 1.5

    /// Our own animated scroll ("↓") is running.
    private var animating = false
    private var nearTopArmed = true
    /// The row a prepend keeps where it was, while its update runs.
    private var prependAnchor: (id: AnyHashable, distance: CGFloat)?
    /// A row asked for before it was in the transcript.
    private var pendingScroll: (id: AnyHashable, position: TranscriptRowPosition)?

    /// For the harness: how much work each step took.
    struct Counters: Equatable {
        var layouts = 0
        var offsetWrites = 0
        var insetWrites = 0
        var configures = 0
        var applies = 0
        /// Frames of our own animated scrolls, apart from `layouts`.
        var animationLayouts = 0
    }

    /// Rows whose height changed since the layout began (for the harness's bound).
    var resizes: Int { layout.resizes }
    private(set) var counters = Counters()

    /// The harness raises a keyboard this tall without one (tests can't
    /// summon the real keyboard deterministically).
    var simulatedKeyboard: CGFloat = 0 {
        didSet { if isViewLoaded { applyChrome() } }
    }

    // MARK: Lifecycle

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear

        let collectionView = TranscriptCollectionView(frame: view.bounds, collectionViewLayout: layout)
        self.collectionView = collectionView
        collectionView.accessibilityElementsHidden = rowsHidden
        collectionView.backgroundColor = .clear
        collectionView.contentInsetAdjustmentBehavior = .never
        collectionView.automaticallyAdjustsScrollIndicatorInsets = false
        collectionView.keyboardDismissMode = .interactive
        collectionView.alwaysBounceVertical = true
        collectionView.allowsSelection = false
        collectionView.selfSizingInvalidation = .enabled
        collectionView.delegate = self
        collectionView.didLayout = { [weak self] in self?.transcriptDidLayout() }
        collectionView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(collectionView)

        let registration = UICollectionView.CellRegistration<TranscriptCell, TranscriptRowID> { [weak self] cell, _, row in
            let id = row.id
            self?.configure(cell, id)
        }
        dataSource = UICollectionViewDiffableDataSource(collectionView: collectionView) { view, indexPath, row in
            view.dequeueConfiguredReusableCell(using: registration, for: indexPath, item: row)
        }
        layout.identify = { [weak self] in self?.dataSource.itemIdentifier(for: $0)?.id }
        layout.anchoring = self

        // Tap anywhere on the transcript to put the keyboard away. It never
        // takes the touch, so links, buttons and text selection keep it,
        // and it ignores taps on a row's text field.
        let tap = UITapGestureRecognizer(target: self, action: #selector(tappedTranscript(_:)))
        tap.cancelsTouchesInView = false
        tap.delaysTouchesBegan = false
        tap.delaysTouchesEnded = false
        tap.delegate = self
        collectionView.addGestureRecognizer(tap)

        // Swiping sideways pages between the Bot's conversations (the room).
        // It begins only on a clearly sideways drag, away from the left edge
        // (the system's back gesture), and never on a block that scrolls
        // sideways itself (code, tables, wide images).
        let pagePan = UIPanGestureRecognizer(target: self, action: #selector(pannedPage(_:)))
        pagePan.delegate = self
        pagePan.cancelsTouchesInView = false
        pagePan.isEnabled = onPage != nil
        collectionView.addGestureRecognizer(pagePan)
        self.pagePan = pagePan

        for name in AccessibilityTurnOn.names {
            NotificationCenter.default.addObserver(self, selector: #selector(accessibilityDidTurnOn), name: name, object: nil)
        }

        // The cover over the rows, the pill under the composer, the header over all.
        for host in [coverHost, pillHost, composerHost, topHost] as [UIViewController] {
            addChild(host)
            host.view.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(host.view)
            host.didMove(toParent: self)
        }
        pillHost.view.alpha = 0
        pillHost.view.isUserInteractionEnabled = false
        backdrop.isUserInteractionEnabled = false
        backdrop.isHidden = true
        backdrop.translatesAutoresizingMaskIntoConstraints = false
        view.insertSubview(backdrop, belowSubview: pillHost.view)
        backdropTop = backdrop.topAnchor.constraint(equalTo: composerHost.view.bottomAnchor)
        band.isUserInteractionEnabled = false
        band.isHidden = true
        band.translatesAutoresizingMaskIntoConstraints = false
        view.insertSubview(band, aboveSubview: collectionView)
        bandToComposer = band.topAnchor.constraint(equalTo: composerHost.view.topAnchor)
        coverConstraints = [
            coverHost.view.topAnchor.constraint(equalTo: topHost.view.bottomAnchor),
            coverHost.view.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            coverHost.view.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            coverHost.view.bottomAnchor.constraint(equalTo: composerHost.view.topAnchor),
        ]
        bandToPill = band.topAnchor.constraint(equalTo: pillHost.view.topAnchor)

        // The keyboard: the container's bottom is the keyboard's top. Its
        // host leaves the keyboard's safe area in (`TranscriptContainer`), so
        // the container ends where the keyboard begins, docked or in an
        // interactive dismissal. A UIKit keyboard layout guide never moved
        // here: hosted in SwiftUI, both the view's and the window's stayed
        // at zero size through every keyboard show and hide (iOS 27).
        //
        // The composer rests on the lower of the container's bottom and its
        // resting edge (the safe area, which includes a tab bar; or the
        // bottom edge on the Duo's inner screen), pulled down to it.
        let pullDown = composerHost.view.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        pullDown.priority = .defaultLow
        composerBottom = composerHost.view.bottomAnchor.constraint(lessThanOrEqualTo: view.safeAreaLayoutGuide.bottomAnchor)
        composerHeight = composerHost.view.heightAnchor.constraint(equalToConstant: 0)
        topHeight = topHost.view.heightAnchor.constraint(equalToConstant: 0)
        NSLayoutConstraint.activate([
            collectionView.topAnchor.constraint(equalTo: view.topAnchor),
            collectionView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            collectionView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            collectionView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            composerBottom, pullDown, composerHeight, topHeight,
            topHost.view.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            topHost.view.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            topHost.view.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            pillHost.view.bottomAnchor.constraint(equalTo: composerHost.view.topAnchor),
            backdropTop, backdrop.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            backdrop.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            backdrop.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            bandToComposer, band.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            band.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            band.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        applyChrome()
        var snapshot = NSDiffableDataSourceSnapshot<Int, TranscriptRowID>()
        snapshot.appendSections([0])
        dataSource.applySnapshotUsingReloadData(snapshot)
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        guard let spotKey else { return }
        if let spot = TranscriptReadingSpots.rebuilt(spotKey) {
            pendingSpot = spot
            log?("v2 spot: a rebuild, opens at \(spot.row.map(describe) ?? "the end")")
            view.setNeedsLayout()
        } else {
            // Opened afresh, at the end: a spot from an earlier visit isn't this one's.
            TranscriptReadingSpots.save(nil, for: spotKey)
        }
        TranscriptReadingSpots.appeared(spotKey)
    }

    /// The spot isn't taken again here: on a fold the window resizes this
    /// transcript before it goes, rewrapping its rows at the old offset, and
    /// the row at the top then was a row or so off the reader's (the Duo's
    /// fold test moved 22 to 36 pt). It is saved where the reader's place is
    /// decided; only the count of rows that came in since is brought up to date.
    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        if let spotKey, pendingSpot == nil, spotHold == nil { TranscriptReadingSpots.update(unseen: unseen, for: spotKey) }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        appearedAt = ProcessInfo.processInfo.systemUptime
        // Accessibility on at any point before this (even before this
        // transcript existed, as on a relaunch under XCUITest): its hosts'
        // subtrees can stay empty although drawn, so ask them once.
        if accessibilityTurnedOnBeforeAppearing || AccessibilityTurnOn.last != nil {
            accessibilityTurnedOnBeforeAppearing = false
            wakeHostedAccessibility()
        }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        // Off screen: no scroll to finish (and no display link left ticking).
        stopAnimation()
        appearedAt = nil
        if let spotKey { TranscriptReadingSpots.disappeared(spotKey) }
    }

    @objc private nonisolated func accessibilityDidTurnOn() {
        let at = ProcessInfo.processInfo.systemUptime
        DispatchQueue.main.async { [weak self] in self?.accessibilityTurnedOn(at: at) }
    }

    private func accessibilityTurnedOn(at uptime: TimeInterval) {
        if appearedAt != nil {
            // On while it shows, or just before: either way accessibility is
            // on now, so waking can't cause the scroll jump waking early did.
            wakeHostedAccessibility()
        } else {
            accessibilityTurnedOnBeforeAppearing = true
        }
    }

    private func wakeHostedAccessibility() {
        for host in [composerHost, topHost, pillHost] { host.wakeAccessibility() }
    }

    private func applyChrome() {
        NSLayoutConstraint.deactivate([composerBottom])
        composerBottom = composerHost.view.bottomAnchor.constraint(lessThanOrEqualTo: chrome.composerIgnoresBottomSafeArea
            ? view.bottomAnchor : view.safeAreaLayoutGuide.bottomAnchor)
        composerBottom.isActive = true
        // Always under the container's bottom (the keyboard's top), too.
        if composerFloor == nil {
            composerFloor = composerHost.view.bottomAnchor.constraint(lessThanOrEqualTo: view.bottomAnchor)
            composerFloor?.isActive = true
        }
        composerFloor?.constant = -(chrome.composerGap + simulatedKeyboard)
        collectionView.topEdgeEffect.style = chrome.softTopEdge ? .soft : .automatic
        applyRestingEdge()
        band.backgroundColor = chrome.stackBand
        band.isHidden = chrome.stackBand == nil
        applyBandTop()
        NSLayoutConstraint.deactivate(composerEdges + pillPlacement)
        let guide = view.safeAreaLayoutGuide
        let trailing = chrome.composerIgnoresTrailingSafeArea ? view.trailingAnchor : guide.trailingAnchor
        composerEdges = [
            composerHost.view.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
            composerHost.view.trailingAnchor.constraint(equalTo: trailing),
        ]
        switch chrome.pill {
        case .trailing:
            pillPlacement = [pillHost.view.trailingAnchor.constraint(equalTo: trailing)]
        case .center:
            // The band's width is the composer's: the pill is centred over it.
            pillPlacement = [pillHost.view.leadingAnchor.constraint(equalTo: composerHost.view.leadingAnchor),
                             pillHost.view.trailingAnchor.constraint(equalTo: composerHost.view.trailingAnchor)]
        }
        NSLayoutConstraint.activate(composerEdges + pillPlacement)
        view.setNeedsLayout()
    }

    /// The composer's resting edge: `composerGap` above the bottom safe
    /// area, or, while that inset is only a home indicator's, its own
    /// padding (`composerRestDrop`) inside it, over a backdrop to the edge.
    /// Before, the folded Duo's composer stood its 8-point padding plus
    /// the gap above the indicator's 34-point inset, with rows showing
    /// through the 42 points under it.
    private func applyRestingEdge() {
        let window = view.window?.safeAreaInsets.bottom ?? 0
        let bottom = view.safeAreaInsets.bottom
        // A keyboard ends the container at its top (no bottom inset left);
        // a tab bar makes the inset taller than the window's own.
        let rests = !chrome.composerIgnoresBottomSafeArea && simulatedKeyboard == 0 && chrome.composerRestDrop > 0
            && bottom > 0.5 && bottom <= window + 0.5
        restsOnIndicator = rests
        composerBottom.constant = -(chrome.composerGap + simulatedKeyboard) + (rests ? chrome.composerRestDrop : 0)
        backdropTop.constant = rests ? -chrome.composerRestDrop : 0
        backdrop.backgroundColor = chrome.restingBackdrop
        backdrop.isHidden = !rests || chrome.restingBackdrop == nil
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        if composerBottom != nil, backdropTop != nil { applyRestingEdge() }
    }

    // MARK: Hosted chrome

    /// The composer, under the transcript's bottom edge.
    func setComposer(_ composer: AnyView) { composerHost.rootView = resizing(composer) }

    private func resizing(_ content: AnyView) -> AnyView {
        AnyView(content.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { [weak self] _ in self?.view.setNeedsLayout() })
    }

    /// Over the rows, between the header and the composer (the Workbench);
    /// nil shows the rows. The rows stay loaded underneath, at their place.
    func setCover(_ cover: AnyView?) {
        let covered = cover != nil
        coverHost.rootView = cover ?? AnyView(EmptyView())
        guard coverHost.view.isHidden == covered else { return }
        coverHost.view.isHidden = !covered
        if covered { NSLayoutConstraint.activate(coverConstraints) } else { NSLayoutConstraint.deactivate(coverConstraints) }
        collectionView.isHidden = covered
        collectionView.accessibilityElementsHidden = covered || rowsHidden
        pillHost.view.isHidden = covered
    }

    /// Above the transcript's top (a find bar, a header); rows scroll under it.
    func setTop(_ top: AnyView?) {
        guard top != nil || hasTop else { return }
        if hasTop != (top != nil) { view.setNeedsLayout() }
        hasTop = top != nil
        topHost.rootView = top.map(resizing) ?? AnyView(EmptyView())
        topHost.view.isHidden = top == nil
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let width = view.bounds.width
        let composer = composerHost.measure(width: composerHost.view.bounds.width > 0 ? composerHost.view.bounds.width : width)
        let top = hasTop ? topHost.measure(width: topHost.view.bounds.width > 0 ? topHost.view.bounds.width : width) : 0
        if abs(composerHeight.constant - composer) > 0.5 || abs(topHeight.constant - top) > 0.5 {
            composerHeight.constant = composer
            topHeight.constant = top
            view.layoutIfNeeded()
        }
        applyRowMetrics()
        updateInsets()
        restoreSpot()
        keepInRange("layout")
        logGeometry()
    }

    private func applyRowMetrics() {
        var metrics = chrome.rows
        metrics.leading = view.safeAreaInsets.left
        metrics.trailing = chrome.rowsTrailingClear ?? view.safeAreaInsets.right
        if layout.metrics != metrics { layout.metrics = metrics }
    }

    /// The insets come from where the header and composer are; only a real change is written.
    private func updateInsets() {
        let top = (hasTop ? topHost.view.frame.maxY : view.safeAreaInsets.top)
        var bottom = view.bounds.maxY - composerHost.view.frame.minY
        if pillHasLane, pill.shown { bottom += pillHost.view.bounds.height }
        bottom = max(0, bottom)
        let insets = collectionView.contentInset
        guard abs(insets.top - top) > 0.5 || abs(insets.bottom - bottom) > 0.5 else { return }
        counters.insetWrites += 1
        let next = UIEdgeInsets(top: top, left: 0, bottom: bottom, right: 0)
        collectionView.contentInset = next
        collectionView.verticalScrollIndicatorInsets = next
        log?(String(format: "v2 insets top=%.1f bottom=%.1f atEnd=%@", top, bottom, "\(atEnd)"))
    }

    // MARK: Rows

    /// Posted as the reader starts dragging, or as rows appended at the end
    /// move the rows on screen: what's selected in a row ends then.
    nonisolated static let rowsWillMove = Notification.Name("TranscriptController.rowsWillMove")

    /// The rows in order, and those whose content changed. Only an order
    /// change goes through a snapshot; a changed row (a streamed token)
    /// reconfigures its own cell if it's on screen, nothing else.
    func setRows(_ next: [AnyHashable], changed: [AnyHashable] = []) {
        loadViewIfNeeded()
        if next != ids {
            var seen = Set<AnyHashable>()
            let unique = next.filter { seen.insert($0).inserted }
            if unique.count != next.count { log?("v2 dropped \(next.count - unique.count) duplicate ids") }
            let appended = Self.appendedCount(old: ids, new: unique)
            // At the end, new rows (any but older ones paged in above) move the ones on screen.
            if atEnd, !Self.prepended(old: ids, new: unique) { NotificationCenter.default.post(name: Self.rowsWillMove, object: self) }
            // Older rows going in above: what the reader sees stays put, in
            // the update itself. UIKit asks `targetOffset` once the new rows
            // have frames and before any cell lays out, so none lays out at
            // the old offset (where the new rows now are) to be measured
            // there and moved on. The kept row is the reader's: rows above it
            // grow upward, it and the rows below grow down.
            if Self.prepended(old: ids, new: unique), let kept = topRow() {
                prependAnchor = kept
                layout.readerRow = kept.id
            }
            var snapshot = NSDiffableDataSourceSnapshot<Int, TranscriptRowID>()
            snapshot.appendSections([0])
            snapshot.appendItems(unique.map(TranscriptRowID.init), toSection: 0)
            counters.applies += 1
            ids = unique
            dataSource.apply(snapshot, animatingDifferences: false)
            if let kept = prependAnchor {
                // UIKit didn't ask (no window): from the frames, once laid out.
                prependAnchor = nil
                collectionView.layoutIfNeeded()
                if let target = keptOffset(kept) { write(target, "prepend") }
            }
            layout.forget(keeping: seen)
            if appended > 0, !atEnd { unseen += appended }
            nearTopArmed = true
            if let pending = pendingScroll, seen.contains(pending.id) {
                collectionView.layoutIfNeeded()
                scrollTo(pending.id, position: pending.position)
            }
        }
        reconfigure(changed)
        updatePill()
    }

    /// Reconfigures the cells on screen for these rows; off-screen rows
    /// pick up their content when they show.
    func reconfigure(_ changed: [AnyHashable]) {
        var updated: [TranscriptCell] = []
        for id in changed {
            guard let indexPath = dataSource.indexPath(for: TranscriptRowID(id)),
                  let cell = collectionView.cellForItem(at: indexPath) as? TranscriptCell else { continue }
            configure(cell, id)
            updated.append(cell)
        }
        guard !updated.isEmpty else { return }
        measure(updated)
        // A reconfigured row measured before SwiftUI applied it keeps its old
        // height, and nothing else lays out while the reader is still: a
        // photo arriving on a shown message stood over the rows below it.
        remeasureNextTurn()
    }

    /// "Row A is now row B": it keeps its measured height, so the swap that
    /// follows doesn't move anything.
    func carry(from old: AnyHashable, to new: AnyHashable) {
        layout.carryHeight(from: old, to: new)
    }

    private func configure(_ cell: TranscriptCell, _ id: AnyHashable) {
        counters.configures += 1
        let view = content(id)
        // Its ideal height, as a lazy stack proposes: a row with a flexible
        // `frame(maxHeight:)` (a clamped long message) otherwise grows to
        // whatever height the sizing pass offers.
        // The cell has no safe area (`TranscriptCell`).
        cell.contentConfiguration = UIHostingConfiguration {
            view.fixedSize(horizontal: false, vertical: true).id(id)
        }
            .margins(.all, 0)
            .minSize(width: 0, height: 0)
    }

    /// Rows after the old last row: new at the end, for the pill's count.
    static func appendedCount(old: [AnyHashable], new: [AnyHashable]) -> Int {
        guard let last = old.last else { return 0 }
        guard let index = new.lastIndex(of: last) else { return 0 }
        return new.count - index - 1
    }

    /// Rows went in above the old first row: older history paged in.
    static func prepended(old: [AnyHashable], new: [AnyHashable]) -> Bool {
        guard let first = old.first, let index = new.firstIndex(of: first) else { return false }
        return index > 0
    }

    /// The first row whose bottom is below the top of what the reader sees,
    /// and how far its top is below that.
    private func topRow() -> (id: AnyHashable, distance: CGFloat)? {
        let top = collectionView.contentOffset.y + collectionView.contentInset.top
        let frames = layout.frames
        guard var index = TranscriptGeometry.firstIndex(endingBelow: top, frames: frames) else { return nil }
        // A row across the top edge is before it: it grows upward.
        if frames[index].minY < top - 0.5, index + 1 < frames.count { index += 1 }
        return (layout.ids[index], frames[index].minY - top)
    }

    // MARK: Requests

    /// Goes to the end and stays there: from far up, a jump to a screen above
    /// the end (which lays the end out), then a short animation.
    func jumpToLatest(animated: Bool = true) {
        loadViewIfNeeded()
        pendingScroll = nil
        pendingSpot = nil
        spotHold = nil
        atEnd = true
        unseen = 0
        layout.readerRow = nil
        log?("v2 jumpToLatest animated=\(animated)")
        if let spotKey { TranscriptReadingSpots.save(nil, for: spotKey) }
        let height = collectionView.bounds.height
        if !animated || collectionView.window == nil {
            write(maxOffset, "jump")
            updatePill()
            return
        }
        if maxOffset - collectionView.contentOffset.y > height * 2 {
            write(maxOffset - height, "jump near the end")
            collectionView.layoutIfNeeded()
        }
        animate()
        updatePill()
    }

    /// Takes the reader to a row (a find match, the unread row), at the top or centred.
    func scrollTo(_ id: AnyHashable, position: TranscriptRowPosition, animated: Bool = false) {
        loadViewIfNeeded()
        collectionView.layoutIfNeeded()
        guard let frame = layout.frame(of: id) else {
            // Not in yet (the first unread, before its page lands): go there when it is.
            pendingScroll = (id, position)
            log?("v2 scrollTo \(describe(id)) waits for its row")
            return
        }
        pendingScroll = nil
        pendingSpot = nil
        spotHold = nil
        stopAnimation()
        atEnd = false
        let visible = collectionView.bounds.height - collectionView.contentInset.top - collectionView.contentInset.bottom
        let distance = position == .top ? 0 : max(0, (visible - frame.height) / 2)
        let target = clamp(frame.minY - collectionView.contentInset.top - distance)
        log?("v2 scrollTo \(describe(id)) \(position)")
        if animated { collectionView.setContentOffset(CGPoint(x: collectionView.contentOffset.x, y: target), animated: true) } else { write(target, "scrollTo") }
        layout.readerRow = id
        updatePill()
        saveSpot()
    }

    // MARK: The reading spot

    /// The row at the top of what the reader sees and how far below the top
    /// it starts, or the end.
    private func saveSpot() {
        guard let spotKey, isViewLoaded, pendingSpot == nil else { return }
        // Still settling into a restored spot: that spot stands.
        if let hold = spotHold, ProcessInfo.processInfo.systemUptime < hold.until { return TranscriptReadingSpots.save(hold.spot, for: spotKey) }
        guard !atEnd, let row = topRow() else { return TranscriptReadingSpots.save(nil, for: spotKey) }
        TranscriptReadingSpots.save(.init(row: row.id, distance: row.distance, unseen: unseen), for: spotKey)
    }

    /// Opens at the spot the transcript this one replaces was at, once its
    /// row is in, and keeps that row there while the rows settle.
    private func restoreSpot() {
        if let hold = spotHold {
            guard !touching, ProcessInfo.processInfo.systemUptime < hold.until, let row = hold.spot.row,
                  let frame = layout.frame(of: row) else { spotHold = nil; return }
            let target = clamp(frame.minY - collectionView.contentInset.top - hold.spot.distance)
            if abs(target - collectionView.contentOffset.y) > 0.5 { write(target, "spot hold") }
            return
        }
        guard let spot = pendingSpot else { return }
        guard let row = spot.row else { pendingSpot = nil; return }
        guard let frame = layout.frame(of: row) else {
            // Gone from the rows (or none yet): only the first rows can bring it.
            if !ids.isEmpty { pendingSpot = nil; log?("v2 spot: its row is gone") }
            return
        }
        pendingSpot = nil
        stopAnimation()
        atEnd = false
        unseen = spot.unseen
        layout.readerRow = row
        write(clamp(frame.minY - collectionView.contentInset.top - spot.distance), "spot")
        spotHold = (spot, ProcessInfo.processInfo.systemUptime + Self.spotHoldTime)
        updatePill()
    }

    // MARK: The one writer

    /// A finger is down, the reader's drag runs, or its fling does.
    private var touching: Bool {
        collectionView.isTracking || collectionView.isDragging || collectionView.isDecelerating || simulatedTouch
    }
    private var simulatedTouch = false

    private func bounds() -> (content: CGFloat, height: CGFloat, top: CGFloat, bottom: CGFloat) {
        (layout.collectionViewContentSize.height, collectionView.bounds.height,
         collectionView.contentInset.top, collectionView.contentInset.bottom)
    }

    var maxOffset: CGFloat {
        let b = bounds()
        return TranscriptGeometry.maxOffset(contentHeight: b.content, boundsHeight: b.height, topInset: b.top, bottomInset: b.bottom)
    }

    private func clamp(_ y: CGFloat) -> CGFloat {
        let b = bounds()
        return TranscriptGeometry.clamp(y, contentHeight: b.content, boundsHeight: b.height, topInset: b.top, bottomInset: b.bottom)
    }

    var distanceToEnd: CGFloat {
        let b = bounds()
        return TranscriptGeometry.distanceToEnd(offset: collectionView.contentOffset.y, contentHeight: b.content,
            boundsHeight: b.height, bottomInset: b.bottom)
    }

    /// After every layout pass, unless a finger or a fling is moving the
    /// view (UIKit bounces it back from past either edge itself): at the end
    /// while the view is at it, and never past it. The only place anything
    /// automatic moves the view.
    private func keepInRange(_ why: String) {
        guard isViewLoaded, collectionView.bounds.height > 0 else { return }
        if readerMoved, !touching { readerRested("unannounced") }
        guard !touching, !animating else { return }
        let y = collectionView.contentOffset.y
        let target = atEnd ? maxOffset : clamp(y)
        guard abs(target - y) > 0.25 else { return }
        write(target, why)
        // Clamped back from past the end: the reader is at it.
        if !atEnd, distanceToEnd <= Self.atEndSlack { atEnd = true; unseen = 0; saveSpot() }
    }

    /// A `v2 geo` line in the scroll log, as the old transcript's `geo`
    /// lines: offset, content, insets, how far past the end (positive is
    /// blank) and the rows on screen. Only when something changed.
    private func logGeometry() {
        guard let log else { return }
        let b = bounds()
        let visible = collectionView.indexPathsForVisibleItems.map(\.item).sorted()
        let ids = [visible.first, visible.last].compactMap { $0 }.compactMap { layout.ids.indices.contains($0) ? describe(layout.ids[$0]) : nil }
        let line = String(format: "v2 geo offset=%.1f content=%.1f container=%.1f insetTop=%.1f insetBottom=%.1f past=%.1f",
                          collectionView.contentOffset.y, b.content, b.height, b.top, b.bottom, -distanceToEnd)
            + " rows=\(visible.count) atEnd=\(atEnd) touching=\(touching) visible=\(ids.joined(separator: "…"))"
            + (abs(collectionView.contentSize.height - b.content) > 0.5 ? String(format: " lag=%.1f", collectionView.contentSize.height - b.content) : "")
        guard line != lastGeometry else { return }
        lastGeometry = line
        log(line)
    }
    private var lastGeometry = ""

    private func write(_ y: CGFloat, _ why: String) {
        let target = clamp(y)
        counters.offsetWrites += 1
        log?(String(format: "v2 offset %@ from %.1f to %.1f atEnd=%@", why, collectionView.contentOffset.y, target, "\(atEnd)"))
        // Not `contentOffset =`: that leaves UIKit's own bounce running (from
        // past the end after a row at the end shrank), which pulled the view
        // 3 pt off the end each frame for 0.3 s while this put it back.
        collectionView.setContentOffset(CGPoint(x: collectionView.contentOffset.x, y: target), animated: false)
        if abs(collectionView.contentSize.height - layout.collectionViewContentSize.height) > 0.5 { collectionView.setNeedsLayout() }
    }

    /// "↓": a frame at a time toward the live end. UIKit's animated
    /// `setContentOffset` aims at a fixed point: worked out from estimated
    /// heights, it ran 2,400 pt past the end when the rows measured shorter.
    /// Each frame here is the current end less what's left of the starting
    /// distance, clamped, so it lands on the measured end and never passes it.
    private func animate() {
        let distance = maxOffset - collectionView.contentOffset.y
        guard abs(distance) > 0.5 else { return }
        animation?.invalidate()
        animating = true
        animationStart = CACurrentMediaTime()
        animationDistance = distance
        let link = CADisplayLink(target: TranscriptDisplayLinkTarget { [weak self] in
            guard let self else { return false }
            self.animationFrame()
            return true
        }, selector: #selector(TranscriptDisplayLinkTarget.tick(_:)))
        link.add(to: .main, forMode: .common)
        animation = link
    }

    private var animation: CADisplayLink?
    private var animationStart: CFTimeInterval = 0
    private var animationDistance: CGFloat = 0
    private static let animationDuration: CFTimeInterval = 0.3

    private func animationFrame() {
        guard animating else { return stopAnimation() }
        let progress = min(1, (CACurrentMediaTime() - animationStart) / Self.animationDuration)
        let eased = 1 - pow(1 - progress, 3)
        counters.offsetWrites += 1
        collectionView.contentOffset = CGPoint(x: collectionView.contentOffset.x, y: clamp(maxOffset - animationDistance * (1 - eased)))
        if progress >= 1 {
            stopAnimation()
            log?("v2 animation ended")
            keepInRange("after animation")
            updatePill()
        }
    }

    private func stopAnimation() {
        animating = false
        animation?.invalidate()
        animation = nil
    }

    /// The offset that puts a kept row back where it was, from the layout's frames.
    private func keptOffset(_ kept: (id: AnyHashable, distance: CGFloat)) -> CGFloat? {
        layout.frame(of: kept.id).map { clamp($0.minY - collectionView.contentInset.top - kept.distance) }
    }

    // MARK: TranscriptLayoutAnchoring

    /// After rows go in or out, or the width changes: the end if at it,
    /// else where it was, clamped. Older rows paged in: the kept row where
    /// it was, even under a finger or a fling (the old offset is now rows
    /// the reader never saw).
    func targetOffset(proposed: CGPoint, in layout: TranscriptListLayout) -> CGPoint {
        guard collectionView != nil, collectionView.bounds.height > 0 else { return proposed }
        if let kept = prependAnchor, let target = keptOffset(kept) {
            prependAnchor = nil
            counters.offsetWrites += 1
            log?(String(format: "v2 offset prepend from %.1f to %.1f atEnd=%@", proposed.y, target, "\(atEnd)"))
            return CGPoint(x: proposed.x, y: target)
        }
        guard !touching else { return proposed }
        return CGPoint(x: proposed.x, y: atEnd ? maxOffset : clamp(proposed.y))
    }

    // MARK: Layout passes

    private func transcriptDidLayout() {
        if animating { counters.animationLayouts += 1 } else { counters.layouts += 1 }
        measureStaleCells()
        keepInRange("transcript layout")
        updatePill()
        checkNearTop()
        logGeometry()
    }

    /// UIKit sizes a cell when it shows and when it asks to, not when only
    /// the width changes, and a measure taken before SwiftUI applied a new
    /// configuration is the old size: rows kept heights 20 to 60 pt off
    /// (a short bubble stood 140 pt tall). After each transcript layout pass
    /// the rows on screen measure again, and any that changed by more than
    /// 1 pt go through the layout's own invalidation.
    /// About ten rows, only when something laid out; nothing at rest.
    private func measureStaleCells() {
        guard collectionView.bounds.width > 0 else { return }
        measure(collectionView.visibleCells)
        remeasureNextTurn()
    }

    /// SwiftUI can apply a new configuration after a measure; look once
    /// more on the next turn. Nothing changed, nothing is written.
    private func remeasureNextTurn() {
        guard !remeasureScheduled else { return }
        remeasureScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.remeasureScheduled = false
            self.measure(self.collectionView.visibleCells)
        }
    }
    private var remeasureScheduled = false
    /// Inside a re-measure's offset adjustment.
    private var adjusting = false

    /// These rows measured now. Any that changed by more than 1 pt take
    /// their new heights together, in one invalidation (one layout pass),
    /// whose offset adjustment is what grew upward, as for one row.
    private func measure(_ cells: [UICollectionViewCell]) {
        guard collectionView.bounds.width > 0 else { return }
        var sizes: [(index: Int, height: CGFloat)] = []
        for cell in cells {
            guard let cell = cell as? TranscriptCell, let indexPath = collectionView.indexPath(for: cell),
                  layout.ids.indices.contains(indexPath.item),
                  let original = layout.layoutAttributesForItem(at: indexPath), original.size.width > 0 else { continue }
            let fitted = cell.preferredLayoutAttributesFitting(original).size.height
            if abs(fitted - original.size.height) > 1 { sizes.append((indexPath.item, fitted)) }
        }
        guard !sizes.isEmpty else { return }
        let before = layout.collectionViewContentSize.height
        let context = UICollectionViewLayoutInvalidationContext()
        context.contentOffsetAdjustment = CGPoint(x: 0, y: layout.applyHeights(sizes))
        // The content grows with the rows now, as for one row's self-sizing:
        // without it UIKit's content size lagged until the next pass.
        context.contentSizeAdjustment = CGSize(width: 0, height: layout.collectionViewContentSize.height - before)
        adjusting = true
        layout.invalidateLayout(with: context)
        adjusting = false
    }

    /// Visible rows whose height isn't what they measure now, for the harness.
    func misfitRows() -> [(id: AnyHashable, layout: CGFloat, fitted: CGFloat)] {
        collectionView.visibleCells.compactMap { cell in
            guard let cell = cell as? TranscriptCell, let indexPath = collectionView.indexPath(for: cell),
                  let original = layout.layoutAttributesForItem(at: indexPath) else { return nil }
            let fitted = cell.preferredLayoutAttributesFitting(original).size.height
            return abs(fitted - original.size.height) > 1 ? (layout.ids[indexPath.item], original.size.height, fitted) : nil
        }
    }

    // MARK: Scrolling

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        // The reader's own movement picks their row; an adjustment for rows
        // sizing themselves doesn't.
        if touching, !collectionView.isLayingOut, !adjusting { layout.readerRow = topRow()?.id }
        updatePill()
        checkNearTop()
    }

    /// A touch that moves the view: no longer at the end, at once, before
    /// anything lays out.
    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        NotificationCenter.default.post(name: Self.rowsWillMove, object: self)
        spotHold = nil
        stopAnimation()
        readerMoved = true
        if atEnd { atEnd = false; log?("v2 touch: reading") }
    }

    /// The reader's scroll began and hasn't been seen to come to rest yet.
    /// An offset written while a fling runs can stop it with no "decelerating
    /// ended"; `keepInRange` notices the rest itself.
    private var readerMoved = false

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { readerRested("drag") }
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { readerRested("fling") }

    func scrollViewDidScrollToTop(_ scrollView: UIScrollView) { readerRested("top") }

    func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) { updatePill() }

    /// Where the reader's scroll comes to rest decides: at the end, it stays
    /// there as the end moves; anywhere else, nothing moves it.
    private func readerRested(_ why: String) {
        readerMoved = false
        atEnd = distanceToEnd <= Self.atEndSlack
        // At the end, the end is what's held.
        if atEnd { unseen = 0; layout.readerRow = nil }
        log?(String(format: "v2 reader rested (%@) distance=%.1f atEnd=%@", why, distanceToEnd, "\(atEnd)"))
        updatePill()
        saveSpot()
        logGeometry()
    }

    private func updatePill() {
        guard isViewLoaded else { return }
        let next = TranscriptPillState(shown: !atEnd && distanceToEnd > chrome.nearEnd, unseen: unseen, note: pillNote)
        guard next != pill else { return }
        let placementChanged = next.shown != pill.shown
        pill = next
        pillHost.rootView = pillContent(next) { [weak self] in self?.jumpToLatest() }
        let drawn = next.shown
        pillHost.view.isUserInteractionEnabled = drawn
        UIView.animate(withDuration: 0.2) { self.pillHost.view.alpha = drawn ? 1 : 0 }
        if placementChanged, pillHasLane {
            applyBandTop()
            view.setNeedsLayout()
        }
    }

    private var pillHasLane: Bool { chrome.pill == .center }

    private func applyBandTop() {
        guard bandToComposer != nil else { return }
        let lane = pillHasLane && pill.shown
        bandToComposer.isActive = !lane
        bandToPill.isActive = lane
    }

    /// Something waiting at the end, for the pill ("Question"). It doesn't
    /// move the reader.
    var pillNote: String? {
        didSet { if pillNote != oldValue { updatePill() } }
    }

    private func checkNearTop() {
        guard nearTopArmed, !ids.isEmpty, collectionView.bounds.height > 0 else { return }
        let top = collectionView.contentOffset.y + collectionView.contentInset.top
        guard top < chrome.nearTop else { return }
        nearTopArmed = false
        log?(String(format: "v2 near top %.1f", top))
        onNearTop?()
    }

    // MARK: Tap to close the keyboard

    @objc private func tappedTranscript(_ recognizer: UITapGestureRecognizer) {
        guard recognizer.state == .ended else { return }
        // After the tap's own handlers: a text link acts as the touch ends,
        // and resigning in the same pass dropped it.
        guard let window = view.window else { return }
        dismissKeyboard(window)
        if let onEmptyTap, collectionView.indexPathForItem(at: recognizer.location(in: collectionView)) == nil { onEmptyTap() }
    }

    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        // Paging and an inner sideways scroller never both move.
        if recognizer === pagePan, let scroller = other.view as? UIScrollView, scroller !== collectionView { return false }
        return true
    }

    func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
        guard recognizer === pagePan, let pan = recognizer as? UIPanGestureRecognizer else { return true }
        let velocity = pan.velocity(in: collectionView)
        let start = pan.location(in: view)
        return TranscriptPaging.begins(velocity: velocity, start: start, width: view.bounds.width)
            && !Self.sidewaysScroller(at: pan.location(in: collectionView), in: collectionView)
    }

    @objc private func pannedPage(_ pan: UIPanGestureRecognizer) {
        let translation = pan.translation(in: view).x
        switch pan.state {
        case .changed:
            onPage?(translation, nil)
        case .ended:
            onPage?(translation, translation + pan.velocity(in: view).x * 0.2)
        case .cancelled, .failed:
            onPage?(0, 0)
        default:
            break
        }
    }

    /// A view under the point that scrolls sideways on its own, short of the transcript.
    static func sidewaysScroller(at point: CGPoint, in container: UIView) -> Bool {
        var view = container.hitTest(point, with: nil)
        while let current = view, current !== container {
            if let scroller = current as? UIScrollView, scroller.contentSize.width > scroller.bounds.width + 1 { return true }
            view = current.superview
        }
        return false
    }

    /// A tap on a row's text field (a secret request's, a question's answer)
    /// gives it the keyboard: ending editing after it took the focus away at
    /// once, and nothing could be typed there (Nov 1).
    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        !Self.landsOnTextInput(touch, below: collectionView)
    }

    /// The touch is on an editable text field or view, or inside one, or on
    /// a read-only text view holding a selection (a message's, selected in
    /// place: the tap adjusts it), short of `container`.
    static func landsOnTextInput(_ touch: UITouch, below container: UIView?) -> Bool {
        var view = touch.view
        while let current = view, current !== container {
            if current is UITextField { return true }
            if let text = current as? UITextView, text.isEditable || text.isFirstResponder { return true }
            view = current.superview
        }
        return false
    }

    // MARK: Harness

    /// A finger down on the transcript (the harness can't touch).
    /// Let go past either edge, UIKit bounces back (as a fling, not reported
    /// here): the release lands in range.
    func simulateTouch(_ down: Bool) {
        if !down, collectionView.contentOffset.y != clamp(collectionView.contentOffset.y) {
            collectionView.setContentOffset(CGPoint(x: 0, y: clamp(collectionView.contentOffset.y)), animated: false)
        }
        simulatedTouch = down
        if down { scrollViewWillBeginDragging(collectionView) } else { scrollViewDidEndDragging(collectionView, willDecelerate: false) }
    }

    /// The finger, or a fling, moves the view to `y`.
    func simulateMove(to y: CGFloat, beforeLayout: () -> Void = {}) {
        collectionView.contentOffset.y = y
        scrollViewDidScroll(collectionView)
        beforeLayout()
        collectionView.layoutIfNeeded()
    }

    /// A fling that UIKit ends without telling us: the view moves, and nothing reports the rest.
    func simulateFlingCutShort(to y: CGFloat) {
        simulateTouch(true)
        simulateMove(to: clamp(y))
        simulatedTouch = false
    }

    /// A drag to `y`, let go there.
    func simulateReaderScroll(to y: CGFloat, beforeLayout: () -> Void = {}) {
        simulateTouch(true)
        collectionView.contentOffset.y = clamp(y)
        scrollViewDidScroll(collectionView)
        beforeLayout()
        collectionView.layoutIfNeeded()
        simulateTouch(false)
    }

    func resetCounters() {
        counters = Counters()
    }

    var composerFrame: CGRect { composerHost.view.frame }
    var isAnimating: Bool { animating }

    #if DEBUG
    /// Where the rows' content runs, in window coordinates: their leading and
    /// trailing edges (the composer lines up with them beside two pages).
    /// Laid out first: `viewDidLayoutSubviews` writes the row metrics, which
    /// rebuild the frames only on the collection view's next pass, so frames
    /// read before it are the last width's.
    var qaRowsFrame: CGRect? {
        collectionView.layoutIfNeeded()
        guard let window = view.window, let first = layout.frames.first else { return nil }
        let rect = CGRect(x: first.minX, y: 0, width: first.width, height: collectionView.bounds.height)
        return collectionView.convert(rect.offsetBy(dx: 0, dy: collectionView.contentOffset.y), to: window)
    }

    var qaGeometry: [String: Any] {
        func box(_ rect: CGRect) -> [String: Any] { ["x": rect.minX, "y": rect.minY, "width": rect.width, "height": rect.height] }
        // First: it lays the rows out, so the frames below are current too.
        let rows = qaRowsFrame
        var out: [String: Any] = ["stack": box(composerHost.view.convert(composerHost.view.bounds, to: nil)), "atEnd": atEnd,
                                  "insetBottom": collectionView.contentInset.bottom, "pillShown": pill.shown]
        if pill.shown { out["pill"] = box(pillHost.view.convert(pillHost.view.bounds, to: nil)) }
        if !band.isHidden {
            out["band"] = box(band.convert(band.bounds, to: nil))
            var alpha: CGFloat = 0
            band.backgroundColor?.getWhite(nil, alpha: &alpha)
            out["bandOpaque"] = band.alpha >= 1 && alpha >= 1
        }
        if let last = layout.ids.last, let frame = layout.frame(of: last) { out["lastRow"] = box(collectionView.convert(frame, to: nil)) }
        if let rows, !collectionView.isHidden { out["rows"] = box(rows) }
        if let spotKey { out["key"] = spotKey }
        return out
    }
    #endif
}

/// A row's id as the diffable data source holds it. Swift 6 requires the
/// snapshot's item identifiers to be `Sendable`, and `AnyHashable` isn't.
/// The wrapper is `@unchecked Sendable` because the snapshot is built,
/// applied and read only on the main actor (the controller is
/// `@MainActor`), and the ids are the app's own values (BB's are `String`s).
/// The rest of the API keeps `AnyHashable`; nothing else changes.
struct TranscriptRowID: Hashable, @unchecked Sendable {
    let id: AnyHashable
    init(_ id: AnyHashable) { self.id = id }
}

/// A display link holds its target strongly; this breaks the cycle.
/// A display link's target. `frame` answers whether its owner is still
/// there: once it's gone (a conversation closed mid-scroll), the link stops
/// itself. Left running, it ticked every frame for the rest of the launch,
/// keeping the phone awake and the app from ever going idle.
final class TranscriptDisplayLinkTarget: NSObject {
    let frame: () -> Bool
    #if DEBUG
    /// Targets alive, so links alive (a link holds its target until invalidated): `qa-duo/counts`.
    nonisolated(unsafe) static var live = 0
    deinit { Self.live -= 1 }
    #endif
    init(_ frame: @escaping () -> Bool) {
        self.frame = frame
        #if DEBUG
        Self.live += 1
        #endif
    }
    @objc func tick(_ link: CADisplayLink) {
        if !frame() { link.invalidate() }
    }
}

/// Lays out, then tells the controller, which keeps the view in range.
final class TranscriptCollectionView: UICollectionView {
    var didLayout: (() -> Void)?
    /// Inside UIKit's own layout pass (cells sizing themselves).
    private(set) var isLayingOut = false

    override func layoutSubviews() {
        isLayingOut = true
        super.layoutSubviews()
        isLayingOut = false
        didLayout?()
    }
}

/// A row: its SwiftUI content, as tall as it measures at the row's width.
final class TranscriptCell: UICollectionViewCell {
    /// No safe area in a row: the layout's metrics keep rows clear of the
    /// sides' safe area (a cell on the left page of two was inset again by
    /// the window's status column a screen away), and the content insets
    /// clear of the header and composer.
    /// A hosted row sized itself with the safe area it overlapped added (a
    /// row under the 62 pt header measured 62 pt taller there), so rows
    /// changed height as they scrolled across either edge, and those
    /// changes, measured late, moved the reader (34 pt as older pages came in).
    override var safeAreaInsets: UIEdgeInsets { .zero }

    override func preferredLayoutAttributesFitting(_ attributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        let fitted = attributes.copy() as! UICollectionViewLayoutAttributes
        // A just-set configuration lands in SwiftUI on layout; measure after it.
        let width = attributes.size.width
        contentView.layoutIfNeeded()
        let size = contentView.systemLayoutSizeFitting(
            CGSize(width: width, height: UIView.layoutFittingCompressedSize.height),
            withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel)
        fitted.size = CGSize(width: width, height: TranscriptListLayout.pixel(size.height))
        return fitted
    }
}

/// SwiftUI chrome in the container: its height measured at its width, set
/// as a constraint, so wrapping text sizes it right.
enum AccessibilityTurnOn {
    static let names: [Notification.Name] = [
        Notification.Name("AXFrontBoardCategoriesDidInstallNotification"),
        UIAccessibility.voiceOverStatusDidChangeNotification,
        UIAccessibility.switchControlStatusDidChangeNotification,
    ]
    private static let latest = OSAllocatedUnfairLock<TimeInterval?>(initialState: nil)
    @MainActor private static var watching = false

    static var last: TimeInterval? { latest.withLock { $0 } }

    @MainActor static func watch() -> TimeInterval {
        if !watching {
            watching = true
            for name in names {
                NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { _ in
                    let now = ProcessInfo.processInfo.systemUptime
                    latest.withLock { $0 = now }
                }
            }
        }
        return ProcessInfo.processInfo.systemUptime
    }
}

/// The cover's host: as big as its constraints, not its content.
final class TranscriptCoverHost: UIHostingController<AnyView> {
    init() {
        super.init(rootView: AnyView(EmptyView()))
        sizingOptions = []
        safeAreaRegions = []
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear
        view.isHidden = true
        // Its size is its constraints': it never pulls the composer toward the header.
        view.setContentHuggingPriority(.fittingSizeLevel, for: .vertical)
        view.setContentCompressionResistancePriority(.fittingSizeLevel, for: .vertical)
    }
}

final class TranscriptHost: UIHostingController<AnyView> {
    init() {
        super.init(rootView: AnyView(EmptyView()))
        sizingOptions = .intrinsicContentSize
        // Placed by the container; SwiftUI doesn't add the safe area again.
        safeAreaRegions = []
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear
        view.setContentHuggingPriority(.defaultLow, for: .vertical)
        view.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
    }

    func wakeAccessibility() {
        _ = view.accessibilityElementCount()
    }

    /// Its content's height changing (the composer grew a line) lays out
    /// the container, which measures again at the real width.
    func measure(width: CGFloat) -> CGFloat {
        guard width > 0 else { return 0 }
        return TranscriptListLayout.pixel(sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude)).height)
    }
}

/// When a sideways drag on the transcript pages between conversations.
enum TranscriptPaging {
    /// The left edge stays the system's back gesture.
    static let edge: CGFloat = 24

    static func begins(velocity: CGPoint, start: CGPoint, width: CGFloat) -> Bool {
        guard start.x > edge, start.x < width - 8 else { return false }
        return abs(velocity.x) > 2 * abs(velocity.y) && abs(velocity.x) > 80
    }
}

/// Each conversation's reading spot, and whether its transcript is on
/// screen, so a transcript made while another for the same conversation
/// still shows, or just went, opens where that one was. Opening a
/// conversation afresh still lands at its end.
@MainActor
enum TranscriptReadingSpots {
    struct Spot: Equatable {
        /// Nil: at the end.
        var row: AnyHashable?
        var distance: CGFloat = 0
        var unseen = 0
    }

    /// How soon after the last one went a new transcript counts as its rebuild.
    static let rebuildWindow: TimeInterval = 1.5
    private static var spots: [String: Spot] = [:]
    private static var shown: [String: Int] = [:]
    private static var wentAt: [String: TimeInterval] = [:]

    static func save(_ spot: Spot?, for key: String) { spots[key] = spot ?? Spot() }

    /// Rows that came in below a saved spot since it was saved.
    static func update(unseen: Int, for key: String) {
        guard spots[key]?.row != nil else { return }
        spots[key]?.unseen = unseen
    }

    /// The spot to open at when this appearance rebuilds one that's showing or just went.
    static func rebuilt(_ key: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Spot? {
        let showing = shown[key, default: 0] > 0
        let recent = wentAt[key].map { now - $0 < rebuildWindow } ?? false
        guard showing || recent, let spot = spots[key], spot.row != nil else { return nil }
        return spot
    }

    static func appeared(_ key: String) { shown[key, default: 0] += 1 }

    static func disappeared(_ key: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        shown[key] = max(0, shown[key, default: 0] - 1)
        wentAt[key] = now
    }
}
