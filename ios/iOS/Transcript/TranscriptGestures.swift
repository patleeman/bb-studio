import UIKit

extension TranscriptController {
    // MARK: Tap to close the keyboard

    @objc func tappedTranscript(_ recognizer: UITapGestureRecognizer) {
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

    @objc func pannedPage(_ pan: UIPanGestureRecognizer) {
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

/// When a sideways drag on the transcript pages between conversations.
enum TranscriptPaging {
    /// The left edge stays the system's back gesture.
    static let edge: CGFloat = 24

    static func begins(velocity: CGPoint, start: CGPoint, width: CGFloat) -> Bool {
        guard start.x > edge, start.x < width - 8 else { return false }
        return abs(velocity.x) > 2 * abs(velocity.y) && abs(velocity.x) > 80
    }
}
