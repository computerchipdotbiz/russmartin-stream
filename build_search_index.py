r"""Build deduplicated uncompressed NDJSON search shards (<=120 MB each) and upload to R2."""
import json
import re
import subprocess
from pathlib import Path

ARCHIVE_DIR = Path(r"Z:\My Drive\02_Media\Russ Martin Show")
CAPTIONS_DIR = ARCHIVE_DIR / "captions"
TRANSCRIPTS_DIR = ARCHIVE_DIR / "transcripts"
CATALOG_PATH = Path(__file__).resolve().parent / "public" / "catalog.json"
WORK_DIR = Path(__file__).resolve().parent
BUCKET = "rms-archive"
MAX_SHARD_BYTES = 120 * 1024 * 1024  # 120 MB uncompressed per shard (well under 300 MiB Wrangler cap)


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
    """Group VTT cues into ~60-second searchable chunks, deduplicating YouTube rolling captions."""
    chunks: list[list] = []
    cur_start = None
    cur_words: list[str] = []
    recent_lines: list[str] = []

    for block in re.split(r"\r?\n\r?\n+", vtt_text):
        lines = [l.strip() for l in block.splitlines() if l.strip()]
        ti = next((i for i, l in enumerate(lines) if "-->" in l), -1)
        if ti < 0:
            continue
        start_s = parse_vtt_ts(lines[ti].split("-->")[0].strip().split()[0])

        new_parts = []
        for raw_line in lines[ti + 1 :]:
            cleaned = re.sub(r"<[^>]+>", "", raw_line)
            cleaned = cleaned.replace("&amp;", "&").replace("&#39;", "'").replace("&quot;", '"')
            cleaned = re.sub(r"\[(?:Music|Applause|Laughter)\]", " ", cleaned, flags=re.I)
            cleaned = re.sub(r"\s+", " ", cleaned).strip()
            if not cleaned:
                continue
            low = cleaned.lower()
            if low in recent_lines:
                continue
            # Also skip if it's a prefix/suffix of the immediately previous line
            if recent_lines and (low in recent_lines[-1] or recent_lines[-1] in low):
                if len(low) <= len(recent_lines[-1]):
                    continue
            recent_lines.append(low)
            if len(recent_lines) > 4:
                recent_lines.pop(0)
            new_parts.append(cleaned)

        text = " ".join(new_parts).strip()
        if not text:
            continue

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


def upload_r2(local_path: Path, r2_key: str, content_type: str) -> None:
    cmd = [
        "wrangler", "r2", "object", "put",
        f"{BUCKET}/{r2_key}",
        "--file", str(local_path),
        "--content-type", content_type,
        "--remote",
    ]
    res = subprocess.run(cmd, shell=True)
    if res.returncode != 0:
        raise SystemExit(f"Failed to upload {r2_key} to R2")


def main() -> None:
    if not CATALOG_PATH.exists():
        raise SystemExit("public/catalog.json not found")
    catalog = json.loads(CATALOG_PATH.read_text(encoding="utf-8"))
    episodes = catalog.get("episodes", [])

    vtt_count = 0
    txt_count = 0
    total_eps = 0
    shard_paths: list[Path] = []
    shard_idx = 0
    cur_bytes = 0
    cur_path = WORK_DIR / f".search_chunks_{shard_idx}.ndjson"
    cur_file = cur_path.open("w", encoding="utf-8")
    shard_paths.append(cur_path)

    try:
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
                line = json.dumps(rec, separators=(",", ":"), ensure_ascii=False) + "\n"
                line_bytes = len(line.encode("utf-8"))
                if cur_bytes > 0 and cur_bytes + line_bytes > MAX_SHARD_BYTES:
                    cur_file.close()
                    shard_idx += 1
                    cur_bytes = 0
                    cur_path = WORK_DIR / f".search_chunks_{shard_idx}.ndjson"
                    cur_file = cur_path.open("w", encoding="utf-8")
                    shard_paths.append(cur_path)
                cur_file.write(line)
                cur_bytes += line_bytes
                total_eps += 1
    finally:
        cur_file.close()

    total_mb = sum(p.stat().st_size for p in shard_paths) / (1024 * 1024)
    print(f"Built {len(shard_paths)} deduplicated NDJSON shard(s): {total_eps} episodes ({vtt_count} VTT, {txt_count} TXT) -> {total_mb:.2f} MB total")

    shard_keys = []
    for i, p in enumerate(shard_paths):
        key = f"index/search_chunks_{i}.ndjson"
        print(f"Uploading {key} ({p.stat().st_size / (1024 * 1024):.2f} MB)...")
        upload_r2(p, key, "application/x-ndjson; charset=utf-8")
        shard_keys.append(key)

    manifest_path = WORK_DIR / ".search_manifest.json"
    manifest_path.write_text(
        json.dumps({"shards": shard_keys, "episodes": total_eps}, indent=2),
        encoding="utf-8",
    )
    upload_r2(manifest_path, "index/search_manifest.json", "application/json; charset=utf-8")
    print(f"Uploaded index/search_manifest.json ({len(shard_keys)} shards) to R2!")


if __name__ == "__main__":
    main()
