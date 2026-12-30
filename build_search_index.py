r"""Build deduplicated NDJSON search shards + prefix-bucket inverted index for instant Workers search."""
import json
import re
import subprocess
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

# Auto-detect Google Drive mount (DigitalArthas = Z:\My Drive, Laptop = G:\My Drive)
_Z_DIR = Path(r"Z:\My Drive\02_Media\Russ Martin Show")
_G_DIR = Path(r"G:\My Drive\02_Media\Russ Martin Show")
ARCHIVE_DIR = _Z_DIR if _Z_DIR.exists() else _G_DIR
CAPTIONS_DIR = ARCHIVE_DIR / "captions"
TRANSCRIPTS_DIR = ARCHIVE_DIR / "transcripts"
CATALOG_PATH = Path(__file__).resolve().parent / "public" / "catalog.json"
WORK_DIR = Path(__file__).resolve().parent
INV_DIR = WORK_DIR / ".search_inv"
BUCKET = "rms-archive"
MAX_SHARD_BYTES = 120 * 1024 * 1024  # 120 MB uncompressed per shard
WORD_RE = re.compile(r"[a-z0-9]{2,}")


def inv_bucket_key(word: str) -> str:
    c0 = ord(word[0])
    if 97 <= c0 <= 122:
        c1 = ord(word[1]) if len(word) >= 2 else 97
        return f"{word[0]}{c1 % 4}"
    return "other"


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


def upload_r2(local_path: Path, r2_key: str, content_type: str) -> str:
    cmd = [
        "wrangler", "r2", "object", "put",
        f"{BUCKET}/{r2_key}",
        "--file", str(local_path),
        "--content-type", content_type,
        "--remote",
    ]
    res = subprocess.run(cmd, shell=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"Failed to upload {r2_key}: {res.stderr.strip()}")
    return r2_key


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
    cur_file = cur_path.open("wb")
    shard_paths.append(cur_path)

    # ep_offsets[ep_idx] = [shard_idx, byte_offset, byte_len]
    ep_offsets: list[list[int]] = []
    # buckets[bucket_key][word] = [ep_idx, ...]
    buckets: dict[str, dict[str, list[int]]] = defaultdict(lambda: defaultdict(list))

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
                line_bytes = (json.dumps(rec, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")
                if cur_bytes > 0 and cur_bytes + len(line_bytes) > MAX_SHARD_BYTES:
                    cur_file.close()
                    shard_idx += 1
                    cur_bytes = 0
                    cur_path = WORK_DIR / f".search_chunks_{shard_idx}.ndjson"
                    cur_file = cur_path.open("wb")
                    shard_paths.append(cur_path)

                ep_idx = total_eps
                ep_offsets.append([shard_idx, cur_bytes, len(line_bytes) - 1])  # exclude trailing \n
                cur_file.write(line_bytes)
                cur_bytes += len(line_bytes)
                total_eps += 1

                # Index unique words in this episode (title + chunks)
                seen_words = set(WORD_RE.findall((ep.get("title", "") + " " + " ".join(c[1] for c in chunks)).lower()))
                for w in seen_words:
                    if len(w) > 32:
                        continue
                    buckets[inv_bucket_key(w)][w].append(ep_idx)
    finally:
        cur_file.close()

    total_mb = sum(p.stat().st_size for p in shard_paths) / (1024 * 1024)
    print(f"Built {len(shard_paths)} NDJSON shard(s): {total_eps} episodes ({vtt_count} VTT, {txt_count} TXT) -> {total_mb:.2f} MB")

    # Write ep_offsets.json and inverted index buckets
    INV_DIR.mkdir(parents=True, exist_ok=True)
    offsets_path = WORK_DIR / ".search_ep_offsets.json"
    offsets_path.write_text(json.dumps(ep_offsets, separators=(",", ":")), encoding="utf-8")

    inv_files: list[tuple[Path, str]] = []
    inv_bytes = 0
    for bkey, word_map in sorted(buckets.items()):
        p = INV_DIR / f"{bkey}.json"
        raw = json.dumps(word_map, separators=(",", ":"), ensure_ascii=False)
        p.write_text(raw, encoding="utf-8")
        inv_bytes += len(raw.encode("utf-8"))
        inv_files.append((p, f"index/inv/{bkey}.json"))
    print(f"Built {len(inv_files)} inverted index buckets ({inv_bytes / (1024 * 1024):.2f} MB total) + ep_offsets.json ({offsets_path.stat().st_size / 1024:.1f} KB)")

    # Upload shards sequentially (large files)
    shard_keys = []
    for i, p in enumerate(shard_paths):
        key = f"index/search_chunks_{i}.ndjson"
        print(f"Uploading {key} ({p.stat().st_size / (1024 * 1024):.2f} MB)...")
        upload_r2(p, key, "application/x-ndjson; charset=utf-8")
        shard_keys.append(key)

    # Upload ep_offsets.json + all inverted buckets in parallel
    print(f"Uploading {len(inv_files) + 1} inverted index files to R2 (8 parallel workers)...")
    tasks = [(offsets_path, "index/ep_offsets.json", "application/json; charset=utf-8")] + [
        (p, key, "application/json; charset=utf-8") for p, key in inv_files
    ]
    done = 0
    with ThreadPoolExecutor(max_workers=8) as pool:
        futs = [pool.submit(upload_r2, p, k, ct) for p, k, ct in tasks]
        for fut in as_completed(futs):
            fut.result()
            done += 1
            if done % 25 == 0 or done == len(tasks):
                print(f"  Uploaded {done}/{len(tasks)} index files...")

    manifest_path = WORK_DIR / ".search_manifest.json"
    manifest_path.write_text(
        json.dumps({"shards": shard_keys, "episodes": total_eps, "inverted": True}, indent=2),
        encoding="utf-8",
    )
    upload_r2(manifest_path, "index/search_manifest.json", "application/json; charset=utf-8")
    print(f"Uploaded index/search_manifest.json ({len(shard_keys)} shards, inverted=True) to R2!")


if __name__ == "__main__":
    main()
