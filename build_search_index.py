r"""Build a streaming gzipped NDJSON transcript search index (1 episode per line) and upload to R2."""
import gzip
import json
import re
import subprocess
from pathlib import Path

ARCHIVE_DIR = Path(r"Z:\My Drive\02_Media\Russ Martin Show")
CAPTIONS_DIR = ARCHIVE_DIR / "captions"
TRANSCRIPTS_DIR = ARCHIVE_DIR / "transcripts"
CATALOG_PATH = Path(__file__).resolve().parent / "public" / "catalog.json"
OUT_INDEX = Path(__file__).resolve().parent / ".search_chunks.ndjson.gz"
BUCKET = "rms-archive"


def parse_vtt_ts(ts: str) -> int:
    parts = ts.strip().split(":")
    try:
        if len(parts) == 3:
            return int(parts[0]) * 3600 + int(parts[1]) * 60 + int(float(parts[2]))
        if len(parts) == 2:
            return int(parts[0]) * 60 + int(float(parts[1]))
    except Exception:
        pass
    return 0


def chunk_vtt(vtt_text: str, window_sec: int = 60) -> list[list]:
    """Group VTT cues into ~60-second searchable chunks: [start_sec, text]."""
    chunks: list[list] = []
    cur_start = None
    cur_words: list[str] = []
    prev_line = ""

    for block in re.split(r"\r?\n\r?\n+", vtt_text):
        lines = [l.strip() for l in block.splitlines() if l.strip()]
        ti = next((i for i, l in enumerate(lines) if "-->" in l), -1)
        if ti < 0:
            continue
        start_s = parse_vtt_ts(lines[ti].split("-->")[0].strip().split()[0])
        text = " ".join(lines[ti + 1 :])
        text = re.sub(r"<[^>]+>", "", text)
        text = text.replace("&amp;", "&").replace("&#39;", "'").replace("&quot;", '"')
        text = re.sub(r"\s+", " ", text).strip()
        if not text or text.lower() == prev_line:
            continue
        prev_line = text.lower()

        if cur_start is None:
            cur_start = start_s
        if start_s - cur_start >= window_sec and cur_words:
            chunks.append([cur_start, " ".join(cur_words)])
            cur_start = start_s
            cur_words = [text]
        else:
            cur_words.append(text)

    if cur_start is not None and cur_words:
        chunks.append([cur_start, " ".join(cur_words)])
    return chunks


def chunk_plain_txt(txt: str, chunk_chars: int = 600) -> list[list]:
    clean = re.sub(r"\s+", " ", txt).strip()
    return [[0, clean[i : i + chunk_chars].strip()] for i in range(0, len(clean), chunk_chars) if clean[i : i + chunk_chars].strip()]


def main() -> None:
    if not CATALOG_PATH.exists():
        raise SystemExit("public/catalog.json not found")
    catalog = json.loads(CATALOG_PATH.read_text(encoding="utf-8"))
    episodes = catalog.get("episodes", [])

    vtt_count = 0
    txt_count = 0
    total_eps = 0

    with gzip.open(OUT_INDEX, "wt", encoding="utf-8", compresslevel=6) as f:
        for ep in episodes:
            vid = ep["id"]
            vtt_file = CAPTIONS_DIR / f"{vid}.vtt"
            txt_file = TRANSCRIPTS_DIR / f"{vid}.txt"
            chunks = []
            if vtt_file.exists() and vtt_file.stat().st_size > 100:
                chunks = chunk_vtt(vtt_file.read_text(encoding="utf-8", errors="ignore"))
                if chunks:
                    vtt_count += 1
            if not chunks and txt_file.exists() and txt_file.stat().st_size > 100:
                chunks = chunk_plain_txt(txt_file.read_text(encoding="utf-8", errors="ignore"))
                if chunks:
                    txt_count += 1
            if chunks:
                rec = {"id": vid, "d": ep.get("air_date", ""), "t": ep.get("title", ""), "c": chunks}
                f.write(json.dumps(rec, separators=(",", ":"), ensure_ascii=False) + "\n")
                total_eps += 1

    size_mb = OUT_INDEX.stat().st_size / (1024 * 1024)
    print(f"Built gzipped streaming NDJSON index: {total_eps} episodes ({vtt_count} VTT, {txt_count} TXT) -> {size_mb:.2f} MB")

    cmd = [
        "wrangler", "r2", "object", "put",
        f"{BUCKET}/index/search_chunks.ndjson.gz",
        "--file", str(OUT_INDEX),
        "--content-type", "application/gzip",
        "--remote",
    ]
    res = subprocess.run(cmd, shell=True)
    if res.returncode != 0:
        raise SystemExit("Failed to upload gzipped NDJSON search index to R2")
    print("Uploaded index/search_chunks.ndjson.gz to R2!")


if __name__ == "__main__":
    main()
