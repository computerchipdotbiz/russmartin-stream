r"""Detect & crop centered square face portraits from Russ Martin photos using OpenCV YuNet neural face detector."""
import json
import urllib.request
from pathlib import Path
import cv2
import numpy as np
from PIL import Image, ImageEnhance, ImageOps

SRC_DIR = Path(r"G:\My Drive\02_Media\Photos & Wallpapers\Photos\webs\russmartin.stream")
OUT_DIR = Path(__file__).resolve().parent / "public" / "faces"
MODEL_PATH = Path(__file__).resolve().parent / ".yunet_face.onnx"
MODEL_URL = "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx"


def ensure_model() -> Path:
    if not MODEL_PATH.exists() or MODEL_PATH.stat().st_size < 10000:
        urllib.request.urlretrieve(MODEL_URL, str(MODEL_PATH))
    return MODEL_PATH


def detect_best_face(img_rgb: np.ndarray):
    model = ensure_model()
    h, w = img_rgb.shape[:2]
    bgr = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2BGR)
    detector = cv2.FaceDetectorYN_create(str(model), "", (w, h), 0.5, 0.3, 5000)
    _, faces = detector.detect(bgr)
    if faces is not None and len(faces) > 0:
        # Pick largest face (x, y, w, h, ...)
        best = max(faces, key=lambda f: f[2] * f[3])
        return int(best[0]), int(best[1]), int(best[2]), int(best[3])
    return None


def crop_square_face(pil_img: Image.Image) -> tuple[Image.Image, bool]:
    pil_img = ImageOps.exif_transpose(pil_img).convert("RGB")
    w, h = pil_img.size
    arr = np.array(pil_img)
    face = detect_best_face(arr)

    if face is not None:
        fx, fy, fw, fh = face
        cx = fx + fw / 2.0
        cy = fy + fh * 0.45  # slight headroom bias
        side = max(fw, fh) * 2.15
        side = min(side, float(min(w, h)))
        x1 = int(round(cx - side / 2.0))
        y1 = int(round(cy - side / 2.0))
        x1 = max(0, min(w - int(side), x1))
        y1 = max(0, min(h - int(side), y1))
        box = (x1, y1, x1 + int(side), y1 + int(side))
        detected = True
    else:
        side = min(w, h)
        x1 = (w - side) // 2
        y1 = max(0, int((h - side) * 0.18))
        box = (x1, y1, x1 + side, y1 + side)
        detected = False

    cropped = pil_img.crop(box).resize((400, 400), Image.Resampling.LANCZOS)
    cropped = ImageOps.autocontrast(cropped, cutoff=0.5)
    cropped = ImageEnhance.Contrast(cropped).enhance(1.08)
    cropped = ImageEnhance.Sharpness(cropped).enhance(1.18)
    return cropped, detected


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for old in OUT_DIR.glob("face_*.jpg"):
        old.unlink(missing_ok=True)

    exts = {".jpg", ".jpeg", ".png", ".webp"}
    files = sorted(p for p in SRC_DIR.iterdir() if p.is_file() and p.suffix.lower() in exts)
    urls = ["/russ-art.jpg"]

    for i, src in enumerate(files, 1):
        try:
            with Image.open(src) as im:
                out_im, detected = crop_square_face(im)
                out_name = f"face_{i:02d}.jpg"
                out_im.save(OUT_DIR / out_name, "JPEG", quality=90, optimize=True)
                urls.append(f"/faces/{out_name}")
                print(f"[{i}/{len(files)}] {src.name} -> {out_name} (face_detected={detected})")
        except Exception as exc:
            print(f"SKIP {src.name}: {exc}")

    (OUT_DIR / "manifest.json").write_text(json.dumps(urls, indent=2), encoding="utf-8")
    print(f"Saved {len(urls)} total portraits to {OUT_DIR}")


if __name__ == "__main__":
    main()
