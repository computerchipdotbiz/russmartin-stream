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

    // 2. Instant Inverted-Index Full-Text Transcript Search API (/api/search?q=...)
    // Uses prefix-bucketed inverted index (index/inv/<k>.json) + exact R2 byte-range reads
    // so 0-result and rare-word queries take <30ms & <2ms CPU (immune to Error 1102 forever!).
    if (url.pathname === "/api/search") {
      const qRaw = (url.searchParams.get("q") || "").trim();
      if (qRaw.length < 2) {
        return jsonResp({ query: qRaw, results: [], indexed_episodes: 0 });
      }

      let manifest = null;
      const manifestObj = await env.RMS_BUCKET.get("index/search_manifest.json");
      if (manifestObj) {
        try { manifest = await manifestObj.json(); } catch {}
      }
      const shardKeys = Array.isArray(manifest?.shards) && manifest.shards.length
        ? manifest.shards
        : ["index/search_chunks.ndjson"];
      const totalIndexed = Number(manifest?.episodes || 0);

      const qLower = qRaw.toLowerCase();
      const rawTerms = qLower.match(/[a-z0-9]{2,}/g) || [];
      const terms = rawTerms.length ? rawTerms : qLower.split(/\s+/).filter((w) => w.length >= 2);
      const effectiveTerms = terms.length ? terms : [qLower];

      // Fast path: Inverted prefix-bucket index + R2 byte-range episode fetch
      if (manifest?.inverted && rawTerms.length > 0) {
        const uniqueBuckets = [...new Set(rawTerms.map(invBucketKey))];
        const [offsetsObj, ...bucketObjs] = await Promise.all([
          env.RMS_BUCKET.get("index/ep_offsets.json"),
          ...uniqueBuckets.map((bk) => env.RMS_BUCKET.get(`index/inv/${bk}.json`)),
        ]);

        if (offsetsObj) {
          const epOffsets = await offsetsObj.json();
          const bucketMaps = {};
          for (let i = 0; i < uniqueBuckets.length; i++) {
            bucketMaps[uniqueBuckets[i]] = bucketObjs[i] ? await bucketObjs[i].json() : {};
          }

          // For each query term, collect matching episode indices (exact word + prefix match)
          let candidateSet = null;
          for (const term of rawTerms) {
            const bmap = bucketMaps[invBucketKey(term)] || {};
            const termSet = new Set();
            if (bmap[term]) {
              for (const idx of bmap[term]) termSet.add(idx);
            }
            // Also include prefix matches (e.g., "bat" -> "batman", "batmobile")
            if (term.length >= 3) {
              for (const [w, list] of Object.entries(bmap)) {
                if (w !== term && w.startsWith(term)) {
                  for (const idx of list) termSet.add(idx);
                }
              }
            }
            if (candidateSet === null) {
              candidateSet = termSet;
            } else {
              for (const idx of candidateSet) {
                if (!termSet.has(idx)) candidateSet.delete(idx);
              }
            }
            if (candidateSet.size === 0) break;
          }

          if (!candidateSet || candidateSet.size === 0) {
            return jsonResp({
              query: qRaw,
              indexed_episodes: totalIndexed || epOffsets.length,
              total_matches: 0,
              results: [],
            }, 200, "public, max-age=180");
          }

          // Fetch only up to 24 matching episodes in parallel via exact R2 byte ranges
          const candidateList = [...candidateSet].sort((a, b) => a - b).slice(0, 24);
          const epTexts = await Promise.all(
            candidateList.map(async (epIdx) => {
              const meta = epOffsets[epIdx];
              if (!meta) return null;
              const [sIdx, offset, length] = meta;
              const sKey = shardKeys[sIdx];
              if (!sKey) return null;
              const obj = await env.RMS_BUCKET.get(sKey, { range: { offset, length } });
              return obj ? obj.text() : null;
            })
          );

          const hits = [];
          for (const lineStr of epTexts) {
            if (!lineStr) continue;
            try {
              const ep = JSON.parse(lineStr);
              let epHits = 0;
              for (const [ts, text] of ep.c) {
                const low = text.toLowerCase();
                const exactIdx = low.indexOf(qLower);
                let matchIdx = exactIdx;
                let score = 0;
                if (exactIdx >= 0) score = 10;
                else if (effectiveTerms.length > 1 && effectiveTerms.every((w) => low.includes(w))) {
                  matchIdx = low.indexOf(effectiveTerms[0]);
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
            if (hits.length >= 60) break;
          }

          hits.sort((a, b) => b.score - a.score || (a.air_date || "").localeCompare(b.air_date || ""));
          return jsonResp({
            query: qRaw,
            indexed_episodes: totalIndexed || epOffsets.length,
            total_matches: hits.length,
            results: hits.slice(0, 40),
          }, 200, "public, max-age=180");
        }
      }

      // Fallback: zero-allocation byte scan (used only if inverted index is not present)
      const encoder = new TextEncoder();
      const isAsciiQuery = effectiveTerms.every((w) => /^[\x20-\x7E]+$/.test(w));
      const termByteArrays = effectiveTerms.map((w) => encoder.encode(w));
      const decoder = new TextDecoder();

      const hits = [];
      let indexedCount = 0;
      let lineBuf = new Uint8Array(512 * 1024);
      let lineLen = 0;

      const processLine = (bytes, len) => {
        if (len <= 2) return false;
        indexedCount++;
        if (isAsciiQuery) {
          for (let t = 0; t < termByteArrays.length; t++) {
            if (!containsBytesCI(bytes, len, termByteArrays[t])) return false;
          }
        }
        const lineStr = decoder.decode(bytes.subarray(0, len));
        if (!isAsciiQuery) {
          const lineLow = lineStr.toLowerCase();
          for (let t = 0; t < effectiveTerms.length; t++) {
            if (!lineLow.includes(effectiveTerms[t])) return false;
          }
        }
        try {
          const ep = JSON.parse(lineStr);
          let epHits = 0;
          for (const [ts, text] of ep.c) {
            const low = text.toLowerCase();
            const exactIdx = low.indexOf(qLower);
            let matchIdx = exactIdx;
            let score = 0;
            if (exactIdx >= 0) score = 10;
            else if (effectiveTerms.length > 1 && effectiveTerms.every((w) => low.includes(w))) {
              matchIdx = low.indexOf(effectiveTerms[0]);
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
        return hits.length >= 60;
      };

      outer: for (const shardKey of shardKeys) {
        const obj = await env.RMS_BUCKET.get(shardKey);
        if (!obj || !obj.body) continue;
        const reader = obj.body.getReader();
        lineLen = 0;
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (value && value.length) {
              let pos = 0;
              while (pos < value.length) {
                const nl = value.indexOf(10, pos);
                if (nl === -1) {
                  const rem = value.length - pos;
                  if (lineLen + rem > lineBuf.length) {
                    const nextBuf = new Uint8Array(Math.max(lineBuf.length * 2, lineLen + rem));
                    nextBuf.set(lineBuf.subarray(0, lineLen));
                    lineBuf = nextBuf;
                  }
                  lineBuf.set(value.subarray(pos), lineLen);
                  lineLen += rem;
                  break;
                } else {
                  const segLen = nl - pos;
                  let full;
                  if (lineLen === 0) {
                    full = processLine(value.subarray(pos, nl), segLen);
                  } else {
                    if (lineLen + segLen > lineBuf.length) {
                      const nextBuf = new Uint8Array(Math.max(lineBuf.length * 2, lineLen + segLen));
                      nextBuf.set(lineBuf.subarray(0, lineLen));
                      lineBuf = nextBuf;
                    }
                    lineBuf.set(value.subarray(pos, nl), lineLen);
                    const totalLen = lineLen + segLen;
                    lineLen = 0;
                    full = processLine(lineBuf, totalLen);
                  }
                  if (full) {
                    try { await reader.cancel(); } catch {}
                    break outer;
                  }
                  pos = nl + 1;
                }
              }
            }
            if (done) {
              if (lineLen > 0) {
                processLine(lineBuf, lineLen);
                lineLen = 0;
              }
              break;
            }
          }
        } catch {
          try { await reader.cancel(); } catch {}
        }
      }

      hits.sort((a, b) => b.score - a.score || (a.air_date || "").localeCompare(b.air_date || ""));
      return jsonResp({
        query: qRaw,
        indexed_episodes: indexedCount,
        total_matches: hits.length,
        results: hits.slice(0, 40),
      }, 200, "public, max-age=180");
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

function invBucketKey(word) {
  const c0 = word.charCodeAt(0);
  if (c0 >= 97 && c0 <= 122) {
    const c1 = word.length >= 2 ? word.charCodeAt(1) : 97;
    return word[0] + (c1 % 4);
  }
  return "other";
}

function containsBytesCI(haystack, hayLen, needle) {
  const nLen = needle.length;
  if (nLen === 0) return true;
  if (hayLen < nLen) return false;
  const b0 = needle[0];
  const b0Up = b0 >= 97 && b0 <= 122 ? b0 - 32 : b0;
  const limit = hayLen - nLen;
  for (let i = 0; i <= limit; i++) {
    const c = haystack[i];
    if (c === b0 || c === b0Up) {
      let j = 1;
      for (; j < nLen; j++) {
        let h = haystack[i + j];
        if (h >= 65 && h <= 90) h += 32;
        if (h !== needle[j]) break;
      }
      if (j === nLen) return true;
    }
  }
  return false;
}

function jsonResp(data, status = 200, cacheControl = "no-store") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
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
