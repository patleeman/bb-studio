import SwiftUI
import UIKit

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
    var dataSource: UICollectionViewDiffableDataSource<Int, TranscriptRowID>!
    var ids: [AnyHashable] = []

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
    var pagePan: UIPanGestureRecognizer?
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
    var atEnd = true {
        didSet { layout.holdsEnd = atEnd }
    }
    /// Rows that came in at the end while not at it, for the pill.
    var unseen = 0
    var pill = TranscriptPillState()
    /// Something waiting at the end, for the pill ("Question"). It doesn't
    /// move the reader.
    var pillNote: String? {
        didSet { if pillNote != oldValue { updatePill() } }
    }
    /// Within this of the end counts as at it.
    static let atEndSlack: CGFloat = 4

    private let createdAt = AccessibilityTurnOn.watch()
    let composerHost = TranscriptHost()
    private let topHost = TranscriptHost()
    let pillHost = TranscriptHost()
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
    let band = UIView()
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
    var pendingSpot: TranscriptReadingSpots.Spot?
    /// The restored spot, held while the rows above it measure themselves
    /// (their heights at this width aren't known yet), until a touch or this time.
    var spotHold: (spot: TranscriptReadingSpots.Spot, until: TimeInterval)?
    static let spotHoldTime: TimeInterval = 1.5

    /// Our own animated scroll ("↓", a find match) is running, toward
    /// `animationTarget`, worked out again each frame from the measured rows.
    var animating = false
    var animation: CADisplayLink?
    var animationStart: CFTimeInterval = 0
    var animationDistance: CGFloat = 0
    var animationTarget: () -> CGFloat? = { nil }
    static let animationDuration: CFTimeInterval = 0.3
    var nearTopArmed = true
    /// The row a prepend keeps where it was, while its update runs.
    var prependAnchor: (id: AnyHashable, distance: CGFloat)?
    /// A row asked for before it was in the transcript.
    var pendingScroll: (id: AnyHashable, position: TranscriptRowPosition)?
    var simulatedTouch = false
    var lastGeometry = ""
    var remeasureScheduled = false
    /// Row ids configured since the last layout pass, waiting to be measured.
    var newlyConfigured: Set<AnyHashable> = []
    /// Row ids queued for the next-turn remeasure.
    var pendingRemeasure: Set<AnyHashable> = []
    /// Inside a re-measure's offset adjustment.
    var adjusting = false
    /// The reader's scroll began and hasn't been seen to come to rest yet.
    /// An offset written while a fling runs can stop it with no "decelerating
    /// ended"; `keepInRange` notices the rest itself.
    var readerMoved = false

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
    var counters = Counters()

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

    func applyBandTop() {
        guard bandToComposer != nil else { return }
        let lane = pillHasLane && pill.shown
        bandToComposer.isActive = !lane
        bandToPill.isActive = lane
    }
}
