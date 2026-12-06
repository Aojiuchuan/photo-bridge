import SwiftUI

/// Visual language shared with the desktop board: near-black, one cool accent.
enum Theme {
    static let bg = Color(red: 0.027, green: 0.031, blue: 0.043)
    static let card = Color.white.opacity(0.045)
    static let cardStrong = Color.white.opacity(0.075)
    static let line = Color.white.opacity(0.09)
    static let text = Color(red: 0.93, green: 0.95, blue: 0.97)
    static let dim = Color(red: 0.55, green: 0.58, blue: 0.65)
    static let accent = Color(red: 0.486, green: 0.753, blue: 1.0)
    static let ok = Color(red: 0.43, green: 0.906, blue: 0.718)
    static let warn = Color(red: 0.984, green: 0.749, blue: 0.141)
    static let bad = Color(red: 0.984, green: 0.443, blue: 0.522)

    static let radius: CGFloat = 18

    static func cardStyle() -> some ViewModifier {
        CardBackground()
    }
}

struct CardBackground: ViewModifier {
    var strong = false

    func body(content: Content) -> some View {
        content
            .background(
                RoundedRectangle(cornerRadius: Theme.radius, style: .continuous)
                    .fill(strong ? Theme.cardStrong : Theme.card)
                    .overlay(
                        RoundedRectangle(cornerRadius: Theme.radius, style: .continuous)
                            .strokeBorder(Theme.line, lineWidth: 1)
                    )
            )
    }
}

extension View {
    func card(strong: Bool = false) -> some View {
        modifier(CardBackground(strong: strong))
    }

    func mono(_ size: CGFloat = 12) -> some View {
        font(.system(size: size, weight: .regular, design: .monospaced))
    }
}
