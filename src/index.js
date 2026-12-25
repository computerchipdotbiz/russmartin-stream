export default {
  async fetch(request, env) {
    const url = new URL(request.url);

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

        // Merge with existing KV state by newest per-episode updated timestamp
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
