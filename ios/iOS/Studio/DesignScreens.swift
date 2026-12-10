import SwiftUI
import WebKit

/// Where a still's page is on screen: page pixels to view points, for what's drawn over it.
struct DesignStillGeometry: Equatable {
    /// The page's top left corner in the view.
    var origin: CGPoint = .zero
    /// View points per page pixel (the zoom).
    var scale: CGFloat = 0
    /// The page's height at its own width; 0 until the still is drawn.
    var pageHeight: CGFloat = 0

    var ready: Bool { scale > 0 && pageHeight > 0 }
    func view(_ page: CGPoint) -> CGPoint { CGPoint(x: origin.x + page.x * scale, y: origin.y + page.y * scale) }
}

/// A finger (or Apple Pencil) drawing on a still while sketching, in page pixels.
enum DesignStroke {
    case began(CGPoint), moved(CGPoint), ended, cancelled
}

/// A screen's still in one scroll view (`DesignStillView`).
struct DesignStill: UIViewRepresentable {
    let url: URL
    let size: CGSize
    var play: () -> Void
    /// Told when the still leaves fit-to-width or comes back to it.
    var zoomed: (Bool) -> Void = { _ in }
    var identifier = "designStill"
    /// Told where the page is whenever it zooms, pans or lays out.
    var geometry: (DesignStillGeometry) -> Void = { _ in }
    /// A long press on the page: a new pin there.
    var longPress: ((CGPoint) -> Void)?
    /// Sketching: one finger draws (`stroke`), a tap is `sketchTap`, two fingers pan and pinch.
    var sketching = false
    var stroke: (DesignStroke) -> Void = { _ in }
    var sketchTap: (CGPoint) -> Void = { _ in }

    func makeUIView(context: Context) -> DesignStillView {
        let view = DesignStillView(url: url, size: size, play: play)
        update(view)
        return view
    }

    func updateUIView(_ view: DesignStillView, context: Context) { update(view) }

    private func update(_ view: DesignStillView) {
        view.play = play
        view.zoomed = zoomed
        view.identifier = identifier
        view.geometry = geometry
        view.longPress = longPress
        view.stroke = stroke
        view.sketchTap = sketchTap
        view.sketching = sketching
    }
}

/// Draws the screen once, under the scroll view at its own size, takes a picture of it,
/// and shows the picture in a `UIScrollView`: the only scroll view, so a pan
/// moves the picture and nothing inside it rubber-bands. The minimum zoom is
/// fit-to-width, the picture is centred while it's smaller than the view, and
/// the edges bounce lightly. `designStill`'s value is the zoom relative to fit.
final class DesignStillView: UIView, UIScrollViewDelegate {
    var play: () -> Void
    var zoomed: (Bool) -> Void = { _ in }
    var geometry: (DesignStillGeometry) -> Void = { _ in }
    var longPress: ((CGPoint) -> Void)?
    var stroke: (DesignStroke) -> Void = { _ in }
    var sketchTap: (CGPoint) -> Void = { _ in }
    /// One finger draws while sketching; the scroll view takes two to pan (pinch always takes two).
    var sketching = false {
        didSet {
            guard sketching != oldValue else { return }
            scroll.panGestureRecognizer.minimumNumberOfTouches = sketching ? 2 : 1
            draw.isEnabled = sketching
            sketchTapGesture.isEnabled = sketching
            tap.isEnabled = !sketching
            press.isEnabled = !sketching
        }
    }
    private var lastGeometry = DesignStillGeometry()
    private let draw = UIPanGestureRecognizer()
    private let sketchTapGesture = UITapGestureRecognizer()
    private let tap = UITapGestureRecognizer()
    private let press = UILongPressGestureRecognizer()
    private var wasZoomed = false
    var identifier: String {
        get { scroll.accessibilityIdentifier ?? "" }
        set { scroll.accessibilityIdentifier = newValue }
    }
    private let url: URL
    private let size: CGSize
    private let scroll = UIScrollView()
    private let imageView = UIImageView()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let failure = UILabel()
    /// The one render (`DesignScreenRenderer`); cancelled when the view goes.
    private var rendering: Task<Void, Never>?
    private var started = false
    private var fit: CGFloat = 1
    private var laidOutWidth: CGFloat = 0
    /// The page's height at its own width (a screen can be taller than its frame).
    private var pageHeight: CGFloat = 0

    init(url: URL, size: CGSize, play: @escaping () -> Void) {
        self.url = url
        self.size = CGSize(width: max(1, size.width), height: max(1, size.height))
        self.play = play
        super.init(frame: .zero)
        scroll.delegate = self
        scroll.bounces = true
        scroll.bouncesZoom = true
        scroll.alwaysBounceVertical = false
        scroll.alwaysBounceHorizontal = false
        scroll.showsHorizontalScrollIndicator = false
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.decelerationRate = .normal
        scroll.backgroundColor = .secondarySystemBackground
        scroll.accessibilityIdentifier = "designStill"
        scroll.accessibilityLabel = "Design screen"
        scroll.isAccessibilityElement = true
        imageView.contentMode = .scaleToFill
        scroll.addSubview(imageView)
        addSubview(scroll)
        spinner.startAnimating()
        addSubview(spinner)
        failure.text = "This screen didn't draw. Play opens it live."
        failure.font = .preferredFont(forTextStyle: .footnote)
        failure.textColor = .secondaryLabel
        failure.numberOfLines = 0
        failure.textAlignment = .center
        failure.isHidden = true
        addSubview(failure)
        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(doubleTapped(_:)))
        doubleTap.numberOfTapsRequired = 2
        scroll.addGestureRecognizer(doubleTap)
        tap.addTarget(self, action: #selector(tapped))
        tap.require(toFail: doubleTap)
        scroll.addGestureRecognizer(tap)
        // A long press pins a comment on the spot: the phone's right-click.
        press.addTarget(self, action: #selector(pressed(_:)))
        press.minimumPressDuration = 0.45
        scroll.addGestureRecognizer(press)
        draw.addTarget(self, action: #selector(drawing(_:)))
        draw.maximumNumberOfTouches = 1
        draw.isEnabled = false
        scroll.addGestureRecognizer(draw)
        sketchTapGesture.addTarget(self, action: #selector(sketchTapped(_:)))
        sketchTapGesture.isEnabled = false
        scroll.addGestureRecognizer(sketchTapGesture)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        scroll.frame = bounds
        spinner.center = CGPoint(x: bounds.midX, y: bounds.midY)
        failure.frame = bounds.insetBy(dx: 32, dy: 0)
        guard bounds.width > 0 else { return }
        if !started, window != nil { render() }
        if imageView.image != nil, !scroll.isZooming, !scroll.isZoomBouncing, abs(bounds.width - laidOutWidth) > 1 {
            fitToWidth(keepingZoom: laidOutWidth > 0)
        }
        // Not inside SwiftUI's layout pass: the overlay updates on the next turn.
        DispatchQueue.main.async { [weak self] in self?.reportGeometry() }
    }

    deinit { rendering?.cancel() }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        // Off screen: stop drawing (the render holds this view while it runs), and draw again on return.
        if window == nil, imageView.image == nil, rendering != nil {
            rendering?.cancel()
            rendering = nil
            started = false
        }
        setNeedsLayout()
    }

    // MARK: Drawing the still

    /// The page drawn once at its own width, under the scroll view (it must be in the
    /// window to draw), then shown as a picture. A failed load, a crashed page or a
    /// cancelled render ends in the failure note, never a spinner left turning.
    private func render() {
        started = true
        // Sharp to a few times fit, within a texture a phone handles (4096 px wide).
        let scale = window?.screen.scale ?? 3, fitWidth = bounds.width, size = size
        rendering = Task { [weak self, url] in
            guard let host = self else { return }
            let still = await DesignScreenRenderer.render(url, size: size, in: host, fullPage: true) { pageHeight in
                min(size.width * 3, max(fitWidth * 6, size.width), 4096 / scale, 16384 / scale * size.width / pageHeight)
            }
            guard let self, !Task.isCancelled else { return }
            if let still { self.show(still) } else { self.failed() }
        }
    }

    private func show(_ still: DesignScreenRenderer.Still) {
        spinner.stopAnimating()
        spinner.isHidden = true
        pageHeight = still.pageHeight
        imageView.image = still.image
        imageView.frame = CGRect(x: 0, y: 0, width: size.width, height: pageHeight)
        scroll.contentSize = imageView.frame.size
        fitToWidth(keepingZoom: false)
        reportGeometry()
    }

    private func failed() {
        spinner.stopAnimating()
        spinner.isHidden = true
        failure.isHidden = false
    }

    // MARK: Zoom

    /// Fit-to-width is the least zoom; a size change keeps the zoom relative to it.
    private func fitToWidth(keepingZoom: Bool) {
        guard bounds.width > 0, imageView.image != nil else { return }
        let relative = keepingZoom && fit > 0 ? scroll.zoomScale / fit : 1
        laidOutWidth = bounds.width
        fit = bounds.width / size.width
        scroll.minimumZoomScale = fit
        scroll.maximumZoomScale = fit * 6
        scroll.zoomScale = fit * min(6, max(1, relative))
        if !keepingZoom { scroll.contentOffset = .zero }
        center()
        report()
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        center()
        report()
        reportGeometry()
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) { reportGeometry() }

    /// Tells the overlay where the page is now, when that changed.
    private func reportGeometry() {
        var now = DesignStillGeometry()
        if imageView.image != nil {
            now = DesignStillGeometry(origin: imageView.convert(CGPoint.zero, to: self), scale: scroll.zoomScale, pageHeight: pageHeight)
        }
        guard now != lastGeometry else { return }
        lastGeometry = now
        geometry(now)
    }

    /// A point under a touch, on the page (page pixels); nil off the page.
    private func pagePoint(_ gesture: UIGestureRecognizer) -> CGPoint? {
        guard imageView.image != nil else { return nil }
        let point = gesture.location(in: imageView)
        guard point.x >= 0, point.y >= 0, point.x <= size.width, point.y <= pageHeight else { return nil }
        return point
    }

    @objc private func pressed(_ gesture: UILongPressGestureRecognizer) {
        guard gesture.state == .began, let longPress, let point = pagePoint(gesture) else { return }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        longPress(point)
    }

    @objc private func drawing(_ gesture: UIPanGestureRecognizer) {
        let raw = gesture.location(in: imageView)
        let point = CGPoint(x: min(max(0, raw.x), size.width), y: min(max(0, raw.y), max(pageHeight, 1)))
        switch gesture.state {
        case .began:
            // The pan starts after a little movement: its first point is where the finger went down.
            let moved = gesture.translation(in: imageView)
            stroke(.began(CGPoint(x: point.x - moved.x, y: point.y - moved.y)))
            stroke(.moved(point))
        case .changed: stroke(.moved(point))
        case .ended: stroke(.ended)
        default: stroke(.cancelled)
        }
    }

    @objc private func sketchTapped(_ gesture: UITapGestureRecognizer) {
        if let point = pagePoint(gesture) { sketchTap(point) }
    }

    /// While the picture is smaller than the view (a wide screen's height), it sits in the middle.
    private func center() {
        let content = scroll.contentSize
        scroll.contentInset = UIEdgeInsets(top: max(0, (bounds.height - content.height) / 2), left: max(0, (bounds.width - content.width) / 2),
                                           bottom: 0, right: 0)
    }

    private func report() {
        let relative = fit > 0 ? scroll.zoomScale / fit : 0
        scroll.accessibilityValue = String(format: "%.4f", relative)
        if (relative > 1.01) != wasZoomed {
            wasZoomed = relative > 1.01
            zoomed(wasZoomed)
        }
    }

    @objc private func doubleTapped(_ gesture: UITapGestureRecognizer) {
        guard imageView.image != nil else { return }
        if scroll.zoomScale > fit * 1.05 {
            scroll.setZoomScale(fit, animated: true)
        } else {
            let point = gesture.location(in: imageView)
            let scale = fit * 2.5
            let size = CGSize(width: bounds.width / scale, height: bounds.height / scale)
            scroll.zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height), animated: true)
        }
    }

    @objc private func tapped() { play() }
}

/// Loads the live player's page once per address (the demo's pages offline),
/// and knows the address `UntrustedWeb` allows it.
final class DesignPageLoader: UntrustedWebGuard {
    var loaded: URL?

    init() { super.init(allowed: nil) }

    func load(_ url: URL, in view: WKWebView) {
        loaded = url
        allowed = url
        #if DEBUG
        if let html = DesignDemo.html(for: url) {
            view.loadHTMLString(html, baseURL: nil)
            return
        }
        #endif
        view.load(URLRequest(url: url))
    }
}
