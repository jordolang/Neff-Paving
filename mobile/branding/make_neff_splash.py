# Builds the Neff Paving splash badge (the framed icon artwork with transparent corners) for
# the iOS launch screen + SplashView, the Android launch window and the Flutter splash screen.
# Usage: python3 mobile/branding/make_neff_splash.py mobile/branding/neff/app-icon-artwork.png <repo root>
import sys, os, json
from PIL import Image, ImageDraw
SRC, REPO = sys.argv[1], sys.argv[2]
MOB = os.path.join(REPO, 'mobile')
PT = 232  # badge size in points / dp; keep in sync with SplashView.badgeSize and SplashScreen._badgeSize

art = Image.open(SRC).convert('RGB'); n = art.width
S = 4  # supersampled mask for a smooth edge just outside the metal frame
m = Image.new('L', (n*S, n*S), 0)
ImageDraw.Draw(m).rounded_rectangle((2*S, 2*S, (n-3)*S, (n-3)*S), radius=318*S, fill=255)
badge = art.convert('RGBA'); badge.putalpha(m.resize((n, n), Image.LANCZOS))
def at(px): return badge.resize((px, px), Image.LANCZOS)

# iOS: SplashBadgeNeff image set (@1x/@2x/@3x).
ios = os.path.join(MOB, 'ios/Resources/Assets.xcassets/SplashBadgeNeff.imageset'); os.makedirs(ios, exist_ok=True)
images = []
for s in (1, 2, 3):
    name = f'SplashBadgeNeff@{s}x.png'; at(PT*s).save(os.path.join(ios, name), optimize=True)
    images.append({'idiom': 'universal', 'filename': name, 'scale': f'{s}x'})
json.dump({'images': images, 'info': {'author': 'xcode', 'version': 1}}, open(os.path.join(ios, 'Contents.json'), 'w'), indent=2)

# Android: neff-flavor drawable used by the launch window (pre-Android 12).
res = os.path.join(MOB, 'android/android/app/src/neff/res')
for d, f in {'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}.items():
    p = os.path.join(res, 'drawable-' + d); os.makedirs(p, exist_ok=True)
    at(round(PT*f)).save(os.path.join(p, 'splash_badge.png'), optimize=True)

# Flutter: resolution-aware asset for the in-app splash screen (neff flavor only).
fl = os.path.join(MOB, 'android/assets/branding/neff')
for sub, f in {'': 1, '2.0x': 2, '3.0x': 3}.items():
    p = os.path.join(fl, sub); os.makedirs(p, exist_ok=True)
    at(PT*f).save(os.path.join(p, 'splash_badge.png'), optimize=True)
