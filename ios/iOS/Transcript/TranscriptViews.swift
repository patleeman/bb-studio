import SwiftUI
import UIKit
import os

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
    /// Last laid-out bounds width, so scroll-offset passes don't trigger full cell re-measurement.
    private(set) var lastLayoutWidth: CGFloat = 0
    private(set) var widthChangedInLastLayout = false

    override func layoutSubviews() {
        let nextWidth = bounds.width
        widthChangedInLastLayout = nextWidth != lastLayoutWidth
        isLayingOut = true
        super.layoutSubviews()
        isLayingOut = false
        lastLayoutWidth = nextWidth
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
