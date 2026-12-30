import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/company_config.dart';
import '../../core/session.dart';

/// Shown while restoring a session (or when the server is unreachable at launch).
///
/// The badge sits exactly where the Android launch window drew it, so the hand-off is seamless;
/// the road scene then fades in behind it and its centre line keeps rolling toward the viewer
/// until the app is ready.
class SplashScreen extends ConsumerStatefulWidget {
  const SplashScreen({super.key});

  /// Keep in sync with mobile/branding/make_neff_splash.py and the launch_background drawable.
  static const badgeSize = 232.0;
  static const minimumDuration = Duration(milliseconds: 1400);

  @override
  ConsumerState<SplashScreen> createState() => _SplashScreenState();
}

class _SplashScreenState extends ConsumerState<SplashScreen> with TickerProviderStateMixin {
  late final AnimationController _road =
      AnimationController(vsync: this, duration: const Duration(milliseconds: 600));
  late final AnimationController _intro =
      AnimationController(vsync: this, duration: const Duration(milliseconds: 1400))..forward();

  bool _reduceMotion = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _reduceMotion = MediaQuery.of(context).disableAnimations;
    if (_reduceMotion) {
      _road.stop();
      _road.value = 0.3;
    } else if (!_road.isAnimating) {
      _road.repeat();
    }
  }

  @override
  void dispose() {
    _road.dispose();
    _intro.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final session = ref.watch(sessionProvider);
    final cfg = ref.watch(companyConfigProvider);
    const size = SplashScreen.badgeSize;
    final fadeIn = CurvedAnimation(parent: _intro, curve: const Interval(0, 0.36, curve: Curves.easeOut));
    final shine = CurvedAnimation(parent: _intro, curve: const Interval(0.18, 1, curve: Curves.easeInOut));

    return Scaffold(
      backgroundColor: const Color(0xFF121212),
      body: Semantics(
        label: '${cfg.name} is loading',
        child: Stack(fit: StackFit.expand, children: [
          FadeTransition(
            opacity: fadeIn,
            child: RepaintBoundary(
              child: CustomPaint(painter: _RoadPainter(accent: cfg.primary, phase: _road)),
            ),
          ),
          Center(
            child: AnimatedBuilder(
              animation: _intro,
              builder: (_, child) => Transform.scale(
                scale: _reduceMotion ? 1 : 0.97 + 0.03 * fadeIn.value,
                child: child,
              ),
              child: _Badge(cfg: cfg, size: size, shine: _reduceMotion ? null : shine),
            ),
          ),
          // Below the badge: the loading pill, or the error and a way out.
          Align(
            alignment: Alignment.center,
            child: Padding(
              padding: const EdgeInsets.only(top: size + 88),
              child: FadeTransition(
                opacity: fadeIn,
                child: session.hasError ? _error(context, session.error) : _pill(cfg),
              ),
            ),
          ),
        ]),
      ),
    );
  }

  Widget _pill(CompanyConfig cfg) => DecoratedBox(
        decoration: ShapeDecoration(
          color: Colors.black.withValues(alpha: 0.82),
          shape: StadiumBorder(side: BorderSide(color: cfg.primary.withValues(alpha: 0.8))),
        ),
        child: const Padding(
          padding: EdgeInsets.symmetric(horizontal: 16, vertical: 8),
          child: Text(
            'GETTING YOUR DAY READY',
            style: TextStyle(color: Color(0xEBFFFFFF), fontSize: 12, fontWeight: FontWeight.w700, letterSpacing: 1.4),
          ),
        ),
      );

  Widget _error(BuildContext context, Object? error) => Padding(
        padding: const EdgeInsets.symmetric(horizontal: 32),
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Text('$error', textAlign: TextAlign.center, style: const TextStyle(color: Colors.white)),
          const SizedBox(height: 12),
          OutlinedButton.icon(
            onPressed: () => ref.read(sessionProvider.notifier).reload(),
            icon: const Icon(Icons.refresh),
            label: const Text('Retry'),
          ),
          TextButton(onPressed: () => ref.read(sessionProvider.notifier).logout(), child: const Text('Sign out')),
        ]),
      );
}

class _Badge extends StatelessWidget {
  const _Badge({required this.cfg, required this.size, this.shine});

  final CompanyConfig cfg;
  final double size;
  final Animation<double>? shine;

  @override
  Widget build(BuildContext context) {
    final shadow = [BoxShadow(color: Colors.black.withValues(alpha: 0.75), blurRadius: 44, offset: const Offset(0, 14))];
    final asset = cfg.splashBadge;
    if (asset == null) {
      final s = size * 0.82;
      return Container(
        width: s,
        height: s,
        decoration: BoxDecoration(
          color: cfg.surfaceDark,
          borderRadius: BorderRadius.circular(s * 0.24),
          border: Border.all(color: cfg.primary.withValues(alpha: 0.8), width: 3),
          boxShadow: shadow,
        ),
        padding: const EdgeInsets.all(16),
        child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
          Icon(Icons.construction, size: 72, color: cfg.primary),
          const SizedBox(height: 14),
          Text(cfg.name,
              textAlign: TextAlign.center,
              style: const TextStyle(color: Colors.white, fontSize: 20, fontWeight: FontWeight.w900)),
        ]),
      );
    }
    Widget image = Image.asset(asset, width: size, height: size, filterQuality: FilterQuality.high);
    final s = shine;
    if (s != null) {
      // A soft diagonal light that sweeps once across the metal frame, clipped to the badge.
      image = AnimatedBuilder(
        animation: s,
        child: image,
        builder: (_, child) => ShaderMask(
          blendMode: BlendMode.srcATop,
          shaderCallback: (rect) {
            final x = -0.9 + 1.8 * s.value;
            return LinearGradient(
              begin: Alignment(x - 0.35, -1),
              end: Alignment(x + 0.35, 1),
              colors: [Colors.white.withValues(alpha: 0), Colors.white.withValues(alpha: 0.4), Colors.white.withValues(alpha: 0)],
            ).createShader(rect);
          },
          child: child,
        ),
      );
    }
    return DecoratedBox(
      decoration: BoxDecoration(borderRadius: BorderRadius.circular(size * 0.25), boxShadow: shadow),
      child: image,
    );
  }
}

/// Sunset horizon at mid-screen with a road running toward the viewer; the dashed centre line
/// moves in perspective, which doubles as the loading indicator.
class _RoadPainter extends CustomPainter {
  _RoadPainter({required this.accent, required this.phase}) : super(repaint: phase);

  final Color accent;
  final Animation<double> phase;

  Color _a(double o) => accent.withValues(alpha: o);

  @override
  void paint(Canvas canvas, Size size) {
    final w = size.width, h = size.height, y0 = h / 2, cx = w / 2;
    final hb = 0.62 * w; // road half-width at the bottom edge
    double halfWidth(double y) => hb * (y - y0) / (h - y0);

    // Sky and ground
    canvas.drawRect(Offset.zero & size, Paint()..color = const Color(0xFF0A0A0C));
    canvas.drawRect(
      Rect.fromLTWH(0, 0, w, y0),
      Paint()
        ..shader = LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [_a(0), _a(0), _a(0.30)],
          stops: const [0, 0.25, 1],
        ).createShader(Rect.fromLTWH(0, 0, w, y0)),
    );
    final ground = Rect.fromLTWH(0, y0, w, h - y0);
    canvas.drawRect(
      ground,
      Paint()
        ..shader = LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [_a(0.12), Colors.black.withValues(alpha: 0.4)],
        ).createShader(ground),
    );

    // Sun glow behind the badge, and the bright line of the horizon
    final r = w * 0.62;
    canvas.drawCircle(
      Offset(cx, y0),
      r,
      Paint()
        ..shader = RadialGradient(colors: [_a(0.55), _a(0.18), _a(0)])
            .createShader(Rect.fromCircle(center: Offset(cx, y0), radius: r)),
    );
    final horizon = Rect.fromLTWH(0, y0 - 1.5, w, 3);
    canvas.drawRect(
      horizon,
      Paint()..shader = LinearGradient(colors: [_a(0), _a(0.7), _a(0)]).createShader(horizon),
    );

    // Asphalt, lit warm near the horizon
    final road = Path()
      ..moveTo(cx, y0)
      ..lineTo(cx + hb, h)
      ..lineTo(cx - hb, h)
      ..close();
    canvas.drawPath(road, Paint()..color = const Color(0xFF151515));
    final lit = Rect.fromLTWH(0, y0, w, (h - y0) * 0.35);
    canvas.drawPath(
      road,
      Paint()
        ..shader = LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [_a(0.28), _a(0)],
        ).createShader(lit),
    );

    // White edge lines
    final edgePaint = Paint()..color = Colors.white.withValues(alpha: 0.42);
    for (final s in [-1.0, 1.0]) {
      canvas.drawPath(
        Path()
          ..moveTo(cx, y0)
          ..lineTo(cx + s * 0.86 * hb, h)
          ..lineTo(cx + s * 0.90 * hb, h)
          ..close(),
        edgePaint,
      );
    }

    // Dashed centre line: dashes every `period` units of depth, screen y = y0 + (h - y0) / z
    const period = 1.0, dash = 0.5, zNear = 0.35, zFar = 60.0;
    for (var k = 0;; k++) {
      var z1 = 1 + k * period - phase.value * period;
      final z2 = z1 + dash;
      if (z1 > zFar) break;
      if (z2 < zNear) continue;
      z1 = math.max(z1, zNear);
      final ya = y0 + (h - y0) / z2, yb = y0 + (h - y0) / z1;
      final ha = 0.032 * halfWidth(ya), hbot = 0.032 * halfWidth(yb);
      final fade = math.min(1.0, math.pow((yb - y0) / (h - y0), 0.6) * 1.6).toDouble();
      canvas.drawPath(
        Path()
          ..moveTo(cx - ha, ya)
          ..lineTo(cx + ha, ya)
          ..lineTo(cx + hbot, yb)
          ..lineTo(cx - hbot, yb)
          ..close(),
        Paint()..color = _a(fade),
      );
    }
  }

  @override
  bool shouldRepaint(_RoadPainter old) => old.accent != accent || old.phase != phase;
}
