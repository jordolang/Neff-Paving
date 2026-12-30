import SwiftUI

/// Shown while the session restores at launch. The badge sits exactly where the launch screen
/// (UILaunchScreen) drew it, so the hand-off is seamless; the road scene then fades in behind it
/// and its centre line keeps rolling toward the viewer until the app is ready.
struct SplashView: View {
    static let badgeSize: CGFloat = 232          // keep in sync with mobile/branding/make_neff_splash.py
    static let minimumDuration: Double = 1.4

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var appeared = false
    @State private var shine = false

    private let theme = Theme.current

    var body: some View {
        ZStack {
            theme.background
            RoadScene(accent: theme.primary, animate: !reduceMotion)
                .opacity(appeared ? 1 : 0)
            badge
                .scaleEffect(appeared && !reduceMotion ? 1 : 0.97)
            status
                .offset(y: Self.badgeSize / 2 + 44)
                .opacity(appeared ? 1 : 0)
        }
        .ignoresSafeArea()   // centre on the full screen, as the launch screen does
        .onAppear {
            withAnimation(.easeOut(duration: 0.5)) { appeared = true }
            guard !reduceMotion else { return }
            withAnimation(.easeInOut(duration: 1.1).delay(0.25)) { shine = true }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(AppConfig.current.displayName) is loading")
    }

    @ViewBuilder private var badge: some View {
        let size = Self.badgeSize
        if let name = theme.splashBadge {
            Image(name)
                .resizable()
                .interpolation(.high)
                .frame(width: size, height: size)
                .overlay { shineBand(size: size).mask(Image(name).resizable()) }
                .shadow(color: .black.opacity(0.75), radius: 22, y: 14)
        } else {
            ZStack {
                RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                    .fill(theme.surface)
                    .overlay(RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                        .strokeBorder(theme.primary.opacity(0.8), lineWidth: 3))
                VStack(spacing: 14) {
                    Image(systemName: theme.logoSymbol)
                        .font(.system(size: 72, weight: .semibold))
                        .foregroundStyle(theme.primary)
                    Text(AppConfig.current.displayName)
                        .font(.title3.weight(.heavy))
                        .foregroundStyle(.white)
                        .multilineTextAlignment(.center)
                }
                .padding()
            }
            .frame(width: size * 0.82, height: size * 0.82)
            .shadow(color: .black.opacity(0.75), radius: 22, y: 14)
        }
    }

    /// A soft diagonal light that sweeps once across the metal frame.
    private func shineBand(size: CGFloat) -> some View {
        LinearGradient(colors: [.clear, .white.opacity(0.45), .clear], startPoint: .leading, endPoint: .trailing)
            .frame(width: size * 0.28, height: size * 1.6)
            .rotationEffect(.degrees(24))
            .offset(x: shine ? size * 0.9 : -size * 0.9)
            .blendMode(.screen)
            .allowsHitTesting(false)
    }

    private var status: some View {
        Text("GETTING YOUR DAY READY")
            .font(.caption.weight(.bold))
            .tracking(1.4)
            .foregroundStyle(.white.opacity(0.92))
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(Capsule().fill(.black.opacity(0.82)))
            .overlay(Capsule().strokeBorder(theme.primary.opacity(0.8), lineWidth: 1))
    }
}

/// Sunset horizon at mid-screen with a road running toward the viewer; the dashed centre line
/// moves in perspective, which doubles as the loading indicator.
struct RoadScene: View {
    let accent: Color
    let animate: Bool

    var body: some View {
        TimelineView(.animation(paused: !animate)) { timeline in
            Canvas { ctx, size in
                let t = timeline.date.timeIntervalSinceReferenceDate
                let phase = animate ? (t / 0.6).truncatingRemainder(dividingBy: 1) : 0.3
                Self.draw(in: &ctx, size: size, phase: phase, accent: accent)
            }
        }
    }

    static func draw(in ctx: inout GraphicsContext, size: CGSize, phase: Double, accent: Color) {
        let w = size.width, h = size.height, y0 = h / 2, cx = w / 2
        let hb = 0.62 * w                          // road half-width at the bottom edge
        func halfWidth(_ y: CGFloat) -> CGFloat { hb * (y - y0) / (h - y0) }
        let night = Color(hex: "#0A0A0C")

        // Sky and ground
        ctx.fill(Path(CGRect(x: 0, y: 0, width: w, height: h)), with: .color(night))
        ctx.fill(Path(CGRect(x: 0, y: 0, width: w, height: y0)),
                 with: .linearGradient(Gradient(stops: [.init(color: .clear, location: 0.25),
                                                        .init(color: accent.opacity(0.30), location: 1)]),
                                       startPoint: CGPoint(x: 0, y: 0), endPoint: CGPoint(x: 0, y: y0)))
        ctx.fill(Path(CGRect(x: 0, y: y0, width: w, height: h - y0)),
                 with: .linearGradient(Gradient(colors: [accent.opacity(0.12), .black.opacity(0.4)]),
                                       startPoint: CGPoint(x: 0, y: y0), endPoint: CGPoint(x: 0, y: h)))

        // Sun glow behind the badge, and the bright line of the horizon
        let r = w * 0.62
        ctx.fill(Path(ellipseIn: CGRect(x: cx - r, y: y0 - r, width: 2 * r, height: 2 * r)),
                 with: .radialGradient(Gradient(colors: [accent.opacity(0.55), accent.opacity(0.18), .clear]),
                                       center: CGPoint(x: cx, y: y0), startRadius: 0, endRadius: r))
        ctx.fill(Path(CGRect(x: 0, y: y0 - 1.5, width: w, height: 3)),
                 with: .linearGradient(Gradient(colors: [.clear, accent.opacity(0.7), .clear]),
                                       startPoint: CGPoint(x: 0, y: y0), endPoint: CGPoint(x: w, y: y0)))

        // Asphalt, lit warm near the horizon
        var road = Path()
        road.move(to: CGPoint(x: cx, y: y0))
        road.addLine(to: CGPoint(x: cx + hb, y: h))
        road.addLine(to: CGPoint(x: cx - hb, y: h))
        road.closeSubpath()
        ctx.fill(road, with: .color(Color(hex: "#151515")))
        ctx.fill(road, with: .linearGradient(Gradient(colors: [accent.opacity(0.28), .clear]),
                                             startPoint: CGPoint(x: 0, y: y0),
                                             endPoint: CGPoint(x: 0, y: y0 + (h - y0) * 0.35)))

        // White edge lines
        for s in [-1.0, 1.0] {
            var edge = Path()
            edge.move(to: CGPoint(x: cx, y: y0))
            edge.addLine(to: CGPoint(x: cx + s * 0.86 * hb, y: h))
            edge.addLine(to: CGPoint(x: cx + s * 0.90 * hb, y: h))
            edge.closeSubpath()
            ctx.fill(edge, with: .color(.white.opacity(0.42)))
        }

        // Dashed centre line: dashes every `period` units of depth, screen y = y0 + (h - y0) / z
        let period = 1.0, dash = 0.5, zNear = 0.35, zFar = 60.0
        var k = 0.0
        while true {
            var z1 = 1 + k * period - phase * period
            let z2 = z1 + dash
            k += 1
            if z1 > zFar { break }
            if z2 < zNear { continue }
            z1 = max(z1, zNear)
            let ya = y0 + (h - y0) / z2, yb = y0 + (h - y0) / z1
            let ha = 0.032 * halfWidth(ya), hbot = 0.032 * halfWidth(yb)
            var p = Path()
            p.move(to: CGPoint(x: cx - ha, y: ya))
            p.addLine(to: CGPoint(x: cx + ha, y: ya))
            p.addLine(to: CGPoint(x: cx + hbot, y: yb))
            p.addLine(to: CGPoint(x: cx - hbot, y: yb))
            p.closeSubpath()
            let fade = min(1, pow((yb - y0) / (h - y0), 0.6) * 1.6)
            ctx.fill(p, with: .color(accent.opacity(fade)))
        }
    }
}

#Preview { SplashView() }
