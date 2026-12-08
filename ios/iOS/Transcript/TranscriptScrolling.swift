import UIKit

extension TranscriptController {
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
        if !animated || collectionView.window == nil || UIAccessibility.isReduceMotionEnabled {
            write(maxOffset, "jump")
            updatePill()
            return
        }
        if maxOffset - collectionView.contentOffset.y > height * 2 {
            write(maxOffset - height, "jump near the end")
            collectionView.layoutIfNeeded()
        }
        animate { [weak self] in self?.maxOffset }
        updatePill()
    }

    /// Takes the reader to a row (a find match, the unread row), at the top or centred.
    func scrollTo(_ id: AnyHashable, position: TranscriptRowPosition, animated: Bool = false) {
        loadViewIfNeeded()
        collectionView.layoutIfNeeded()
        guard let target = offset(showing: id, position: position) else {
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
        log?("v2 scrollTo \(describe(id)) \(position)")
        layout.readerRow = id
        // `target` is from estimated heights; the rows there measure
        // themselves once they show, and it lands off (Find on the Duo's two
        // pages: 220 pt, the match under the composer over the keyboard).
        // Animated, toward the row's offset as it is each frame, as "↓" does.
        if animated, collectionView.window != nil, !UIAccessibility.isReduceMotionEnabled {
            animate { [weak self] in self?.offset(showing: id, position: position) }
            updatePill()
            return
        }
        // At once: there, then again as the rows shown measure themselves.
        write(target, "scrollTo")
        for _ in 0..<3 {
            collectionView.layoutIfNeeded()
            guard let measured = offset(showing: id, position: position),
                  abs(measured - collectionView.contentOffset.y) > 0.5 else { break }
            write(measured, "scrollTo measured")
        }
        updatePill()
        saveSpot()
    }

    /// The offset that shows a row at the top of what the reader sees, or
    /// centred in it, from its frame and the insets now.
    private func offset(showing id: AnyHashable, position: TranscriptRowPosition) -> CGFloat? {
        guard let frame = layout.frame(of: id) else { return nil }
        let visible = collectionView.bounds.height - collectionView.contentInset.top - collectionView.contentInset.bottom
        let distance = position == .top ? 0 : max(0, (visible - frame.height) / 2)
        return clamp(frame.minY - collectionView.contentInset.top - distance)
    }

    // MARK: The reading spot

    /// The row at the top of what the reader sees and how far below the top
    /// it starts, or the end.
    func saveSpot() {
        guard let spotKey, isViewLoaded, pendingSpot == nil else { return }
        // Still settling into a restored spot: that spot stands.
        if let hold = spotHold, ProcessInfo.processInfo.systemUptime < hold.until { return TranscriptReadingSpots.save(hold.spot, for: spotKey) }
        guard !atEnd, let row = topRow() else { return TranscriptReadingSpots.save(nil, for: spotKey) }
        TranscriptReadingSpots.save(.init(row: row.id, distance: row.distance, unseen: unseen), for: spotKey)
    }

    /// Opens at the spot the transcript this one replaces was at, once its
    /// row is in, and keeps that row there while the rows settle.
    func restoreSpot() {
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
    var touching: Bool {
        collectionView.isTracking || collectionView.isDragging || collectionView.isDecelerating || simulatedTouch
    }

    private func bounds() -> (content: CGFloat, height: CGFloat, top: CGFloat, bottom: CGFloat) {
        (layout.collectionViewContentSize.height, collectionView.bounds.height,
         collectionView.contentInset.top, collectionView.contentInset.bottom)
    }

    var maxOffset: CGFloat {
        let b = bounds()
        return TranscriptGeometry.maxOffset(contentHeight: b.content, boundsHeight: b.height, topInset: b.top, bottomInset: b.bottom)
    }

    func clamp(_ y: CGFloat) -> CGFloat {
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
    func keepInRange(_ why: String) {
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
    func logGeometry() {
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

    func write(_ y: CGFloat, _ why: String) {
        let target = clamp(y)
        counters.offsetWrites += 1
        log?(String(format: "v2 offset %@ from %.1f to %.1f atEnd=%@", why, collectionView.contentOffset.y, target, "\(atEnd)"))
        // Not `contentOffset =`: that leaves UIKit's own bounce running (from
        // past the end after a row at the end shrank), which pulled the view
        // 3 pt off the end each frame for 0.3 s while this put it back.
        collectionView.setContentOffset(CGPoint(x: collectionView.contentOffset.x, y: target), animated: false)
        if abs(collectionView.contentSize.height - layout.collectionViewContentSize.height) > 0.5 { collectionView.setNeedsLayout() }
    }

    /// "↓" and a find match: a frame at a time toward a live target (the
    /// end, a row's offset). UIKit's animated `setContentOffset` aims at a
    /// fixed point: worked out from estimated heights, it ran 2,400 pt past
    /// the end when the rows measured shorter. Each frame here is the target
    /// now less what's left of the starting distance, clamped, so it lands
    /// on the measured target and never passes it.
    private func animate(toward target: @escaping () -> CGFloat?) {
        guard let end = target() else { return }
        let distance = end - collectionView.contentOffset.y
        guard abs(distance) > 0.5 else { return saveSpot() }
        animation?.invalidate()
        animating = true
        animationStart = CACurrentMediaTime()
        animationDistance = distance
        animationTarget = target
        let link = CADisplayLink(target: TranscriptDisplayLinkTarget { [weak self] in
            guard let self else { return false }
            self.animationFrame()
            return true
        }, selector: #selector(TranscriptDisplayLinkTarget.tick(_:)))
        link.add(to: .main, forMode: .common)
        animation = link
    }

    private func animationFrame() {
        guard animating else { return stopAnimation() }
        // A finger down, even one that doesn't drag (a drag ends it in
        // `scrollViewWillBeginDragging`): the reader has the view, where it is.
        if collectionView.isTracking {
            atEnd = distanceToEnd <= Self.atEndSlack
            return endAnimation("touched")
        }
        // Its row gone (removed, or replaced under a new id): where it is.
        guard let end = animationTarget() else { return endAnimation("lost its target") }
        let progress = min(1, (CACurrentMediaTime() - animationStart) / Self.animationDuration)
        let eased = 1 - pow(1 - progress, 3)
        counters.offsetWrites += 1
        collectionView.contentOffset = CGPoint(x: collectionView.contentOffset.x, y: clamp(end - animationDistance * (1 - eased)))
        if progress >= 1 { endAnimation("ended") }
    }

    private func endAnimation(_ why: String) {
        stopAnimation()
        log?("v2 animation \(why)")
        keepInRange("after animation")
        updatePill()
        saveSpot()
    }

    func stopAnimation() {
        animating = false
        animation?.invalidate()
        animation = nil
    }

    /// The offset that puts a kept row back where it was, from the layout's frames.
    func keptOffset(_ kept: (id: AnyHashable, distance: CGFloat)) -> CGFloat? {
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

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { readerRested("drag") }
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { readerRested("fling") }

    func scrollViewDidScrollToTop(_ scrollView: UIScrollView) {
        readerRested("top")
        checkNearTop()
    }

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

    func updatePill() {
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

    var pillHasLane: Bool { chrome.pill == .center }

    func checkNearTop() {
        guard nearTopArmed, !atEnd, !ids.isEmpty, collectionView.bounds.height > 0 else { return }
        let top = collectionView.contentOffset.y + collectionView.contentInset.top
        guard top < chrome.nearTop else { return }
        nearTopArmed = false
        log?(String(format: "v2 near top %.1f", top))
        onNearTop?()
    }
}
