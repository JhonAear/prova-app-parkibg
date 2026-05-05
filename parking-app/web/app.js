const LOCAL_OSM_API = "/api/osm";
const LOCAL_GEOCODE_API = "/api/geocode";

const FEE_LABEL = {
  free: "Gratis",
  paid: "A pagamento",
  variable: "Variabile",
  unknown: "Costo sconosciuto",
};

function $(id) {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el;
}

function setStatus(msg) {
  $("status").textContent = msg || "";
}

function setError(msg) {
  const box = $("errorBox");
  const text = String(msg || "").trim();
  if (!text) {
    box.style.display = "none";
    box.textContent = "";
    return;
  }
  box.style.display = "block";
  box.textContent = text;
}

function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function haversineMeters(a, b) {
  const R = 6371e3;
  const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

function feeFromOsmTags(tags = {}) {
  const fee = String(tags.fee || "").toLowerCase();
  if (fee === "yes") return "paid";
  if (fee === "no") return "free";
  const fee2 = String(tags["parking:fee"] || "").toLowerCase();
  if (fee2 === "yes") return "paid";
  if (fee2 === "no") return "free";
  if (String(tags["fee:conditional"] || "").trim()) return "variable";
  return "unknown";
}

function toParking(el) {
  const tags = el.tags || {};
  const name = String(tags.name || "").trim();
  const fee = feeFromOsmTags(tags);
  const cap = String(tags.capacity || "").trim();
  const pieces = [];
  pieces.push(FEE_LABEL[fee] || FEE_LABEL.unknown);
  if (cap) pieces.push(`capienza: ${cap}`);

  return {
    id: `osm:${el.type}/${el.id}`,
    lat: el.lat,
    lon: el.lon,
    fee,
    title: name || "Parcheggio",
    meta: pieces.join(" • "),
  };
}

// --- Map ---
const map = new maplibregl.Map({
  container: "map",
  style: {
    version: 8,
    sources: {
      osm: {
        type: "raster",
        tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
        tileSize: 256,
        attribution: "© OpenStreetMap contributors",
      },
    },
    layers: [{ id: "osm", type: "raster", source: "osm" }],
  },
  center: [12.5674, 41.8719],
  zoom: 5.4,
});
map.addControl(new maplibregl.NavigationControl(), "top-right");

let selected = { lat: 41.8719, lon: 12.5674 };
const selectedMarker = new maplibregl.Marker({ color: "#2563eb" })
  .setLngLat([selected.lon, selected.lat])
  .addTo(map);

const SRC = "parking";
const L_CLUST = "parking-clusters";
const L_COUNT = "parking-count";
const L_POINTS = "parking-points";

let parkings = [];

function ensureLayers() {
  if (!map.isStyleLoaded()) return;
  if (map.getSource(SRC)) return;

  map.addSource(SRC, {
    type: "geojson",
    data: { type: "FeatureCollection", features: [] },
    cluster: true,
    clusterRadius: 48,
    clusterMaxZoom: 14,
  });

  map.addLayer({
    id: L_CLUST,
    type: "circle",
    source: SRC,
    filter: ["has", "point_count"],
    paint: {
      "circle-color": "rgba(37,99,235,0.25)",
      "circle-stroke-color": "rgba(37,99,235,0.9)",
      "circle-stroke-width": 2,
      "circle-radius": ["step", ["get", "point_count"], 16, 25, 22, 75, 28, 200, 34],
    },
  });

  map.addLayer({
    id: L_COUNT,
    type: "symbol",
    source: SRC,
    filter: ["has", "point_count"],
    layout: { "text-field": "{point_count_abbreviated}", "text-size": 12 },
    paint: { "text-color": "#111827" },
  });

  map.addLayer({
    id: L_POINTS,
    type: "circle",
    source: SRC,
    filter: ["!", ["has", "point_count"]],
    paint: {
      "circle-color": "rgba(17,24,39,0.85)",
      "circle-radius": 5.5,
      "circle-stroke-color": "#ffffff",
      "circle-stroke-width": 2,
    },
  });

  map.on("click", L_CLUST, (e) => {
    const f = e.features?.[0];
    if (!f) return;
    const clusterId = f.properties?.cluster_id;
    const source = map.getSource(SRC);
    if (!source || typeof source.getClusterExpansionZoom !== "function") return;
    source.getClusterExpansionZoom(clusterId, (err, zoom) => {
      if (err) return;
      map.easeTo({ center: f.geometry.coordinates, zoom });
    });
  });

  map.on("click", L_POINTS, (e) => {
    const f = e.features?.[0];
    if (!f) return;
    const p = f.properties || {};
    const html = `<div style="font-family: system-ui; font-size: 12px;">
      <div style="font-weight: 800;">${escapeHtml(p.title || "Parcheggio")}</div>
      <div style="margin-top:4px;opacity:.8">${escapeHtml(p.meta || "")}</div>
    </div>`;
    new maplibregl.Popup({ offset: 10 })
      .setLngLat(f.geometry.coordinates)
      .setHTML(html)
      .addTo(map);
  });
}

function setGeojson(items) {
  ensureLayers();
  const src = map.getSource(SRC);
  if (!src || typeof src.setData !== "function") return;
  const features = items.map((p) => ({
    type: "Feature",
    geometry: { type: "Point", coordinates: [p.lon, p.lat] },
    properties: { id: p.id, title: p.title, meta: p.meta, fee: p.fee },
  }));
  src.setData({ type: "FeatureCollection", features });
}

function renderResults(items, origin) {
  const box = $("results");
  box.innerHTML = "";
  if (!items.length) {
    box.innerHTML =
      `<div class="result"><div class="result__title">Nessun parcheggio caricato</div>` +
      `<div class="result__meta">Zooma su una città e premi “Carica parcheggi”.</div></div>`;
    return;
  }

  const rows = items.slice(0, 25).map((p) => {
    const d = origin ? Math.round(haversineMeters(origin, p)) : null;
    const meta = d != null ? `${p.meta} • ${d} m` : p.meta;
    return `<div class="result" data-id="${escapeHtml(p.id)}">
      <div class="result__title">${escapeHtml(p.title)}</div>
      <div class="result__meta">${escapeHtml(meta || "")}</div>
    </div>`;
  });
  box.innerHTML = rows.join("");

  box.querySelectorAll(".result").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.getAttribute("data-id");
      const p = parkings.find((x) => x.id === id);
      if (!p) return;
      map.easeTo({ center: [p.lon, p.lat], zoom: Math.max(map.getZoom(), 15) });
    });
  });
}

async function fetchOSMInView() {
  const b = map.getBounds();
  const s = b.getSouth();
  const w = b.getWest();
  const n = b.getNorth();
  const e = b.getEast();
  const url = `${LOCAL_OSM_API}?s=${encodeURIComponent(s)}&w=${encodeURIComponent(w)}&n=${encodeURIComponent(
    n,
  )}&e=${encodeURIComponent(e)}`;
  const res = await fetch(url);
  if (!res.ok) {
    let msg = `OSM API errore: ${res.status}`;
    try {
      const j = await res.json();
      msg = j?.message || j?.error || msg;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  const payload = await res.json();
  if (!payload?.ok) throw new Error(payload?.message || payload?.error || "OSM API errore");
  const elements = Array.isArray(payload?.json?.elements) ? payload.json.elements : [];
  const out = [];
  for (const el of elements) {
    const hasCenter = el && typeof el === "object" && el.center && typeof el.center.lat === "number";
    const lat = typeof el.lat === "number" ? el.lat : hasCenter ? el.center.lat : null;
    const lon = typeof el.lon === "number" ? el.lon : hasCenter ? el.center.lon : null;
    if (typeof lat !== "number" || typeof lon !== "number") continue;
    out.push(toParking({ ...el, lat, lon }));
  }
  const byId = new Map();
  for (const p of out) byId.set(p.id, p);
  return Array.from(byId.values());
}

async function geocode(query) {
  const res = await fetch(`${LOCAL_GEOCODE_API}?q=${encodeURIComponent(query)}`);
  if (!res.ok) throw new Error(`Geocoding errore: ${res.status}`);
  const payload = await res.json();
  if (!payload?.ok) throw new Error(payload?.message || payload?.error || "Geocoding errore");
  return Array.isArray(payload.results) ? payload.results : [];
}

function renderSuggest(items) {
  const box = $("placeSuggest");
  if (!items.length) {
    box.style.display = "none";
    box.innerHTML = "";
    return;
  }
  box.style.display = "block";
  box.innerHTML = items
    .slice(0, 6)
    .map((it) => {
      const lat = Number(it.lat);
      const lon = Number(it.lon);
      const title = String(it.display_name || "").split(",").slice(0, 3).join(", ").trim() || "Risultato";
      return `<div class="suggest__item" data-lat="${lat}" data-lon="${lon}">
        <div class="suggest__title">${escapeHtml(title)}</div>
        <div class="suggest__meta">${round6(lat)}, ${round6(lon)}</div>
      </div>`;
    })
    .join("");

  box.querySelectorAll(".suggest__item").forEach((el) => {
    el.addEventListener("click", () => {
      const lat = Number(el.getAttribute("data-lat"));
      const lon = Number(el.getAttribute("data-lon"));
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
      selected = { lat, lon };
      selectedMarker.setLngLat([lon, lat]);
      map.easeTo({ center: [lon, lat], zoom: 13.5 });
      box.style.display = "none";
      box.innerHTML = "";
      setStatus("Posizione impostata. Ora premi “Carica parcheggi”.");
    });
  });
}

async function locate() {
  if (!("geolocation" in navigator)) throw new Error("Geolocalizzazione non disponibile.");
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
      () => reject(new Error("Permesso posizione negato o non disponibile.")),
      { enableHighAccuracy: false, timeout: 7000, maximumAge: 60_000 },
    );
  });
}

async function loadParkings() {
  setError("");
  setStatus("Caricamento parcheggi (OSM) in corso…");
  try {
    parkings = await fetchOSMInView();
    setGeojson(parkings);
    const origin = { lat: selected.lat, lon: selected.lon };
    const sorted = [...parkings].sort((a, b) => haversineMeters(origin, a) - haversineMeters(origin, b));
    renderResults(sorted, origin);
    setStatus(`Caricati ${parkings.length} parcheggi (vista corrente). Clicca sulla mappa per cambiare punto.`);
  } catch (e) {
    setError(e?.message || "Errore caricamento.");
    setStatus("Errore.");
  }
}

// --- Wiring ---
map.on("load", () => {
  ensureLayers();
  setGeojson([]);
  renderResults([], null);
});

$("loadBtn").addEventListener("click", () => loadParkings());

$("locateBtn").addEventListener("click", async () => {
  setError("");
  try {
    const p = await locate();
    selected = { lat: p.lat, lon: p.lon };
    selectedMarker.setLngLat([p.lon, p.lat]);
    map.easeTo({ center: [p.lon, p.lat], zoom: 13.8 });
    setStatus("Posizione aggiornata. Ora premi “Carica parcheggi”.");
  } catch (e) {
    setError(e?.message || "Errore geolocalizzazione.");
  }
});

map.on("click", (e) => {
  const lat = round6(e.lngLat.lat);
  const lon = round6(e.lngLat.lng);
  selected = { lat, lon };
  selectedMarker.setLngLat([lon, lat]);
  if (!parkings.length) {
    setStatus("Punto selezionato. Ora premi “Carica parcheggi”.");
    return;
  }
  const origin = { lat, lon };
  const sorted = [...parkings].sort((a, b) => haversineMeters(origin, a) - haversineMeters(origin, b));
  renderResults(sorted, origin);
  setStatus("Mostro i parcheggi più vicini al punto selezionato.");
});

let t = null;
map.on("moveend", () => {
  if (!$("autoLoadToggle").checked) return;
  if (t) clearTimeout(t);
  t = setTimeout(() => loadParkings(), 400);
});

let placeTimer = null;
$("placeInput").addEventListener("input", () => {
  const q = String($("placeInput").value || "").trim();
  if (placeTimer) clearTimeout(placeTimer);
  if (q.length < 3) return renderSuggest([]);
  placeTimer = setTimeout(async () => {
    try {
      const items = await geocode(q);
      renderSuggest(items);
    } catch {
      renderSuggest([]);
    }
  }, 250);
});

