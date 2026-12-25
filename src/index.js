export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Direct R2 streaming route with full HTTP Range support for scrubbing 3-hour MP3s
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

    // Cross-device playback sync API backed by Cloudflare KV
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

    // Serve static PWA assets for everything else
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
