r"""Build public/catalog.json from G:\My Drive\02_Media\Russ Martin Show\episodes_catalog.json."""
import json
import re
import time
from pathlib import Path

ARCHIVE_DIR = Path(r"G:\My Drive\02_Media\Russ Martin Show")
SOURCE_CATALOG = ARCHIVE_DIR / "episodes_catalog.json"
CAPTIONS_DIR = ARCHIVE_DIR / "captions"
OUT_CATALOG = Path(__file__).resolve().parent / "public" / "catalog.json"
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


def main() -> None:
    if not SOURCE_CATALOG.exists():
        raise SystemExit(f"Source catalog not found: {SOURCE_CATALOG}")

    raw = json.loads(SOURCE_CATALOG.read_text(encoding="utf-8"))
    ep_map = raw.get("episodes", {})
    episodes_list = []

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

        # Uniform display title: YYYY-MM-DD — Subtitle (or uniform Off-Air Broadcast label)
        clean_sub = subtitle if subtitle else "Full Off-Air Broadcast"
        uniform_title = f"{air_date} — {clean_sub}" if air_date else clean_sub

        episodes_list.append(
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
                "has_vtt": has_vtt,
            }
        )

    episodes_list.sort(key=lambda e: (e["air_date"] or "9999-99-99", e["id"]))
    payload = {
        "audio_base_url": AUDIO_BASE_URL,
        "updated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "count": len(episodes_list),
        "episodes": episodes_list,
    }
    OUT_CATALOG.parent.mkdir(parents=True, exist_ok=True)
    OUT_CATALOG.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    with_notes = sum(1 for e in episodes_list if e["has_ai_notes"])
    print(f"Built {OUT_CATALOG} with {len(episodes_list)} uniform episodes ({with_notes} with AI show notes).")


if __name__ == "__main__":
    main()
