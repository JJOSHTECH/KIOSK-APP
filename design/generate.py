#!/usr/bin/env python3
"""Erzeugt alle Varianten des Kiosk-Symbols aus einer Quelle.

Vorlage: JJOSHTECH Kiosk-Symbol (05.11.2026), als Vektor nachgezeichnet.
  design/kiosk-icon.svg                         volles Quadrat (Vorlage, Vorschau)
  admin-web/public/favicon.svg                  abgerundet, knapper Rand (Browser-Tab, Logo)
  admin-web/public/icon-full.svg                volles Quadrat für PNG-Icons (iOS/Android rundet selbst)
  android/.../drawable/ic_launcher_foreground.xml  Vordergrund des adaptiven App-Symbols

PNG/ICO entstehen daraus mit rsvg-convert/icotool (siehe README im Ordner).
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RED, CREAM, YEL, RING, DARK, BG = '#E5584A', '#FFF6E5', '#F2B741', '#D4961F', '#0B4744', '#136460'


def heart(cx, cy, s=1.0):
    p = lambda x, y: f"{cx + x * s:.1f},{cy + y * s:.1f}"
    return (f"M{p(0, 50)} C{p(-20, 35)} {p(-62, 5)} {p(-62, -25)} C{p(-62, -48)} {p(-45, -58)} {p(-30, -58)} "
            f"C{p(-15, -58)} {p(-5, -50)} {p(0, -40)} C{p(5, -50)} {p(15, -58)} {p(30, -58)} "
            f"C{p(45, -58)} {p(62, -48)} {p(62, -25)} C{p(62, 5)} {p(20, 35)} {p(0, 50)} Z")


def rrect(x, y, w, h, r=0):
    if not r:
        return f"M{x},{y} H{x + w} V{y + h} H{x} Z"
    return (f"M{x + r},{y} H{x + w - r} A{r},{r} 0 0 1 {x + w},{y + r} V{y + h - r} A{r},{r} 0 0 1 {x + w - r},{y + h} "
            f"H{x + r} A{r},{r} 0 0 1 {x},{y + h - r} V{y + r} A{r},{r} 0 0 1 {x + r},{y} Z")


def circle(cx, cy, r):
    return f"M{cx - r},{cy} A{r},{r} 0 1 1 {cx + r},{cy} A{r},{r} 0 1 1 {cx - r},{cy} Z"


# (Füllfarbe, Pfad) bzw. (None, Pfad, Strichfarbe, Strichbreite); Koordinaten der Vorlage (1932 × 1932).
SHAPES = [(CREAM, rrect(264, 331, 1403, 90, 45))]
x, w = 302.0, 221.33
for i in range(6):
    SHAPES.append((RED if i % 2 == 0 else CREAM,
                   f"M{x:.1f},400 H{x + w:.1f} V697 A{w / 2:.1f},{w / 2:.1f} 0 0 1 {x:.1f},697 Z"))
    x += w
SHAPES += [
    (DARK, rrect(377, 1440, 1178, 197)),
    (YEL, rrect(317, 1320, 1297, 136, 40)),
    (YEL, rrect(604, 852, 94, 58, 14)),
    (RED, rrect(613, 895, 75, 110, 18)),
    (RED, rrect(558, 985, 185, 335, 62)),
    (CREAM, rrect(558, 1105, 185, 102)),
    (CREAM, "M822,966 L866,925 L909,966 L952,925 L996,966 L1040,925 L1083,966 L1102,1302 Q952,1336 803,1302 Z"),
    (RED, heart(952, 1155)),
    (YEL, circle(1331, 1183, 139)),
    (None, circle(1331, 1183, 104), RING, 12),
    (RED, heart(1331, 1196, 0.98)),
]
# Umriss des Motivs (für Ausschnitt und Skalierung)
BOX = (264, 331, 1667, 1637)


def svg_shapes(indent='  '):
    out = []
    for s in SHAPES:
        if s[0] is None:
            out.append(f'{indent}<path fill="none" stroke="{s[2]}" stroke-width="{s[3]}" d="{s[1]}"/>')
        else:
            out.append(f'{indent}<path fill="{s[0]}" d="{s[1]}"/>')
    return '\n'.join(out)


def write(path, text):
    path = ROOT / path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    print('geschrieben:', path.relative_to(ROOT))


head = '<!-- Erzeugt von design/generate.py; dort ändern. -->'
write('design/kiosk-icon.svg', f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1932 1932">
  {head}
  <rect width="1932" height="1932" fill="{BG}"/>
{svg_shapes()}
</svg>
''')
write('admin-web/public/icon-full.svg', (ROOT / 'design/kiosk-icon.svg').read_text())
# Favicon: knapper Ausschnitt und runde Ecken, damit es in 16-32 px erkennbar bleibt.
write('admin-web/public/favicon.svg', f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="170 170 1592 1592">
  {head}
  <rect x="170" y="170" width="1592" height="1592" rx="300" fill="{BG}"/>
{svg_shapes()}
</svg>
''')

# Android: adaptives Symbol, 108 dp; sicher sichtbar sind die mittleren 66 dp.
x0, y0, x1, y1 = BOX
scale = 64 / max(x1 - x0, y1 - y0)
tx, ty = 54 - (x0 + x1) / 2 * scale, 54 - (y0 + y1) / 2 * scale
paths = []
for s in SHAPES:
    if s[0] is None:
        paths.append(f'        <path android:strokeColor="{s[2]}" android:strokeWidth="{s[3]}" android:pathData="{s[1]}" />')
    else:
        paths.append(f'        <path android:fillColor="{s[0]}" android:pathData="{s[1]}" />')
write('android/app/src/main/res/drawable/ic_launcher_foreground.xml', f'''<?xml version="1.0" encoding="utf-8"?>
<!-- Kiosk-Symbol; erzeugt von design/generate.py, dort ändern. Motiv im sicheren Bereich (66 dp). -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp" android:height="108dp"
    android:viewportWidth="108" android:viewportHeight="108">
    <group android:translateX="{tx:.3f}" android:translateY="{ty:.3f}" android:scaleX="{scale:.5f}" android:scaleY="{scale:.5f}">
{chr(10).join(paths)}
    </group>
</vector>
''')
