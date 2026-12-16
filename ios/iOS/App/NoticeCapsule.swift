import SwiftUI

/// Material capsule used for transient status notices and toasts across screens.
struct NoticeCapsule: View {
    enum Style {
        case compact
        case toast
    }

    let text: String
    var symbol: String? = nil
    var style: Style = .toast
    var lineLimit: Int? = nil

    var body: some View {
        Group {
            if let symbol {
                Label(text, systemImage: symbol)
            } else {
                Text(text)
            }
        }
        .font(style == .compact ? .footnote : .subheadline.weight(.medium))
        .lineLimit(lineLimit)
        .multilineTextAlignment(.center)
        .padding(.horizontal, style == .compact ? 12 : 14)
        .padding(.vertical, style == .compact ? 6 : 8)
        .background(.regularMaterial, in: .capsule)
    }
}

extension View {
    /// Auto-dismissing top notice capsule that clears on tap or after `autoDismiss`.
    func noticeOverlay(
        _ notice: Binding<String?>,
        autoDismiss: Duration = .seconds(4),
        lineLimit: Int? = nil,
        horizontalPadding: Bool = false,
        identifier: String? = nil
    ) -> some View {
        overlay(alignment: .top) {
            if let text = notice.wrappedValue {
                NoticeCapsule(text: text, style: .compact, lineLimit: lineLimit)
                    .padding(.top, 4)
                    .padding(.horizontal, horizontalPadding ? 16 : 0)
                    .onTapGesture { notice.wrappedValue = nil }
                    .task(id: text) {
                        try? await Task.sleep(for: autoDismiss)
                        notice.wrappedValue = nil
                    }
                    .accessibilityIdentifier(identifier ?? "")
            }
        }
    }

    /// Animated bottom toast capsule driven by an external optional message.
    func noticeOverlay(_ notice: String?, bottomPadding: CGFloat = 12, allowsHitTesting: Bool = true) -> some View {
        overlay(alignment: .bottom) {
            if let notice {
                NoticeCapsule(text: notice, style: .toast)
                    .padding(.horizontal)
                    .padding(.bottom, bottomPadding)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                    .allowsHitTesting(allowsHitTesting)
            }
        }
        .animation(.snappy, value: notice)
    }
}
