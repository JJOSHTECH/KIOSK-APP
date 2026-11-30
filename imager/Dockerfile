# Bildverarbeitung für Produktbilder: freistellen (rembg, u2netp) und im Stil des Kiosk-Symbols umzeichnen.
# Nur im internen Compose-Netz erreichbar; das Backend schickt die Bilder.
FROM python:3.12-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 U2NET_HOME=/models KIOSK_IMAGER_MODEL=u2netp \
    OMP_NUM_THREADS=2 NUMBA_CACHE_DIR=/cache/numba
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# Modell beim Bau holen (wiederaufnehmbar, die Leitung bricht große Downloads gern ab) und prüfen.
ADD --checksum=sha256:309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8 \
    https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx /models/u2netp.onnx
COPY kiosk_imager.py .
RUN useradd -r -u 10001 imager && mkdir -p /cache/numba && chown -R imager /models /cache
USER imager
# Einmal komplett durchlaufen lassen: numba übersetzt dabei und legt den Cache an (sonst ~45 s beim ersten Bild).
RUN python kiosk_imager.py warmup
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8090/health',timeout=3)" || exit 1
CMD ["python", "kiosk_imager.py", "serve"]
