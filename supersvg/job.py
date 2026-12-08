"""Run one isolated image through the installed CPU model."""
import os
from pathlib import Path
import subprocess
import sys

from PIL import Image, ImageOps

base = Path(__file__).resolve().parent
status = base / "job-state"
def report(phase):
    pending = status.with_suffix(".tmp")
    pending.write_text(phase)
    pending.replace(status)

try:
    report("loading")
    with Image.open(base / "upload", formats=["PNG", "JPEG", "WEBP"]) as image:
        if image.width * image.height > 16_000_000:
            raise ValueError("Image exceeds pixel limit")
        image = ImageOps.exif_transpose(image).convert("RGBA")
        image.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
        side = max(image.size)
        canvas = Image.new("RGBA", (side, side), "white")
        canvas.alpha_composite(image, ((side-image.width)//2, (side-image.height)//2))
        canvas.convert("RGB").save(base / "input.png")
    (base / "upload").unlink()
    env = {
        **os.environ, "SUPERSVG_ROOT": str(base / "engine"),
        "PYTHONPATH": f"{base / 'renderer'}:{base / 'engine' / 'diffvg'}",
        "OMP_NUM_THREADS": "2", "OPENBLAS_NUM_THREADS": "2", "MKL_NUM_THREADS": "2",
        "TORCH_FORCE_WEIGHTS_ONLY_LOAD": "1",
    }
    with subprocess.Popen([
        sys.executable, "-u", str(base / "run.py"), "--device", "cpu",
        "--input_path", str(base / "input.png"), "--output_dir", str(base),
        "--path_num", "1000", "--optimize_iter", "10",
    ], cwd=base / "engine", env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) as child:
        for line in child.stdout:
            print(line, end="", flush=True)
            if line.startswith("xuongtem:") and line.strip()[9:] in {"drawing", "refining", "optimizing"}:
                report(line.strip()[9:])
        if child.wait() != 0:
            raise RuntimeError("SuperSVG failed")
    (base / "input.png").unlink(missing_ok=True)
    svg = (base / "input.svg").read_bytes()
    if not svg.lstrip().startswith((b"<svg", b"<?xml")) or len(svg) > 2_000_000:
        raise ValueError("Invalid SVG output")
    report("ready")
except Exception:
    (base / "upload").unlink(missing_ok=True)
    (base / "input.png").unlink(missing_ok=True)
    report("failed")
    raise
