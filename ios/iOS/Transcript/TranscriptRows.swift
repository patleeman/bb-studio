import SwiftUI
import UIKit

extension TranscriptController {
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
            let isPrepend = Self.prepended(old: ids, new: unique)
            // At the end, new rows (any but older ones paged in above) move the ones on screen.
            if atEnd, !isPrepend { NotificationCenter.default.post(name: Self.rowsWillMove, object: self) }
            // Older rows going in above: when reading (not pinned at the end),
            // what the reader sees stays put, in the update itself. UIKit asks
            // `targetOffset` once the new rows have frames and before any cell
            // lays out, so none lays out at the old offset (where the new rows
            // now are) to be measured there and moved on. The kept row is the
            // reader's: rows above it grow upward, it and the rows below grow
            // down. When pinned at the end (e.g. initial auto-load), stay at
            // the bottom (`maxOffset`) instead of anchoring to the top row.
            let skipFirst: AnyHashable? = if let first = ids.first, ids.count > 1,
                first == unique.first || !seen.contains(first) { first } else { nil }
            if !atEnd, isPrepend, let kept = topRow(skipping: skipFirst) {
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
        var updatedIds: [AnyHashable] = []
        for id in changed {
            guard let indexPath = dataSource.indexPath(for: TranscriptRowID(id)),
                  let cell = collectionView.cellForItem(at: indexPath) as? TranscriptCell else { continue }
            configure(cell, id)
            updated.append(cell)
            updatedIds.append(id)
        }
        guard !updated.isEmpty else { return }
        newlyConfigured.subtract(updatedIds)
        measure(updated)
        // A reconfigured row measured before SwiftUI applied it keeps its old
        // height, and nothing else lays out while the reader is still: a
        // photo arriving on a shown message stood over the rows below it.
        remeasureNextTurn(for: updatedIds)
    }

    /// "Row A is now row B": it keeps its measured height, so the swap that
    /// follows doesn't move anything.
    func carry(from old: AnyHashable, to new: AnyHashable) {
        layout.carryHeight(from: old, to: new)
    }

    func configure(_ cell: TranscriptCell, _ id: AnyHashable) {
        counters.configures += 1
        newlyConfigured.insert(id)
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

    /// Rows went in above the old first row (or right below a sticky leading
    /// loader row such as `.older`): older history paged in.
    static func prepended(old: [AnyHashable], new: [AnyHashable]) -> Bool {
        guard let first = old.first else { return false }
        if let index = new.firstIndex(of: first) {
            if index > 0 { return true }
            if old.count > 1, let secondIndex = new.firstIndex(of: old[1]) { return secondIndex > 1 }
            return false
        }
        if old.count > 1, let secondIndex = new.firstIndex(of: old[1]) { return secondIndex > 0 }
        return false
    }

    /// The first row whose bottom is below the top of what the reader sees,
    /// and how far its top is below that. Pass `skipping` to avoid anchoring
    /// on a leading loader row (`.older`) that stays at index 0 or disappears
    /// when older rows go in.
    func topRow(skipping: AnyHashable? = nil) -> (id: AnyHashable, distance: CGFloat)? {
        let top = collectionView.contentOffset.y + collectionView.contentInset.top
        let frames = layout.frames
        guard var index = TranscriptGeometry.firstIndex(endingBelow: top, frames: frames) else { return nil }
        // A row across the top edge is before it: it grows upward.
        if frames[index].minY < top - 0.5, index + 1 < frames.count { index += 1 }
        if let skipping, layout.ids[index] == skipping, index + 1 < frames.count { index += 1 }
        return (layout.ids[index], frames[index].minY - top)
    }

    // MARK: Layout passes

    func transcriptDidLayout() {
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
    /// (a short bubble stood 140 pt tall). Measure only on width changes,
    /// when `layout.stale` has visible rows, or for newly configured cells —
    /// pure scroll-offset `layoutSubviews()` passes skip measuring entirely.
    private func measureStaleCells() {
        guard collectionView.bounds.width > 0 else { return }
        let widthChanged = collectionView.widthChangedInLastLayout
        let pending = newlyConfigured
        newlyConfigured.removeAll()
        guard widthChanged || !pending.isEmpty || !layout.stale.isEmpty else { return }

        let targets: [UICollectionViewCell]
        let targetIds: [AnyHashable]
        if widthChanged {
            targets = collectionView.visibleCells
            targetIds = targets.compactMap { cell in
                guard let indexPath = collectionView.indexPath(for: cell),
                      layout.ids.indices.contains(indexPath.item) else { return nil }
                return layout.ids[indexPath.item]
            }
        } else {
            var matchedCells: [UICollectionViewCell] = []
            var matchedIds: [AnyHashable] = []
            for cell in collectionView.visibleCells {
                guard let indexPath = collectionView.indexPath(for: cell),
                      layout.ids.indices.contains(indexPath.item) else { continue }
                let id = layout.ids[indexPath.item]
                if pending.contains(id) || layout.stale.contains(id) {
                    matchedCells.append(cell)
                    matchedIds.append(id)
                }
            }
            targets = matchedCells
            targetIds = matchedIds
        }
        guard !targets.isEmpty else { return }
        measure(targets)
        remeasureNextTurn(for: targetIds)
    }

    /// SwiftUI can apply a new configuration after a measure; look once
    /// more on the next turn for only the rows that changed. Nothing changed, nothing is written.
    private func remeasureNextTurn(for ids: [AnyHashable]) {
        guard !ids.isEmpty else { return }
        pendingRemeasure.formUnion(ids)
        guard !remeasureScheduled else { return }
        remeasureScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.remeasureScheduled = false
            let ids = self.pendingRemeasure
            self.pendingRemeasure.removeAll()
            let cells = self.collectionView.visibleCells.filter { cell in
                guard let indexPath = self.collectionView.indexPath(for: cell),
                      self.layout.ids.indices.contains(indexPath.item) else { return false }
                return ids.contains(self.layout.ids[indexPath.item])
            }
            if !cells.isEmpty { self.measure(cells) }
        }
    }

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
            let id = layout.ids[indexPath.item]
            let fitted = cell.preferredLayoutAttributesFitting(original).size.height
            if abs(fitted - original.size.height) > 1 {
                sizes.append((indexPath.item, fitted))
            } else {
                layout.markMeasured(id, height: original.size.height)
            }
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
}
