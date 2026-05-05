import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const WEB_ROOT = path.join(__dirname, "web");
const PORT = Number(process.env.PORT || 8787);
const OVERPASS_URLS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.openstreetmap.ru/api/interpreter",
];

// Best-effort in-memory cache to keep the app usable when Overpass is flaky.
// Keyed by rounded bbox.
const OSM_CACHE = new Map(); // key -> { tsMs, json }
const OSM_CACHE_TTL_MS = 10 * 60 * 1000;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function safeJoin(root, reqPath) {
  const cleaned = reqPath.split("?")[0].split("#")[0];
  const decoded = decodeURIComponent(cleaned);
  const normalized = path.normalize(decoded).replace(/^(\.\.(\/|\\|$))+/, "");
  return path.join(root, normalized);
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(obj));
}

function parseUrl(reqUrl) {
  try {
    return new URL(reqUrl || "/", `http://localhost:${PORT}`);
  } catch {
    return new URL("/", `http://localhost:${PORT}`);
  }
}

function overpassQuery(lat, lon, radiusM) {
  // Convert radius to bbox degrees (approx)
  const r = radiusM;
  const dLat = r / 111_320;
  const dLon = r / (111_320 * Math.cos((lat * Math.PI) / 180));
  const s = lat - dLat;
  const w = lon - dLon;
  const n = lat + dLat;
  const e = lon + dLon;

  return `
    [out:json][timeout:25];
    (
      node["amenity"="parking"](${s},${w},${n},${e});
      way["amenity"="parking"](${s},${w},${n},${e});
      relation["amenity"="parking"](${s},${w},${n},${e});
    );
    out center tags;
  `.trim();
}

function overpassQueryBBox(s, w, n, e) {
  return `
    [out:json][timeout:25];
    (
      /* nodes only for speed/stability */
      node["amenity"="parking"](${s},${w},${n},${e});
    );
    out tags;
  `.trim();
}

async function fetchOverpass(lat, lon, radiusM) {
  const data = overpassQuery(lat, lon, radiusM);
  const body = new URLSearchParams({ data }).toString();

  let lastErr = null;
  for (const url of OVERPASS_URLS) {
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body,
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      lastErr = e;
      continue;
    }
  }
  throw lastErr || new Error("Overpass unavailable");
}

async function fetchOverpassBBox(s, w, n, e) {
  const data = overpassQueryBBox(s, w, n, e);
  const body = new URLSearchParams({ data }).toString();

  let lastErr = null;
  for (const url of OVERPASS_URLS) {
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body,
        signal: AbortSignal.timeout(18_000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e2) {
      lastErr = e2;
      continue;
    }
  }
  throw lastErr || new Error("Overpass unavailable");
}

function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error(label || "timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

function round3(x) {
  return Math.round(x * 1000) / 1000;
}

function bboxCacheKey(s, w, n, e) {
  return `${round3(s)}|${round3(w)}|${round3(n)}|${round3(e)}`;
}

function getCachedBBox(s, w, n, e) {
  const key = bboxCacheKey(s, w, n, e);
  const v = OSM_CACHE.get(key);
  if (!v) return null;
  if (Date.now() - v.tsMs > OSM_CACHE_TTL_MS) return { ...v, stale: true };
  return { ...v, stale: false };
}

function setCachedBBox(s, w, n, e, json) {
  const key = bboxCacheKey(s, w, n, e);
  OSM_CACHE.set(key, { tsMs: Date.now(), json });
}

async function fetchNominatim(q) {
  // Nominatim usage policy: be gentle, set UA, keep results small.
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.searchParams.set("q", q);
  url.searchParams.set("format", "json");
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("limit", "6");
  url.searchParams.set("countrycodes", "it");

  const r = await fetch(url, {
    method: "GET",
    headers: {
      "User-Agent": "ParkingFinderMVP/1.0 (local prototype)",
      Accept: "application/json",
    },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return await r.json();
}

const server = http.createServer((req, res) => {
  try {
    const u = parseUrl(req.url);

    // Basic CORS preflight support
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }

    if (u.pathname === "/api/osm") {
      const s = Number(u.searchParams.get("s"));
      const w = Number(u.searchParams.get("w"));
      const n = Number(u.searchParams.get("n"));
      const e = Number(u.searchParams.get("e"));

      const lat = Number(u.searchParams.get("lat"));
      const lon = Number(u.searchParams.get("lon"));
      const radiusM = Math.max(100, Number(u.searchParams.get("radiusM") || "1500"));

      const useBBox = Number.isFinite(s) && Number.isFinite(w) && Number.isFinite(n) && Number.isFinite(e);
      const useCenter = Number.isFinite(lat) && Number.isFinite(lon);

      if (!useBBox && !useCenter) {
        sendJson(res, 400, { ok: false, error: "Invalid bbox or lat/lon" });
        return;
      }

      // Guardrail: avoid huge bbox requests (Overpass often 502s)
      if (useBBox) {
        const latSpan = Math.abs(n - s);
        const lonSpan = Math.abs(e - w);
        // Rough limit ~ city/metro scale. If user is zoomed out too much, ask them to zoom in.
        if (latSpan > 0.55 || lonSpan > 0.85) {
          sendJson(res, 400, {
            ok: false,
            error: "BBox too large",
            message: "Area troppo ampia. Zooma di più sulla città per caricare i parcheggi.",
          });
          return;
        }
      }

      // Serve cache if available, otherwise fetch.
      if (useBBox) {
        const cached = getCachedBBox(s, w, n, e);
        if (cached && !cached.stale) {
          sendJson(res, 200, { ok: true, json: cached.json, cached: true });
          return;
        }
      }

      const promise = useBBox ? fetchOverpassBBox(s, w, n, e) : fetchOverpass(lat, lon, radiusM);

      withTimeout(promise, 20_000, "Overpass timeout")
        .then((json) => {
          if (useBBox) setCachedBBox(s, w, n, e, json);
          sendJson(res, 200, { ok: true, json, cached: false });
        })
        .catch((e) => {
          // If Overpass fails, return cached stale data (or empty) with 200 so the browser fetch doesn't hard-fail.
          if (useBBox) {
            const cached = getCachedBBox(s, w, n, e);
            if (cached?.json) {
              sendJson(res, 200, {
                ok: true,
                json: cached.json,
                cached: true,
                warning: "Overpass unavailable; served cached data",
              });
              return;
            }
          }
          sendJson(res, 200, {
            ok: true,
            json: { elements: [] },
            warning: "Overpass unavailable; empty response",
            message: String(e?.message || e),
          });
        });
      return;
    }

    if (u.pathname === "/api/geocode") {
      const q = String(u.searchParams.get("q") || "").trim();
      if (!q || q.length < 3) {
        sendJson(res, 400, { ok: false, error: "Query too short" });
        return;
      }
      fetchNominatim(q)
        .then((results) => sendJson(res, 200, { ok: true, results }))
        .catch((e) =>
          sendJson(res, 502, { ok: false, error: "Geocode failed", message: String(e?.message || e) }),
        );
      return;
    }

    const urlPath = u.pathname === "/" ? "/index.html" : u.pathname || "/index.html";
    const filePath = safeJoin(WEB_ROOT, urlPath);

    if (!filePath.startsWith(WEB_ROOT)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const finalPath = stat.isDirectory() ? path.join(filePath, "index.html") : filePath;
    const ext = path.extname(finalPath).toLowerCase();
    const type = MIME[ext] || "application/octet-stream";

    const buf = fs.readFileSync(finalPath);
    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    });
    res.end(buf);
  } catch (e) {
    res.writeHead(500);
    res.end("Server error");
  }
});

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`Parking Finder MVP running on http://localhost:${PORT}`);
});

