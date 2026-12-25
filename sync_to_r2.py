"""Sync local MP3s and .vtt captions from Google Drive to Cloudflare R2 bucket `rms-archive`."""
import json
import subprocess
import sys
from pathlib import Path

ARCHIVE_DIR = Path(r"G:\My Drive\02_Media\Russ Martin Show")
CAPTIONS_DIR = ARCHIVE_DIR / "captions"
BUCKET = "rms-archive"
UPLOADED_TRACKER = Path(__file__).resolve().parent / ".r2_uploaded.json"


def load_uploaded() -> set:
    if UPLOADED_TRACKER.exists():
        try:
            return set(json.loads(UPLOADED_TRACKER.read_text(encoding="utf-8")))
        except Exception:
            pass
    return set()


def save_uploaded(uploaded: set) -> None:
    UPLOADED_TRACKER.write_text(json.dumps(sorted(uploaded), indent=2), encoding="utf-8")


def upload_file(local_path: Path, r2_key: str, content_type: str) -> bool:
    cmd = [
        "wrangler",
        "r2",
        "object",
        "put",
        f"{BUCKET}/{r2_key}",
        "--file",
        str(local_path),
        "--content-type",
        content_type,
        "--remote",
    ]
    res = subprocess.run(cmd, shell=True)
    return res.returncode == 0


def main() -> None:
    uploaded = load_uploaded()
    mp3s = sorted(ARCHIVE_DIR.glob("*.mp3"))
    pending_mp3s = [p for p in mp3s if f"audio/{p.name}" not in uploaded]
    vtts = sorted(CAPTIONS_DIR.glob("*.vtt")) if CAPTIONS_DIR.exists() else []
    pending_vtts = [p for p in vtts if f"captions/{p.name}" not in uploaded]

    print(f"Pending uploads -> MP3s: {len(pending_mp3s)} | VTT captions: {len(pending_vtts)}")
    for i, p in enumerate(pending_mp3s, 1):
        key = f"audio/{p.name}"
        print(f"[MP3 {i}/{len(pending_mp3s)}] Uploading {p.name} ...")
        if upload_file(p, key, "audio/mpeg"):
            uploaded.add(key)
            save_uploaded(uploaded)
        else:
            print(f"FAILED: {p.name}")

    for i, p in enumerate(pending_vtts, 1):
        key = f"captions/{p.name}"
        print(f"[VTT {i}/{len(pending_vtts)}] Uploading {p.name} ...")
        if upload_file(p, key, "text/vtt; charset=utf-8"):
            uploaded.add(key)
            save_uploaded(uploaded)
        else:
            print(f"FAILED: {p.name}")

    print("R2 sync complete!")


if __name__ == "__main__":
    main()
