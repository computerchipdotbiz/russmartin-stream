let cachedSearchIndex = null;
let cachedSearchTs = 0;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. Podcast RSS 2.0 Feed (/rss.xml or /feed.xml)
    if (url.pathname === "/rss.xml" || url.pathname === "/feed.xml") {
      try {
        const catRes = await env.ASSETS.fetch(new Request(new URL("/catalog.json", url.origin)));
        if (!catRes.ok) return new Response("Catalog unavailable", { status: 503 });
        const cat = await catRes.json();
        const eps = (cat.episodes || []).slice().sort((a, b) => (b.air_date || "").localeCompare(a.air_date || ""));
        const base = url.origin;
        const audioBase = (cat.audio_base_url || `${base}/media`).replace(/\/+$/, "");

        const itemsXml = eps.map((ep) => {
          const audioUrl = `${audioBase}/audio/${encodeURIComponent(ep.filename)}`;
          const byteLen = Math.max(1000000, Math.round((ep.size_mb || 150) * 1024 * 1024));
          const pubDate = toRfc2822(ep.air_date);
          const desc = ep.summary
            ? `${ep.summary}${ep.topics && ep.topics.length ? "\n\nTopics: " + ep.topics.join(", ") : ""}`
            : `Off-air broadcast of The Russ Martin Show (${ep.air_date || "Archive"}).`;
          const epLink = `${base}/?ep=${encodeURIComponent(ep.id)}`;
          return [
            "    <item>",
            `      <title>${xmlEsc(ep.title || ep.original_title || ep.id)}</title>`,
            `      <link>${xmlEsc(epLink)}</link>`,
            `      <guid isPermaLink="false">rms-${xmlEsc(ep.id)}</guid>`,
            `      <pubDate>${pubDate}</pubDate>`,
            `      <description>${xmlEsc(desc)}</description>`,
            `      <itunes:summary>${xmlEsc(desc)}</itunes:summary>`,
            `      <enclosure url="${xmlEsc(audioUrl)}" length="${byteLen}" type="audio/mpeg" />`,
            "    </item>",
          ].join("\n");
        }).join("\n");

        const rss = [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">',
          "  <channel>",
          "    <title>The Russ Martin Show Archive</title>",
          `    <link>${base}</link>`,
          `    <atom:link href="${base}/rss.xml" rel="self" type="application/rss+xml" />`,
          "    <language>en-us</language>",
          "    <description>Fan-preserved off-air audio archive of The Russ Martin Show (DFW 105.3 &amp; 97.1 The Eagle), complete with AI show notes and searchable transcripts.</description>",
          "    <itunes:author>The Russ Martin Show</itunes:author>",
          "    <itunes:explicit>true</itunes:explicit>",
          `    <itunes:image href="${base}/russ-art.jpg" />`,
          `    <image><url>${base}/russ-art.jpg</url><title>The Russ Martin Show Archive</title><link>${base}</link></image>`,
          itemsXml,
          "  </channel>",
          "</rss>",
        ].join("\n");

        return new Response(rss, {
          status: 200,
          headers: {
            "Content-Type": "application/rss+xml; charset=utf-8",
            "Cache-Control": "public, max-age=1800",
          },
        });
      } catch (err) {
        return new Response("Failed to build RSS feed", { status: 500 });
      }
    }

    // 2. Streaming Full-Text Transcript Search API (/api/search?q=...) — constant low RAM!
    if (url.pathname === "/api/search") {
      const qRaw = (url.searchParams.get("q") || "").trim();
      if (qRaw.length < 2) {
        return jsonResp({ query: qRaw, results: [], indexed_episodes: 0 });
      }

      let shardKeys = [];
      const manifestObj = await env.RMS_BUCKET.get("index/search_manifest.json");
      if (manifestObj) {
        try {
          const manifest = await manifestObj.json();
          if (Array.isArray(manifest.shards)) shardKeys = manifest.shards;
        } catch {}
      }
      if (!shardKeys.length) {
        shardKeys = ["index/search_chunks.ndjson"];
      }

      const qLower = qRaw.toLowerCase();
      const terms = qLower.split(/\s+/).filter((w) => w.length >= 2);
      const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const termRegexes = terms.map((w) => new RegExp(escRe(w), "i"));
      const hits = [];
      let indexedCount = 0;
      const decoder = new TextDecoder();

      outer: for (const shardKey of shardKeys) {
        const obj = await env.RMS_BUCKET.get(shardKey);
        if (!obj || !obj.body) continue;
        const reader = obj.body.getReader();
        let buf = "";

        while (true) {
          const { value, done } = await reader.read();
          if (value) buf += decoder.decode(value, { stream: true });
          let startIdx = 0;
          let nlIdx;
          while ((nlIdx = buf.indexOf("\n", startIdx)) >= 0) {
            const line = buf.slice(startIdx, nlIdx);
            startIdx = nlIdx + 1;
            if (!line) continue;
            indexedCount++;
            // Fast regex pre-check on raw line (no 140MB toLowerCase allocation!)
            let allMatch = true;
            for (let i = 0; i < termRegexes.length; i++) {
              if (!termRegexes[i].test(line)) { allMatch = false; break; }
            }
            if (!allMatch) continue;
            try {
              const ep = JSON.parse(line);
              let epHits = 0;
              for (const [ts, text] of ep.c) {
                const low = text.toLowerCase();
                const exactIdx = low.indexOf(qLower);
                let matchIdx = exactIdx;
                let score = 0;
                if (exactIdx >= 0) score = 10;
                else if (terms.length > 1 && terms.every((w) => low.includes(w))) {
                  matchIdx = low.indexOf(terms[0]);
                  score = 5;
                } else continue;

                const start = Math.max(0, matchIdx - 70);
                const end = Math.min(text.length, matchIdx + qRaw.length + 110);
                const snippet = (start > 0 ? "…" : "") + text.slice(start, end).trim() + (end < text.length ? "…" : "");
                hits.push({ id: ep.id, air_date: ep.d, title: ep.t, t: ts, snippet, score });
                epHits++;
                if (epHits >= 3 || hits.length >= 60) break;
              }
            } catch {}
            if (hits.length >= 60) {
              try { await reader.cancel(); } catch {}
              break outer;
            }
          }
          buf = startIdx > 0 ? buf.slice(startIdx) : buf;
          if (done) break;
        }
      }

      hits.sort((a, b) => b.score - a.score || (a.air_date || "").localeCompare(b.air_date || ""));
      return jsonResp({
        query: qRaw,
        indexed_episodes: indexedCount,
        total_matches: hits.length,
        results: hits.slice(0, 40),
      });
    }

    // 3. Direct R2 streaming route with full HTTP Range support for scrubbing 3-hour MP3s
    if (url.pathname.startsWith("/media/")) {
      const key = decodeURIComponent(url.pathname.slice("/media/".length));
      if (!key) return new Response("Not found", { status: 404 });

      const rangeHeader = request.headers.get("range");
      let obj;

      if (rangeHeader) {
        const head = await env.RMS_BUCKET.head(key);
        if (!head) return new Response("Episode not uploaded yet", { status: 404 });
        const size = head.size;
        const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (!m) {
          return new Response("Invalid Range", { status: 416, headers: { "Content-Range": `bytes */${size}` } });
        }
        let start = m[1] ? parseInt(m[1], 10) : 0;
        let end = m[2] ? parseInt(m[2], 10) : size - 1;
        if (!m[1] && m[2]) {
          start = Math.max(0, size - parseInt(m[2], 10));
          end = size - 1;
        }
        if (start >= size || end >= size || start > end) {
          return new Response("Range Not Satisfiable", { status: 416, headers: { "Content-Range": `bytes */${size}` } });
        }
        const length = end - start + 1;
        obj = await env.RMS_BUCKET.get(key, { range: { offset: start, length } });
        if (!obj) return new Response("Not found", { status: 404 });

        const headers = new Headers();
        obj.writeHttpMetadata(headers);
        headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
        headers.set("Content-Length", String(length));
        headers.set("Accept-Ranges", "bytes");
        headers.set("Cache-Control", "public, max-age=31536000, immutable");
        if (!headers.get("Content-Type")) {
          headers.set("Content-Type", key.endsWith(".vtt") ? "text/vtt; charset=utf-8" : "audio/mpeg");
        }
        return new Response(request.method === "HEAD" ? null : obj.body, { status: 206, headers });
      }

      obj = request.method === "HEAD"
        ? await env.RMS_BUCKET.head(key)
        : await env.RMS_BUCKET.get(key);
      if (!obj) return new Response("Episode not uploaded yet", { status: 404 });

      const headers = new Headers();
      obj.writeHttpMetadata(headers);
      headers.set("Content-Length", String(obj.size));
      headers.set("Accept-Ranges", "bytes");
      headers.set("Cache-Control", "public, max-age=31536000, immutable");
      if (!headers.get("Content-Type")) {
        headers.set("Content-Type", key.endsWith(".vtt") ? "text/vtt; charset=utf-8" : "audio/mpeg");
      }
      return new Response(request.method === "HEAD" ? null : obj.body, { status: 200, headers });
    }

    // 4. Cross-device playback sync API backed by Cloudflare KV
    if (url.pathname.startsWith("/api/sync/")) {
      const rawCode = decodeURIComponent(url.pathname.slice("/api/sync/".length)).trim().toUpperCase();
      const code = rawCode.replace(/[^A-Z0-9_-]/g, "").slice(0, 32);

      if (!code || code.length < 3) {
        return jsonResp({ error: "Sync code must be at least 3 characters (letters/numbers)." }, 400);
      }

      const kvKey = `sync:${code}`;

      if (request.method === "GET") {
        const stored = await env.RMS_SYNC.get(kvKey, "json");
        return jsonResp(stored || { progress: {}, lastEpisodeId: null, speedIdx: 0, updatedAt: 0 });
      }

      if (request.method === "POST") {
        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResp({ error: "Invalid JSON body" }, 400);
        }

        const existing = (await env.RMS_SYNC.get(kvKey, "json")) || { progress: {} };
        const mergedProgress = { ...(existing.progress || {}) };
        const incomingProgress = body.progress || {};

        for (const [epId, entry] of Object.entries(incomingProgress)) {
          const prev = mergedProgress[epId];
          if (!prev || (entry?.updated || 0) >= (prev?.updated || 0)) {
            mergedProgress[epId] = {
              time: Number(entry?.time || 0),
              duration: Number(entry?.duration || 0),
              completed: Boolean(entry?.completed),
              updated: Number(entry?.updated || Date.now()),
            };
          }
        }

        const payload = {
          progress: mergedProgress,
          lastEpisodeId: body.lastEpisodeId || existing.lastEpisodeId || null,
          speedIdx: typeof body.speedIdx === "number" ? body.speedIdx : (existing.speedIdx || 0),
          updatedAt: Date.now(),
        };

        await env.RMS_SYNC.put(kvKey, JSON.stringify(payload));
        return jsonResp({ ok: true, ...payload });
      }

      return jsonResp({ error: "Method not allowed" }, 405);
    }

    // 5. Serve static PWA assets for everything else
    return env.ASSETS.fetch(request);
  },
};

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function xmlEsc(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function toRfc2822(dateStr) {
  if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const d = new Date(`${dateStr}T21:00:00Z`);
    if (!isNaN(d.getTime())) return d.toUTCString();
  }
  return new Date("2004-01-01T21:00:00Z").toUTCString();
}
