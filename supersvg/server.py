"""Serve the private CPU workbench and one SuperSVG job at a time."""
import argparse
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from time import monotonic, sleep

from PIL import Image, ImageOps

MAX_BYTES = 4 * 1024 * 1024
MAX_PIXELS = 16_000_000
HERE = Path(__file__).resolve().parent
WEB = HERE.parent / "web"
ASSETS = {
    "/": ("cpu/index.html", "text/html; charset=utf-8"),
    "/cpu/": ("cpu/index.html", "text/html; charset=utf-8"),
    "/cpu/app.js": ("cpu/app.js", "text/javascript; charset=utf-8"),
    "/cpu/style.css": ("cpu/style.css", "text/css; charset=utf-8"),
}
ASSETS.update({
    "/review-gate.js": ("review-gate.js", "text/javascript; charset=utf-8"),
    "/pixel/ocr.js": ("pixel/ocr.js", "text/javascript; charset=utf-8"),
    "/pixel/ai-review.js": ("pixel/ai-review.js", "text/javascript; charset=utf-8"),
    "/pixel/imagetracer_v1.2.6.js": ("pixel/imagetracer_v1.2.6.js", "text/javascript; charset=utf-8"),
})
OCR_ASSET = re.compile(r"/pixel/ocr-assets/(?:worker\.min\.js|tesseract\.esm\.min\.js|tesseract-core(?:-[a-z0-9]+)*-lstm\.wasm(?:\.js)?|vie\.traineddata\.gz)")
PHASES = {"drawing", "refining", "optimizing"}


class Engine:
    def __init__(self, root):
        self.root = root
        self.job = None
        self.lock = threading.Lock()

    def start(self, data):
        with self.lock:
            if self.job and self.job["phase"] not in {"ready", "failed"}:
                return None
            job = {"id": secrets.token_urlsafe(24), "phase": "loading", "svg": None}
            self.job = job
        threading.Thread(target=self.vectorize, args=(job, data), daemon=True).start()
        return job["id"]

    def update(self, job, phase, svg=None):
        with self.lock:
            job.update(phase=phase, svg=svg)

    def get(self, identifier):
        with self.lock:
            if self.job and secrets.compare_digest(self.job["id"], identifier):
                return self.job.copy()
        return None

    def vectorize(self, job, data):
        try:
            with tempfile.TemporaryDirectory(prefix="xuongtem-") as directory:
                path = Path(directory)
                raster = path / "input.png"
                original = path / "upload"
                original.write_bytes(data)
                with Image.open(original, formats=["PNG", "JPEG", "WEBP"]) as image:
                    if image.width * image.height > MAX_PIXELS:
                        raise ValueError("Image exceeds pixel limit")
                    image = ImageOps.exif_transpose(image).convert("RGBA")
                    image.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
                    canvas = Image.new("RGBA", image.size, "white")
                    canvas.alpha_composite(image)
                    if canvas.width != canvas.height:
                        side = max(canvas.size)
                        square = Image.new("RGBA", (side, side), "white")
                        square.paste(canvas, ((side - canvas.width) // 2, (side - canvas.height) // 2))
                        canvas = square
                    canvas.convert("RGB").save(raster)
                command = [
                    sys.executable, "-u", str(HERE / "run.py"), "--device", "cpu",
                    "--input_path", str(raster), "--output_dir", directory,
                    "--path_num", "1000", "--optimize_iter", "10",
                ]
                env = {**os.environ, "SUPERSVG_ROOT": str(self.root),
                       "OMP_NUM_THREADS": "3", "OPENBLAS_NUM_THREADS": "2",
                       "MKL_NUM_THREADS": "3", "TORCH_FORCE_WEIGHTS_ONLY_LOAD": "1"}
                log = path / "inference.log"
                with log.open("w") as stdout:
                    worker = subprocess.Popen(command, cwd=self.root, env=env, stdout=stdout, stderr=subprocess.STDOUT)
                try:
                    with log.open() as reader:
                        deadline = monotonic() + 300
                        while True:
                            for line in reader:
                                phase = line.strip().removeprefix("xuongtem:")
                                if line.startswith("xuongtem:") and phase in PHASES:
                                    self.update(job, phase)
                            if worker.poll() is not None:
                                break
                            if monotonic() >= deadline:
                                raise TimeoutError("SuperSVG exceeded five minutes")
                            sleep(0.4)
                    if worker.returncode:
                        print(log.read_text(errors="replace")[-2600:], file=sys.stderr)
                        raise RuntimeError("SuperSVG failed")
                finally:
                    if worker.poll() is None:
                        worker.kill()
                        worker.wait()
                svg = (path / "input.svg").read_bytes()
                if not svg.lstrip().startswith((b"<svg", b"<?xml")):
                    raise ValueError("Invalid SVG output")
                self.update(job, "ready", svg)
        except (OSError, ValueError, RuntimeError, TimeoutError, Image.DecompressionBombError) as error:
            print(error, file=sys.stderr)
            self.update(job, "failed")


class Handler(BaseHTTPRequestHandler):
    def send(self, status, mime, data):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", len(data))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src 'self'; worker-src 'self'; img-src blob: data:; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(data)

    def json(self, status, **body):
        self.send(status, "application/json", json.dumps(body).encode())

    def do_GET(self):
        url = urlsplit(self.path)
        path = url.path
        if not self.authorized():
            return
        if OCR_ASSET.fullmatch(path):
            file = WEB / path.lstrip("/")
            if not file.is_file():
                self.json(HTTPStatus.NOT_FOUND, error="Chưa có tài nguyên OCR.")
                return
            mime = "text/javascript" if path.endswith(".js") else "application/wasm" if path.endswith(".wasm") else "application/octet-stream"
            self.send(HTTPStatus.OK, mime, file.read_bytes())
            return
        if path == "/api/ai-review":
            self.json(HTTPStatus.OK, available=False)
            return
        if path in ASSETS:
            file, mime = ASSETS[path]
            self.send(HTTPStatus.OK, mime, (WEB / file).read_bytes())
            return
        identifier = parse_qs(url.query).get("job", [""])[0]
        job = self.server.engine.get(identifier) if path == "/api/supersvg" else None
        if not job:
            self.json(HTTPStatus.NOT_FOUND, error="Lượt tạo SVG không còn tồn tại.")
        elif job["phase"] == "ready":
            self.json(HTTPStatus.OK, phase="ready", svg=job["svg"].decode())
        else:
            self.json(HTTPStatus.OK, phase=job["phase"])

    def authorized(self):
        token = self.server.token
        if token and not secrets.compare_digest(self.headers.get("Authorization", ""), "Bearer " + token):
            self.json(HTTPStatus.UNAUTHORIZED, error="Máy dựng SVG cần xác thực.")
            return False
        return True

    def do_POST(self):
        if not self.authorized():
            return
        if urlsplit(self.path).path != "/api/supersvg":
            self.json(HTTPStatus.NOT_FOUND, error="Không tìm thấy đường dẫn.")
            return
        if self.headers.get("Sec-Fetch-Site") in {"cross-site", "same-site"}:
            self.json(HTTPStatus.FORBIDDEN, error="Yêu cầu phải đến từ Xưởng Tem.")
            return
        if self.headers.get_content_type() not in {"image/png", "image/jpeg", "image/webp"}:
            self.json(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, error="Chọn ảnh PNG, JPEG hoặc WebP.")
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if not 0 < length <= MAX_BYTES:
            self.json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, error="Ảnh phải nhỏ hơn hoặc bằng 4 MB.")
            return
        identifier = self.server.engine.start(self.rfile.read(length))
        if identifier:
            self.json(HTTPStatus.ACCEPTED, id=identifier)
        else:
            self.json(HTTPStatus.CONFLICT, error="Máy đang xử lý một ảnh. Thử lại khi lượt đó kết thúc.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--engine-dir", type=Path, required=True)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    root = args.engine_dir.resolve()
    for relative in ("inference.py", "weights/coarse.pt", "weights/refine.pt", "weights/dino_deitsmall16_pretrain.pth"):
        if not (root / relative).is_file():
            parser.error(f"Missing SuperSVG file: {relative}")
    token = os.environ.get("SUPERSVG_WORKER_TOKEN", "")
    if args.host != "127.0.0.1" and len(token) < 32:
        parser.error("SUPERSVG_WORKER_TOKEN must be at least 32 characters for remote access")
    with ThreadingHTTPServer((args.host, args.port), Handler) as server:
        server.token = token
        server.engine = Engine(root)
        server.serve_forever()


if __name__ == "__main__":
    main()
