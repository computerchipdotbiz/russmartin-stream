r"""Build public/catalog.json from G:\My Drive\02_Media\Russ Martin Show\episodes_catalog.json
with automatic duplicate-upload removal and exact MP3 duration probing."""
import json
import re
import time
from pathlib import Path
from mutagen.mp3 import MP3

ARCHIVE_DIR = Path(r"G:\My Drive\02_Media\Russ Martin Show")
SOURCE_CATALOG = ARCHIVE_DIR / "episodes_catalog.json"
CAPTIONS_DIR = ARCHIVE_DIR / "captions"
OUT_CATALOG = Path(__file__).resolve().parent / "public" / "catalog.json"
DUR_CACHE_FILE = Path(__file__).resolve().parent / ".duration_cache.json"
AUDIO_BASE_URL = "https://russmartin.stream/media"


def parse_air_date(text: str) -> str:
    m = re.search(r"\b((?:199|20[0-2])\d)[\s\-/](\d{1,2})[\s\-/](\d{1,2})\b", text)
    if m:
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if 1 <= mo <= 12 and 1 <= d <= 31:
            return f"{y:04d}-{mo:02d}-{d:02d}"
    m = re.search(r"\b(\d{1,2})[\s\-/](\d{1,2})[\s\-/]((?:199|20[0-2])\d)\b", text)
    if m:
        mo, d, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if 1 <= mo <= 12 and 1 <= d <= 31:
            return f"{y:04d}-{mo:02d}-{d:02d}"
    return ""


def fmt_dur(sec: int) -> str:
    if not sec or sec <= 0:
        return ""
    h, rem = divmod(int(sec), 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}" if h > 0 else f"{m}:{s:02d}"


def load_dur_cache() -> dict:
    if DUR_CACHE_FILE.exists():
        try:
            return json.loads(DUR_CACHE_FILE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {}


def main() -> None:
    if not SOURCE_CATALOG.exists():
        raise SystemExit(f"Source catalog not found: {SOURCE_CATALOG}")

    raw = json.loads(SOURCE_CATALOG.read_text(encoding="utf-8"))
    ep_map = raw.get("episodes", {})
    dur_cache = load_dur_cache()
    dur_dirty = False
    raw_list = []

    for vid, ep in ep_map.items():
        filename = ep.get("filename", "")
        if not filename:
            continue
        orig_title = (ep.get("original_title") or filename).strip()
        air_date = (ep.get("air_date") or "").strip() or parse_air_date(orig_title)
        subtitle = (ep.get("subtitle") or "").strip()
        summary = (ep.get("summary") or "").strip()
        topics = ep.get("topics") or []
        has_vtt = (CAPTIONS_DIR / f"{vid}.vtt").exists()

        dur_sec = dur_cache.get(filename)
        if dur_sec is None:
            mp3_path = ARCHIVE_DIR / filename
            if mp3_path.exists():
                try:
                    dur_sec = int(round(MP3(str(mp3_path)).info.length))
                    dur_cache[filename] = dur_sec
                    dur_dirty = True
                except Exception:
                    dur_sec = 0
            else:
                dur_sec = 0

        clean_sub = subtitle if subtitle else "Full Off-Air Broadcast"
        uniform_title = f"{air_date} — {clean_sub}" if air_date else clean_sub

        raw_list.append(
            {
                "id": vid,
                "air_date": air_date,
                "original_title": f"The Russ Martin Show {air_date}" if air_date else orig_title,
                "title": uniform_title,
                "subtitle": clean_sub,
                "has_ai_notes": bool(summary),
                "summary": summary,
                "topics": topics,
                "filename": filename,
                "size_mb": ep.get("size_mb", 0),
                "duration_sec": dur_sec or 0,
                "duration_str": fmt_dur(dur_sec or 0),
                "has_vtt": has_vtt,
            }
        )

    if dur_dirty:
        DUR_CACHE_FILE.write_text(json.dumps(dur_cache, indent=2), encoding="utf-8")

    # Deduplicate exact same-date duplicate YouTube uploads (within 2 MB of each other)
    by_date: dict[str, list[dict]] = {}
    no_date: list[dict] = []
    for item in raw_list:
        if item["air_date"]:
            by_date.setdefault(item["air_date"], []).append(item)
        else:
            no_date.append(item)

    deduped: list[dict] = []
    removed_dupes = 0
    for date_key, group in sorted(by_date.items()):
        if len(group) == 1:
            deduped.append(group[0])
            continue
        # Sort best first: has_vtt, has_ai_notes, longest summary
        group.sort(key=lambda x: (x["has_vtt"], x["has_ai_notes"], len(x["summary"])), reverse=True)
        kept = []
        for cand in group:
            is_dup = any(abs((cand["size_mb"] or 0) - (k["size_mb"] or 0)) <= 2.0 for k in kept)
            if is_dup:
                removed_dupes += 1
            else:
                kept.append(cand)
        if len(kept) > 1:
            kept.sort(key=lambda x: x["filename"])
            for idx, k in enumerate(kept, 1):
                k["subtitle"] = f"{k['subtitle']} (Part {idx})"
                k["title"] = f"{k['air_date']} — {k['subtitle']}"
        deduped.extend(kept)

    deduped.extend(no_date)
    deduped.sort(key=lambda e: (e["air_date"] or "9999-99-99", e["id"]))

    payload = {
        "audio_base_url": AUDIO_BASE_URL,
        "updated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "count": len(deduped),
        "episodes": deduped,
    }
    OUT_CATALOG.parent.mkdir(parents=True, exist_ok=True)
    OUT_CATALOG.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    with_notes = sum(1 for e in deduped if e["has_ai_notes"])
    print(
        f"Built {OUT_CATALOG} with {len(deduped)} clean episodes "
        f"({with_notes} AI-summarized, {removed_dupes} exact duplicate uploads removed)."
    )


if __name__ == "__main__":
    main()
