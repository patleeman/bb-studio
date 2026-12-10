import SwiftUI
import UIKit
import XCTest
@testable import BBShared
@testable import BBStudio

@MainActor
final class ZoomableTests: XCTestCase {
    private var window: UIWindow?

    override func tearDown() {
        window?.isHidden = true
        window = nil
    }

    private func settle(_ turns: Int = 6) {
        for _ in 0..<turns {
            window?.layoutIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
    }

    private static func findScroll(in view: UIView) -> ZoomableScrollView? {
        if let scroll = view as? ZoomableScrollView { return scroll }
        return view.subviews.lazy.compactMap(findScroll).first
    }

    func testInitialLayoutSizesHostImmediatelyWithoutScrollOrZoom() throws {
        let root = Zoomable(maximum: 6) { Color.blue }
            .frame(width: 400, height: 600)
            .ignoresSafeArea()
        let controller = UIHostingController(rootView: root)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 400, height: 600))
        window.rootViewController = controller
        window.makeKeyAndVisible()
        self.window = window
        settle()

        let scroll = try XCTUnwrap(Self.findScroll(in: window))
        let coordinator = try XCTUnwrap(scroll.delegate as? ZoomableCoordinator)

        XCTAssertEqual(scroll.bounds.size.width, 400, accuracy: 0.5)
        XCTAssertEqual(scroll.bounds.size.height, 600, accuracy: 0.5)
        XCTAssertEqual(coordinator.host.view.bounds.size.width, 400, accuracy: 0.5, "host view must be sized on initial layout without any scroll/zoom event")
        XCTAssertEqual(coordinator.host.view.bounds.size.height, 600, accuracy: 0.5)
        XCTAssertEqual(scroll.contentSize.width, 400, accuracy: 0.5)
        XCTAssertEqual(scroll.contentSize.height, 600, accuracy: 0.5)
        XCTAssertEqual(coordinator.host.view.center.x, 200, accuracy: 0.5)
        XCTAssertEqual(coordinator.host.view.center.y, 300, accuracy: 0.5)
    }

    func testZoomScalePreservedAcrossUpdateUIViewAndMinorLayoutPasses() throws {
        let model = ZoomableTestModel()
        let root = ZoomableHost(model: model)
            .frame(width: 400, height: 600)
            .ignoresSafeArea()
        let controller = UIHostingController(rootView: root)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 400, height: 600))
        window.rootViewController = controller
        window.makeKeyAndVisible()
        self.window = window
        settle()

        let scroll = try XCTUnwrap(Self.findScroll(in: window))
        let coordinator = try XCTUnwrap(scroll.delegate as? ZoomableCoordinator)

        scroll.setZoomScale(2.5, animated: false)
        XCTAssertEqual(scroll.zoomScale, 2.5, accuracy: 0.01)

        // Trigger SwiftUI updateUIView.
        model.tick += 1
        settle()
        XCTAssertEqual(scroll.zoomScale, 2.5, accuracy: 0.01, "updateUIView must not snap zoomScale back to 1")
        XCTAssertEqual(scroll.contentInset, .zero, "zooming must center via host.view.center, not contentInset")

        // Simulate sub-point layout jitter + layoutSubviews().
        let originalBounds = scroll.bounds
        scroll.bounds = CGRect(origin: originalBounds.origin,
                               size: CGSize(width: originalBounds.width + 0.4, height: originalBounds.height + 0.4))
        scroll.setNeedsLayout()
        scroll.layoutIfNeeded()
        XCTAssertEqual(scroll.zoomScale, 2.5, accuracy: 0.01, "sub-point jitter must not reset zoomScale")
        XCTAssertEqual(coordinator.host.view.transform.a, 2.5, accuracy: 0.01)
    }

    func testZoomScalePreservedOnGenuineResize() throws {
        let root = Zoomable(maximum: 6) { Color.green }
            .ignoresSafeArea()
        let controller = UIHostingController(rootView: root)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 400, height: 600))
        window.rootViewController = controller
        window.makeKeyAndVisible()
        self.window = window
        settle()

        let scroll = try XCTUnwrap(Self.findScroll(in: window))
        let coordinator = try XCTUnwrap(scroll.delegate as? ZoomableCoordinator)

        scroll.setZoomScale(2.0, animated: false)
        XCTAssertEqual(scroll.zoomScale, 2.0, accuracy: 0.01)

        // Simulate rotation / container resize.
        window.frame = CGRect(x: 0, y: 0, width: 600, height: 400)
        settle()

        XCTAssertEqual(scroll.zoomScale, 2.0, accuracy: 0.01, "genuine resize preserves zoomScale")
        XCTAssertEqual(coordinator.host.view.bounds.size.width, 600, accuracy: 0.5)
        XCTAssertEqual(coordinator.host.view.bounds.size.height, 400, accuracy: 0.5)
        XCTAssertEqual(scroll.contentSize.width, 1200, accuracy: 1.0)
        XCTAssertEqual(scroll.contentSize.height, 800, accuracy: 1.0)
    }

    func testBotInfoTrimmedRole() {
        XCTAssertNil(BotInfo.trimmedRole(nil))
        XCTAssertNil(BotInfo.trimmedRole(""))
        XCTAssertNil(BotInfo.trimmedRole("   \n\t  "))
        XCTAssertEqual(BotInfo.trimmedRole("  Coordinates daily briefs. \n"), "Coordinates daily briefs.")

        let bot = BotInfo(name: "Chief of Staff", avatar: "🧭", state: .active, lead: ThreadLead(threadId: "thr_1"), role: "  Daily briefs and triage. ")
        XCTAssertEqual(bot.trimmedRole, "Daily briefs and triage.")
    }
}

private final class ZoomableTestModel: ObservableObject {
    @Published var tick = 0
}

private struct ZoomableHost: View {
    @ObservedObject var model: ZoomableTestModel

    var body: some View {
        Zoomable(maximum: 6) {
            ZStack {
                Color.orange
                Text("Tick \(model.tick)")
            }
        }
    }
}
