"""Produktbilder für den Kiosk: freistellen und in den flachen Stil des Kiosk-Symbols umzeichnen.

Alles lokal, ohne externe Dienste:
  1. Freistellen mit rembg (ONNX-Modell, CPU).
  2. Kantenerhaltend glätten (Mean-Shift), damit aus Fotostruktur Flächen werden.
  3. Farben clustern (k-means in Lab) und jede Fläche auf die Palette des Symbols abbilden.
  4. Kleine Inseln entfernen, Flächen und Umriss runden (Median auf der Label-Karte, weiche Masken).
  5. Flach auf den petrolfarbenen Grund setzen, mit Schatten wie im Symbol.

HTTP: POST /process (Rohbytes eines JPEG/PNG/WebP) -> JSON {cutout, styled} als base64-PNG.
"""
from __future__ import annotations

import base64
import io
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import cv2
import numpy as np
from PIL import Image, ImageOps

# Palette des Symbols (design/kiosk-icon.svg) plus je eine dunklere/hellere Abstufung,
# damit Licht und Schatten eines Produkts als zwei Flächen erhalten bleiben.
PALETTE = {
    'cream': '#FFF6E5',
    'red': '#E5584A',
    'red_dark': '#B8392D',
    'yellow': '#F2B741',
    'gold': '#D4961F',
    'teal_dark': '#0B4744',
    'teal_light': '#4FB3A9',
    'mint': '#A9C7C2',
    'ink': '#123331',
}
BG = '#136460'
SIZE = 512

_session_lock = threading.Lock()
_session = None


def _hex(c: str) -> np.ndarray:
    c = c.lstrip('#')
    return np.array([int(c[i:i + 2], 16) for i in (0, 2, 4)], dtype=np.uint8)


def _lab(rgb: np.ndarray) -> np.ndarray:
    return cv2.cvtColor(rgb.reshape(-1, 1, 3).astype(np.uint8), cv2.COLOR_RGB2LAB).reshape(-1, 3).astype(np.float32)


PAL_RGB = np.stack([_hex(v) for v in PALETTE.values()])
PAL_LAB = _lab(PAL_RGB)
_NAMES = list(PALETTE)
CHROMATIC = [_NAMES.index(n) for n in ('red', 'red_dark', 'yellow', 'gold', 'teal_light')]
NEUTRAL = [_NAMES.index(n) for n in ('cream', 'mint', 'ink')]
OUTLINE = _hex('#FFF6E5')


def _harmonize(lab: np.ndarray) -> np.ndarray:
    """Clusterfarben (Lab, OpenCV-Skala) zu RGB: nah an der Palette -> Palettenfarbe, sonst die eigene Farbe
    flach gemacht (Helligkeit in Stufen, Sättigung angehoben). So bleibt Markenblau blau statt rot."""
    idx = _map_to_palette(lab)
    out = PAL_RGB[idx].astype(np.float32)
    w = np.array([1.0, 1.3, 1.3], dtype=np.float32)
    d = np.sqrt((((lab - PAL_LAB[idx]) * w) ** 2).sum(-1))
    for i in np.where(d > 34)[0]:
        L, a, b = lab[i]
        a, b = a - 128, b - 128
        c = np.hypot(a, b)
        if c > 4:
            k = min(max(c * 1.25, 28), 70) / c
            a, b = a * k, b * k
        L = np.clip(np.round(L / 255 * 5) / 5 * 255, 40, 235)
        rgb = cv2.cvtColor(np.array([[[L, a + 128, b + 128]]], dtype=np.float32).astype(np.uint8), cv2.COLOR_LAB2RGB)
        out[i] = rgb[0, 0]
    return out.astype(np.uint8)


def _detail_layer(rgb: np.ndarray, inside: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Schrift und Logos: feine, kontrastreiche Strukturen gegenüber der Umgebung. Liefert Masken für
    helle (Creme) und dunkle (Tinte) Details, entrauscht, ohne Krümel."""
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
    local = cv2.GaussianBlur(gray, (0, 0), 6)
    diff = gray - local
    inner = cv2.erode(inside.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))) > 0
    masks = []
    for m in (diff > 32, diff < -46):
        m = (m & inner).astype(np.uint8)
        m = cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
        n, comp, stats, _ = cv2.connectedComponentsWithStats(m, 8)
        keep = np.zeros_like(m)
        for c in range(1, n):
            a = stats[c, cv2.CC_STAT_AREA]
            w, h = stats[c, cv2.CC_STAT_WIDTH], stats[c, cv2.CC_STAT_HEIGHT]
            # Buchstabengroß: nicht winzig (Rauschen), nicht riesig (Glanzflächen, Kanten)
            x, y = stats[c, cv2.CC_STAT_LEFT], stats[c, cv2.CC_STAT_TOP]
            fill_ratio = a / max(w * h, 1)
            # Schriftartig: nicht winzig, nicht riesig, nicht nur ein dünner Strich über die Breite (Ränder)
            if 20 <= a <= inside.sum() * 0.06 and max(w, h) < max(rgb.shape) * 0.45 and fill_ratio > 0.12 \
                    and not (w > 6 * h and h <= 4):
                keep[comp == c] = 1
        masks.append(cv2.medianBlur(keep * 255, 3) > 127)
    return masks[0], masks[1]


def _map_to_palette(lab: np.ndarray) -> np.ndarray:
    """Je Farbe (Lab, OpenCV-Skala) die Palettenfarbe: bunte nach Farbton und Helligkeit,
    graue/blasse nur nach Helligkeit. So wird Bernstein gelb statt grün und Braun rot statt petrol."""
    lab = lab.astype(np.float32)
    a, b = lab[:, 1] - 128, lab[:, 2] - 128
    chroma = np.sqrt(a * a + b * b)
    out = np.empty(len(lab), dtype=np.int64)
    pal = PAL_LAB.copy()
    pal_a, pal_b = pal[:, 1] - 128, pal[:, 2] - 128
    for i, (L, ca, cb, c) in enumerate(zip(lab[:, 0], a, b, chroma)):
        # Dunkle Töne zählen schon mit wenig Sättigung als Farbe (Bernstein, Braun).
        if c >= (10 if L < 110 else 18):
            cand = CHROMATIC
            # Farbton als Winkel vergleichen, Helligkeit schwächer
            hue = np.arctan2(cb, ca)
            ph = np.arctan2(pal_b[cand], pal_a[cand])
            dh = np.abs(np.angle(np.exp(1j * (ph - hue))))
            dl = np.abs(pal[cand, 0] - L) / 255.0
            out[i] = cand[int(np.argmin(dh * 2.0 + dl * 1.5))]
        else:
            cand = NEUTRAL
            out[i] = cand[int(np.argmin(np.abs(pal[cand, 0] - L)))]
    return out


def session():
    global _session
    with _session_lock:
        if _session is None:
            import onnxruntime
            if hasattr(onnxruntime, 'disable_telemetry_events'):
                onnxruntime.disable_telemetry_events()
            from rembg import new_session
            _session = new_session(os.environ.get('KIOSK_IMAGER_MODEL', 'isnet-general-use'))
        return _session


def load(data: bytes) -> Image.Image:
    """Bild als RGBA. Transparenz (PNG, WebP, GIF-Palette) bleibt erhalten; vorher wurde sie mit
    convert('RGB') verworfen, und die meist schwarzen Farbwerte darunter wurden zum Hintergrund."""
    img = Image.open(io.BytesIO(data))
    img = ImageOps.exif_transpose(img).convert('RGBA')
    img.thumbnail((1600, 1600))
    return img


def on_white(img: Image.Image) -> Image.Image:
    """RGB auf weißem Grund (für das JPEG-Original und für rembg)."""
    bg = Image.new('RGB', img.size, (255, 255, 255))
    bg.paste(img, mask=img.getchannel('A'))
    return bg


def has_transparency(img: Image.Image) -> bool:
    """Schon freigestellt: mindestens 1 % der Fläche (fast) durchsichtig."""
    return float((np.array(img.getchannel('A')) < 250).mean()) > 0.01


def cutout(img: Image.Image) -> Image.Image:
    if has_transparency(img):
        # Schon freigestellt: Transparenz übernehmen statt rembg. Farbe von der weißen Fassung, damit unter
        # weichen Kanten kein Schwarz durchscheint.
        rgba = np.dstack([np.array(on_white(img)), np.array(img.getchannel('A'))])
    else:
        from rembg import remove
        rgba = np.array(remove(on_white(img), session=session(), post_process_mask=True).convert('RGBA'))
    a = rgba[:, :, 3]
    ys, xs = np.where(a > 24)
    if len(xs) == 0:
        raise ValueError('Kein Objekt erkannt')
    pad = 4
    y0, y1 = max(ys.min() - pad, 0), min(ys.max() + pad + 1, a.shape[0])
    x0, x1 = max(xs.min() - pad, 0), min(xs.max() + pad + 1, a.shape[1])
    return Image.fromarray(rgba[y0:y1, x0:x1])


def _round_mask(mask: np.ndarray, radius: int) -> np.ndarray:
    """Weiche, gerundete Kontur: weichzeichnen und wieder schwellen."""
    k = radius * 2 + 1
    blurred = cv2.GaussianBlur(mask.astype(np.float32), (k, k), radius / 2)
    return blurred > 0.5


def stylize(cut: Image.Image, k: int = 8) -> Image.Image:
    rgba = np.array(cut)
    h, w = rgba.shape[:2]
    scale = 420 / max(h, w)
    nh, nw = max(int(h * scale), 1), max(int(w * scale), 1)
    rgba = cv2.resize(rgba, (nw, nh), interpolation=cv2.INTER_AREA)
    rgb, alpha = rgba[:, :, :3], rgba[:, :, 3]
    inside = alpha > 128
    # Nur das Hauptobjekt: Teile unter 15 % des größten (Krümel, Spritzer, Ränder) fallen weg.
    n, comp, stats, _ = cv2.connectedComponentsWithStats(inside.astype(np.uint8), 8)
    if n > 2:
        sizes = stats[1:, cv2.CC_STAT_AREA]
        keep = 1 + np.where(sizes >= sizes.max() * 0.15)[0]
        inside = np.isin(comp, keep)
    if inside.sum() < 50:
        raise ValueError('Objekt zu klein')

    # 2. Kanten erhalten, Struktur weg
    smooth = cv2.pyrMeanShiftFiltering(np.ascontiguousarray(rgb), sp=12, sr=34)
    smooth = cv2.bilateralFilter(smooth, 9, 75, 9)

    # 3. Farbcluster in Lab, dann jede Clustermitte auf die nächste Palettenfarbe
    lab = cv2.cvtColor(smooth, cv2.COLOR_RGB2LAB).reshape(-1, 3).astype(np.float32)
    pts = lab[inside.reshape(-1)]
    k = int(min(k, max(2, len(pts) // 200)))
    _, labels, centers = cv2.kmeans(
        pts, k, None, (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 30, 0.5), 3, cv2.KMEANS_PP_CENTERS
    )
    colors = _harmonize(centers)
    # Ähnliche Zielfarben zusammenlegen (sonst fleckige Flächen aus zwei fast gleichen Tönen);
    # Labels sind Indizes in colors_u.
    reps: list[np.ndarray] = []
    inv = np.zeros(len(colors), dtype=np.int64)
    for i, c in enumerate(colors.astype(np.int32)):
        for j, r in enumerate(reps):
            if np.sqrt(((c - r) ** 2).sum()) < 48:
                inv[i] = j
                break
        else:
            inv[i] = len(reps)
            reps.append(c)
    colors_u = np.array(reps, dtype=np.uint8)

    label_map = np.full((nh, nw), 255, dtype=np.uint8)
    label_map[inside] = inv[labels.reshape(-1)].astype(np.uint8)

    # 4. Inseln weg, Flächen beruhigen: Median auf der Label-Karte, mehrfach und kräftig
    for ksize in (9, 11, 13, 13):
        label_map = cv2.medianBlur(label_map, ksize)
    sil_work = inside
    valid = label_map[inside & (label_map != 255)]
    dominant = np.bincount(valid, minlength=len(colors_u)).argmax() if len(valid) else 0

    # Bruchstücke unter 1,5 % der Fläche in die Umgebung aufgehen lassen (ruhigere Formen)
    area = int(inside.sum())
    for idx in np.unique(label_map[inside]):
        if idx == 255:
            continue
        n, comp, stats, _ = cv2.connectedComponentsWithStats((label_map == idx).astype(np.uint8), 8)
        small = 1 + np.where(stats[1:, cv2.CC_STAT_AREA] < area * 0.015)[0]
        if len(small):
            label_map[np.isin(comp, small)] = 254
    fill = cv2.inpaint(
        np.where(label_map[:, :, None] >= 254, 0, colors_u[np.minimum(label_map, len(colors_u) - 1)]).astype(np.uint8),
        (label_map == 254).astype(np.uint8),
        7,
        cv2.INPAINT_TELEA,
    )
    fill_idx = _nearest_color(fill, colors_u)
    light, dark = _detail_layer(rgb, inside)

    # 5. Zeichnen in dreifacher Auflösung mit weichen Masken (Kantenglättung), am Ende herunterskaliert.
    #    Reihenfolge: cremefarbener Rand, Umriss in der Hauptfarbe, Flächen nach Größe, Schrift obenauf.
    pad = 14
    U = 3
    H, W = (nh + 2 * pad) * U, (nw + 2 * pad) * U

    def soft(mask: np.ndarray, sigma: float, grow: int = 0) -> np.ndarray:
        """Bool-Maske (Arbeitsauflösung) -> glatte Alpha-Maske (hohe Auflösung), Rand ca. 1 px breit."""
        m = np.pad(mask.astype(np.uint8), pad)
        if grow:
            m = cv2.dilate(m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * grow + 1, 2 * grow + 1)))
        m = cv2.resize(m.astype(np.float32), (W, H), interpolation=cv2.INTER_LINEAR)
        m = cv2.GaussianBlur(m, (0, 0), sigma * U)
        # Schwelle bei 0,5 mit schmalem Übergang statt hartem Sprung
        t = np.clip((m - 0.5) / 0.08 + 0.5, 0, 1)
        return t * t * (3 - 2 * t)

    sil_a = soft(sil_work, 4.5)
    ring_a = soft(sil_work, 5.0, grow=9)
    canvas = np.zeros((H, W, 3), dtype=np.float32)
    canvas[:] = OUTLINE
    canvas = canvas * 1.0

    def paint(alpha: np.ndarray, color) -> None:
        nonlocal canvas
        c = np.asarray(color, dtype=np.float32)
        canvas = canvas * (1 - alpha[:, :, None]) + c * alpha[:, :, None]

    paint(sil_a, colors_u[dominant])
    order = sorted(set(np.unique(fill_idx[inside]).tolist()), key=lambda i: -(fill_idx[inside] == i).sum())
    for idx in order:
        if idx == dominant:
            continue
        paint(soft((fill_idx == idx) & inside, 3.2) * sil_a, colors_u[idx])
    # Schrift und Logos: feiner geglättet, damit Buchstaben erhalten bleiben
    paint(soft(light, 0.9) * sil_a, _hex(PALETTE['cream']))
    paint(soft(dark, 0.9) * sil_a, _hex(PALETTE['ink']))

    art = np.dstack([np.clip(canvas, 0, 255), ring_a * 255]).astype(np.uint8)
    return _compose(art)


def _nearest_color(rgb: np.ndarray, colors: np.ndarray) -> np.ndarray:
    """Jedes Pixel einer schon reduzierten Fläche zurück auf den Index seiner Farbe."""
    flat = rgb.reshape(-1, 3).astype(np.int32)
    d = ((flat[:, None, :] - colors[None, :, :].astype(np.int32)) ** 2).sum(-1)
    return d.argmin(1).reshape(rgb.shape[:2])


def _main_object(rgba: np.ndarray) -> np.ndarray:
    """Splitter vom Freistellen entfernen: Teile unter 15 % des größten Teils werden durchsichtig."""
    solid = (rgba[:, :, 3] > 24).astype(np.uint8)
    n, comp, stats, _ = cv2.connectedComponentsWithStats(solid, 8)
    if n > 2:
        sizes = stats[1:, cv2.CC_STAT_AREA]
        drop = ~np.isin(comp, 1 + np.where(sizes >= sizes.max() * 0.15)[0]) & (solid > 0)
        rgba = rgba.copy()
        rgba[drop, 3] = 0
    return rgba


def _compose(art: np.ndarray) -> Image.Image:
    """Auf den Grund des Symbols setzen: abgerundetes Quadrat, Objekt mittig, Schatten darunter."""
    canvas = Image.new('RGBA', (SIZE, SIZE), (0, 0, 0, 0))
    bg = Image.new('RGBA', (SIZE, SIZE), tuple(_hex(BG).tolist()) + (255,))
    rmask = Image.new('L', (SIZE, SIZE), 0)
    from PIL import ImageDraw
    ImageDraw.Draw(rmask).rounded_rectangle((0, 0, SIZE - 1, SIZE - 1), radius=96, fill=255)
    canvas.paste(bg, (0, 0), rmask)

    ys, xs = np.where(art[:, :, 3] > 0)
    art = art[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
    obj = Image.fromarray(art)
    obj.thumbnail((int(SIZE * 0.72), int(SIZE * 0.72)), Image.LANCZOS)
    ox = (SIZE - obj.width) // 2
    oy = (SIZE - obj.height) // 2 - 10
    # Schatten wie die Theke im Symbol: flache Ellipse in Dunkelpetrol unter dem Objekt
    shadow = Image.new('RGBA', (SIZE, SIZE), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).ellipse(
        (SIZE // 2 - obj.width * 0.55, oy + obj.height - 14, SIZE // 2 + obj.width * 0.55, oy + obj.height + 18),
        fill=tuple(_hex('#0B4744').tolist()) + (230,),
    )
    canvas.alpha_composite(shadow)
    canvas.alpha_composite(obj, (ox, oy))
    return canvas


def png(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, 'PNG', optimize=True)
    return buf.getvalue()


def jpeg(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, 'JPEG', quality=85, optimize=True)
    return buf.getvalue()


def process(data: bytes) -> dict:
    """Original (verkleinert, JPEG), freigestellt (PNG mit Transparenz) und im Stil des Symbols (PNG)."""
    img = load(data)
    original = on_white(img)
    original.thumbnail((1024, 1024), Image.LANCZOS)
    cut = cutout(img)
    cut.thumbnail((800, 800), Image.LANCZOS)
    # Freigestellt im selben Rahmen wie der Icon-Stil: ganzes Produkt, mittig, Schatten, petrolfarbener Grund.
    framed = _compose(_main_object(np.array(cut.convert('RGBA'))))
    return {
        'original': base64.b64encode(jpeg(original)).decode(),
        'cutout': base64.b64encode(png(framed)).decode(),
        'styled': base64.b64encode(png(stylize(cut))).decode(),
    }


class Handler(BaseHTTPRequestHandler):
    # Ein Bild nach dem anderen: der Server hat wenig RAM.
    lock = threading.Lock()

    def _json(self, code: int, body: dict):
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == '/health':
            return self._json(200, {'status': 'ok'})
        self._json(404, {'error': 'Nicht gefunden'})

    def do_POST(self):
        if self.path != '/process':
            return self._json(404, {'error': 'Nicht gefunden'})
        n = int(self.headers.get('Content-Length') or 0)
        if n <= 0 or n > 15 * 1024 * 1024:
            return self._json(413, {'error': 'Bild fehlt oder ist größer als 15 MB'})
        data = self.rfile.read(n)
        try:
            with self.lock:
                result = process(data)
        except ValueError as e:
            return self._json(422, {'error': str(e)})
        except Exception as e:  # noqa: BLE001
            print('Fehler:', repr(e), file=sys.stderr)
            return self._json(422, {'error': 'Bild ließ sich nicht verarbeiten'})
        self._json(200, result)

    def log_message(self, fmt, *args):
        pass


def warmup():
    """Kleines Testbild einmal durch alles schicken (Modell laden, numba übersetzen)."""
    img = Image.new('RGB', (200, 200), (230, 230, 230))
    from PIL import ImageDraw
    ImageDraw.Draw(img).ellipse((50, 30, 150, 170), fill=(200, 60, 50))
    buf = io.BytesIO()
    img.save(buf, 'PNG')
    try:
        process(buf.getvalue())
    except ValueError:
        pass  # leeres Testbild erkennt das Modell evtl. nicht; übersetzt ist trotzdem


if __name__ == '__main__':
    if len(sys.argv) == 2 and sys.argv[1] == 'warmup':
        warmup()
        print('aufgewärmt')
    elif len(sys.argv) == 3 and sys.argv[1] != 'serve':
        # Kommandozeile zum Ausprobieren: kiosk_imager.py eingabe.jpg ausgabe-präfix
        r = process(open(sys.argv[1], 'rb').read())
        open(sys.argv[2] + '-cutout.png', 'wb').write(base64.b64decode(r['cutout']))
        open(sys.argv[2] + '-styled.png', 'wb').write(base64.b64decode(r['styled']))
    else:
        port = int(os.environ.get('PORT', '8090'))
        warmup()  # Modell laden, Cache prüfen
        print(f'Kiosk-Imager lauscht auf {port}', flush=True)
        ThreadingHTTPServer(('0.0.0.0', port), Handler).serve_forever()
