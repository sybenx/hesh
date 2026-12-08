import SwiftUI

/// The Hesh look (design system tokens) for the few native screens over the map: a quiet page,
/// one ink color. Light only, like the map.
enum Hesh {
    static let page = Color(hex: "#f4f5f7")!
    static let text = Color(hex: "#1b1f26")!
    static let muted = Color(hex: "#687080")!
    static let bodyInk = Color(hex: "#3b424d")!
    static let line = Color(red: 20 / 255, green: 26 / 255, blue: 36 / 255).opacity(0.08)
    static let press = Color(red: 20 / 255, green: 26 / 255, blue: 36 / 255).opacity(0.06)
    static let green = Color(hex: "#16833d")!
    static let greenTint = Color(red: 22 / 255, green: 131 / 255, blue: 61 / 255).opacity(0.1)
    static let link = Color(hex: "#2368e1")!
}

// MARK: - Type

/// The system font at the design's sizes, growing with the rider's text size setting.
struct HeshFont: ViewModifier {
    @ScaledMetric private var size: CGFloat
    private let weight: Font.Weight

    init(_ size: CGFloat, _ weight: Font.Weight) {
        _size = ScaledMetric(wrappedValue: size, relativeTo: .body)
        self.weight = weight
    }

    func body(content: Content) -> some View {
        content.font(.system(size: size, weight: weight))
    }
}

extension View {
    func hesh(_ size: CGFloat, _ weight: Font.Weight = .regular) -> some View {
        modifier(HeshFont(size, weight))
    }
}

// MARK: - Buttons

/// Full-width buttons: `primary` is the ink fill, `secondary` the grey press fill.
struct HeshButtonStyle: ButtonStyle {
    enum Kind { case primary, secondary }
    var kind: Kind = .primary
    /// 44 in cards, 54 for the one big button on a page.
    var height: CGFloat = 44
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        let big = height >= 52
        configuration.label
            .hesh(big ? 17 : 14.5, .semibold)
            .foregroundStyle(kind == .primary ? Color.white : Hesh.text)
            .frame(maxWidth: .infinity, minHeight: height)
            .background(
                RoundedRectangle(cornerRadius: big ? 14 : 12, style: .continuous)
                    .fill(kind == .primary ? Hesh.text : Hesh.press)
            )
            .contentShape(RoundedRectangle(cornerRadius: big ? 14 : 12, style: .continuous))
            .opacity(enabled ? (configuration.isPressed ? 0.85 : 1) : 0.4)
            .scaleEffect(configuration.isPressed ? 0.985 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

extension Color {
    /// "#1e88e5" style colors.
    init?(hex: String) {
        var s = hex.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let v = UInt32(s, radix: 16) else { return nil }
        self.init(red: Double((v >> 16) & 0xff) / 255, green: Double((v >> 8) & 0xff) / 255, blue: Double(v & 0xff) / 255)
    }
}
