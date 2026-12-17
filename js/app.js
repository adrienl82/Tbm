import { TbmClient, stopNumericId } from "./tbmApi.js";
import { FavoritesStore } from "./favorites.js";
import { fetchLineShapes, lineNumericId } from "./lineShapes.js";
import { QUARTIERS } from "./quartiers.js";
import {
  countByRoute,
  fetchActiveRouteIds,
  fetchVehiclePositions,
  fetchVehiclePositionsForRoutes,
  summarizeByDirection,
} from "./vehiclePositions.js";
import { fetchTripStops } from "./tripUpdates.js";
import {
  buildDirection,
  diagramTermini,
  formatWait,
  parseEstimatedTimetable,
  placeVehicles,
} from "./lineStops.js";
import { distanceMeters, isNearAnyPoint, shapeCoversStops } from "./geoBounds.js";
import {
  angleBetweenBearings,
  bearingBetween,
  distanceToStopAhead,
  earliestStillSince,
  estimateVehiclePosition,
  isActuallyMoving,
  isStalled,
  lerpLatLng,
  trackStalledSince,
} from "./vehicleMotion.js";

const REFRESH_INTERVAL_MS = 10000; // TBM's own feed updates roughly every 10-30s
const DEFAULT_LINE_COLOR = "#0a3d62";

// Base sizes at "full" zoom for the map's own drawn elements. scaleForZoom()
// shrinks them together toward MIN_MAP_SCALE as the user zooms out, so a
// wide view isn't a mess of thick lines and fat dots.
const ROUTE_WEIGHT = 4; // route polyline stroke, px
const STOP_RADIUS = 5; // stop dot radius, px (a bit larger than ROUTE_WEIGHT)
const STOP_STROKE = 2; // stop dot white ring, px

// The map can't zoom out past the whole Bordeaux Metropole area, nor be
// panned off it -- the TBM network doesn't go further, and a world view of
// one tram line is just empty gray.
const BORDEAUX_BOUNDS = [
  [44.72, -0.78],
  [45.0, -0.42],
];
const MIN_MAP_ZOOM = 11;
const FULL_MAP_ZOOM = 13; // at/above this zoom everything is drawn full size
const MIN_MAP_SCALE = 1 / 3; // floor: reached at MIN_MAP_ZOOM (the widest view)
const LINE_FIT_ZOOM_IN = 2; // zoom levels to add after fitBounds on a single line
// Fleet map only: routes + stops (drawFleetLines) stay hidden below this
// zoom -- with dozens of bus lines active at once, drawing them all at the
// initial city-wide view is an unreadable tangle (vehicles alone are still
// shown at any zoom). A single line's own map always shows its route
// regardless of zoom; only the fleet view gates on this.
const FLEET_ROUTES_MIN_ZOOM = 14;
// Neighbourhood/quartier labels (see quartiers.js) only appear from this
// zoom on -- showing all ~240 of them at a city-wide view would bury the
// map in text; each is also culled to the current viewport (see
// renderQuartierLabels), so this only bounds how zoomed in you need to be.
const QUARTIER_LABELS_MIN_ZOOM = 13;

// Route lines, stop dots and vehicle badges all shrink together toward
// MIN_MAP_SCALE as the map zooms out, so a wide view isn't a fat tangle.
// Linear between FULL_MAP_ZOOM (scale 1) and MIN_MAP_ZOOM (scale MIN_MAP_SCALE).
function scaleForZoom(zoom) {
  const t = (FULL_MAP_ZOOM - zoom) / (FULL_MAP_ZOOM - MIN_MAP_ZOOM);
  return Math.max(MIN_MAP_SCALE, Math.min(1, 1 - t * (1 - MIN_MAP_SCALE)));
}

// The fleet map draws every currently-active line's route + stops only when
// there aren't too many -- scoped to lines with a vehicle running right now
// (see getActiveRouteIds), not the full catalogue (~130+ bus lines,
// including ones that don't run at all right now), which keeps this well
// under the full network's size even for buses.
const FLEET_MAP_MAX_LINES = 80;

// How far a live vehicle may sit from its own line's nearest stop and still
// be trusted (meters). TBM's GTFS-RT feed occasionally mistags a vehicle
// with the wrong route_id, which then reports a real position -- just for a
// different, distant line -- that a plain Bordeaux-area sanity check can't
// catch. A real Tram A vehicle checked against Tram A's own 89 stops never
// exceeded ~350m; a mistagged one is typically several kilometers off.
const VEHICLE_STOP_DISTANCE_METERS = 1000;

// How long a vehicle must have been continuously stopped (not just at this
// instant's fix, but across every refresh since we first noticed) before
// it's flagged as stalled rather than just "waiting at a stop".
const STALLED_THRESHOLD_MS = 5 * 60 * 1000;
// More than this many stalled vehicles on one line at once reads as a
// service problem rather than ordinary traffic/dwell delays.
const LINE_INCIDENT_THRESHOLD = 3;
const STALLED_COLOR = "#dc2626";

const client = new TbmClient();
const favorites = new FavoritesStore();

const screens = {
  search: document.getElementById("screen-search"),
  board: document.getElementById("screen-board"),
  favorites: document.getElementById("screen-favorites"),
  map: document.getElementById("screen-map"),
  stops: document.getElementById("screen-stops"),
};

let refreshTimer = null;
let currentStop = null;

// Official TBM tram line colors, from the route_color column of TBM's GTFS
// feed (routes.txt) -- the same static feed TBM's own site and apps use.
const TRAM_LINE_COLORS = {
  A: "#831F82",
  B: "#E50040",
  C: "#D35098",
  D: "#9262A3",
  E: "#967651",
  F: "#F08700",
};

// Bus lines don't have one official color per line like trams do -- TBM
// colors them as badges (background + text) by category instead, inferred
// here from the line's own name (LineName from lines-discovery.json), with
// route_color values pulled from the same GTFS feed as the tram colors
// above. A few individual lines (TBNight, LE BATO, Navette Arena) get their
// own dedicated colors by code because GTFS gives each of them a distinct
// color rather than one shared per category.
const BUS_LINE_COLORS_BY_CODE = {
  Arena: { background: "#CD117E", color: "#ffffff" }, // Navette Arena
  "39 Est": { background: "#00B1EB", color: "#ffffff" },
  951: { background: "#006BB5", color: "#ffffff" }, // LE BATO 1
  952: { background: "#006BB5", color: "#ffffff" }, // LE BATO 2
  953: { background: "#006BB5", color: "#ffffff" }, // LE BATO 3
  N1: { background: "#00567A", color: "#ffffff" },
  N2: { background: "#6E6700", color: "#ffffff" },
  N3: { background: "#1A5031", color: "#ffffff" },
  N4: { background: "#670034", color: "#ffffff" },
  N5: { background: "#24195D", color: "#ffffff" },
  N6: { background: "#50145C", color: "#ffffff" },
  N7: { background: "#500800", color: "#ffffff" },
  N8: { background: "#693000", color: "#ffffff" },
};

const SCODI_COLOR = "#164194";

const BUS_CATEGORY_COLORS = [
  [/^bus express/i, "#006685"], // Lignes structurantes directes (G, H1, H2...)
  [/^lianes/i, "#00B1EB"],
  [/^principale/i, "#00A98B"],
  [/^locale/i, "#76B82A"],
  [/^directe/i, "#4A4A49"],
  [/^flex'/i, "#76B82A"],
];

// Returns { background, color } for a badge, or { outline } for the
// scolaire (ScoDi) style: white background with a blue outline. null when
// the line doesn't match any known category (kept on the plain default).
function busLineStyle(passage) {
  const byCode = BUS_LINE_COLORS_BY_CODE[passage.lineCode];
  if (byCode) return byCode;
  if (/^scodi/i.test(passage.lineName ?? "")) return { outline: SCODI_COLOR };
  const match = BUS_CATEGORY_COLORS.find(([pattern]) => pattern.test(passage.lineName ?? ""));
  return match ? { background: match[1], color: "#ffffff" } : null;
}

// The single color that best represents a line -- its own color for a
// tram, its badge/outline color for a bus -- reused for both the passage
// row and the line's route on the map.
function passageAccentColor(passage) {
  if (passage.mode === "tram") return TRAM_LINE_COLORS[passage.lineCode] ?? DEFAULT_LINE_COLOR;
  const style = busLineStyle(passage);
  return style?.background ?? style?.outline ?? DEFAULT_LINE_COLOR;
}

// Applies the same "Tram A" text-color / "Bus 35" background-badge look to
// any element, shared between passage rows and the home screen's line list.
function applyLineBadgeStyle(el, passage) {
  if (passage.mode === "tram") {
    const tramColor = TRAM_LINE_COLORS[passage.lineCode];
    if (tramColor) el.style.color = tramColor;
    return;
  }
  const style = busLineStyle(passage);
  if (style?.outline) {
    el.style.color = style.outline;
    el.style.background = "#ffffff";
    el.style.border = `1px solid ${style.outline}`;
    el.style.borderRadius = "4px";
    el.style.padding = "1px 6px";
  } else if (style) {
    el.style.background = style.background;
    el.style.color = style.color;
    el.style.borderRadius = "4px";
    el.style.padding = "1px 6px";
  }
}

// Adapts a Line (from TbmClient.listLines()) to the shape passageAccentColor
// / applyLineBadgeStyle / openLineMap expect from a Passage.
function lineAsPassage(line) {
  return { mode: line.mode, lineCode: line.code, lineName: line.name, lineRef: line.ref };
}

function showScreen(name) {
  for (const [key, el] of Object.entries(screens)) {
    el.hidden = key !== name;
  }
}

// distanceMeters is only present on results from nearbyStops() -- a plain
// name search has nothing to measure distance from.
function formatDistance(distanceMeters) {
  return distanceMeters < 1000 ? `${Math.round(distanceMeters)} m` : `${(distanceMeters / 1000).toFixed(1)} km`;
}

function stopRowElement(stop, onSelect) {
  const li = document.createElement("li");
  li.className = "stop-row";
  li.textContent = stop.name;
  if (stop.distanceMeters !== undefined) {
    const distanceEl = document.createElement("span");
    distanceEl.className = "stop-distance";
    distanceEl.textContent = formatDistance(stop.distanceMeters);
    li.appendChild(distanceEl);
  }
  li.addEventListener("click", () => onSelect(stop));
  return li;
}

// onSelect, when given, makes the heading itself open a live map of every
// vehicle of that mode (see openFleetMap) rather than just labelling the
// list below it.
function lineGroupHeading(text, onSelect) {
  const li = document.createElement("li");
  li.className = "line-group-heading";
  li.textContent = text;
  if (onSelect) {
    li.classList.add("clickable");
    li.tabIndex = 0;
    li.setAttribute("role", "button");
    li.addEventListener("click", onSelect);
    li.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      onSelect();
    });
  }
  return li;
}

// A compact colored square showing just the line code (à la TBM's own site)
// -- solid fill for both tram and bus here, unlike the plain-text tram /
// badge-only-for-some-buses style used inline in a passage row.
function lineBadgeElement(line, onSelect) {
  const passage = lineAsPassage(line);
  const li = document.createElement("li");
  li.className = "line-badge";
  li.textContent = line.code;
  paintSolidBadge(li, passage);
  li.addEventListener("click", () => onSelect(passage));
  return li;
}

// The solid-fill badge look shared by the home screen's line grid, the stops
// screen's title and its connection badges: the line's own color as a
// background for a tram or most buses, a white outlined badge for ScoDi.
function paintSolidBadge(el, passage, outlineWidth = 2) {
  if (passage.mode === "tram") {
    el.style.background = TRAM_LINE_COLORS[passage.lineCode] ?? DEFAULT_LINE_COLOR;
    el.style.color = "#ffffff";
    return;
  }
  const style = busLineStyle(passage);
  if (style?.outline) {
    el.style.background = "#ffffff";
    el.style.color = style.outline;
    el.style.border = `${outlineWidth}px solid ${style.outline}`;
  } else {
    el.style.background = style?.background ?? DEFAULT_LINE_COLOR;
    el.style.color = style?.color ?? "#ffffff";
  }
}

function sortByCode(lines) {
  return lines.slice().sort((a, b) => a.code.localeCompare(b.code, "fr", { numeric: true }));
}

// Shown on the home screen when the search box is empty: every tram line,
// then every bus line, each opening straight onto its map. Respects the
// same tram/bus filter checkboxes as stop search.
// Cached briefly so toggling the tram/bus filter checkboxes -- which
// re-renders this list -- doesn't refetch the whole vehicle feed every time.
let activeRouteIdsCache = null;
let activeRouteIdsCacheAt = 0;
const ACTIVE_ROUTE_IDS_CACHE_MS = 20000;

// The set of numeric line ids with at least one vehicle actually running
// right now, or null if that couldn't be determined (a fetch failure) --
// callers should treat null as "unknown" and not hide anything on that
// basis, since a transient network error hiding every line would look like
// the app itself was broken rather than TBM's feed being briefly down.
async function getActiveRouteIds() {
  if (activeRouteIdsCache && Date.now() - activeRouteIdsCacheAt < ACTIVE_ROUTE_IDS_CACHE_MS) {
    return activeRouteIdsCache;
  }
  try {
    activeRouteIdsCache = await fetchActiveRouteIds();
    activeRouteIdsCacheAt = Date.now();
  } catch (err) {
    console.error("Impossible de determiner les lignes en service :", err);
  }
  return activeRouteIdsCache;
}

async function renderLinesBrowser() {
  const resultsEl = document.getElementById("search-results");
  resultsEl.innerHTML = "";
  resultsEl.classList.add("lines-grid");
  const [lines, activeIds] = await Promise.all([client.listLines(), getActiveRouteIds()]);
  const modes = selectedModes();
  const wantsTram = !modes || modes.includes("tram");
  const wantsBus = !modes || modes.includes("bus");
  // Many lines (TBNight, the SCODI school routes, event navettes...) only
  // run part of the day -- hide the ones with no vehicle in service right
  // now rather than list a line that opens onto an empty map.
  const inService = (line) => !activeIds || activeIds.has(lineNumericId(line.ref));

  if (wantsTram) {
    const trams = sortByCode(lines.filter((line) => line.mode === "tram" && inService(line)));
    if (trams.length > 0) {
      resultsEl.appendChild(lineGroupHeading("Trams", () => openFleetMap("tram")));
      for (const line of trams) resultsEl.appendChild(lineBadgeElement(line, openLineMap));
    }
  }
  if (wantsBus) {
    const buses = sortByCode(lines.filter((line) => line.mode === "bus" && inService(line)));
    if (buses.length > 0) {
      resultsEl.appendChild(lineGroupHeading("Bus", () => openFleetMap("bus")));
      for (const line of buses) resultsEl.appendChild(lineBadgeElement(line, openLineMap));
    }
  }
}

function passageRowElement(passage) {
  const li = document.createElement("li");
  li.className = "passage-row";

  const code = document.createElement("span");
  code.className = "passage-line";
  code.textContent = `${passage.mode === "tram" ? "Tram" : "Bus"} ${passage.lineCode}`;
  applyLineBadgeStyle(code, passage);

  const dest = document.createElement("span");
  dest.className = "passage-destination";
  dest.textContent = `→ ${passage.direction}`;

  const eta = document.createElement("span");
  eta.className = "passage-eta";
  eta.textContent = passage.bestTime
    ? passage.bestTime.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })
    : "?";

  code.addEventListener("click", () => openLineMap(passage));

  li.append(code, dest, eta);
  return li;
}

function selectedModes() {
  const tram = document.getElementById("filter-tram").checked;
  const bus = document.getElementById("filter-bus").checked;
  if (tram && bus) return null; // both selected == no filtering
  if (tram) return ["tram"];
  if (bus) return ["bus"];
  return null; // neither: shouldn't happen, at least one stays checked
}

// Keeps the URL's query string (?arret=...&modes=tram&modes=bus[&stop=ref]
// [&line=ref[&view=stops&dir=0|1] | &fleet=tram|bus][&zoom=&lat=&lng=]
// [&veh=id1,id2&active=id|all])
// in sync with the current form/screen so a page refresh -- or a
// bookmarked/shared link -- restores the exact same search, filters,
// whichever of a stop board/line map/line stops/fleet map was open (and for
// the stops list, which direction), and (for a map)
// its pan/zoom and open vehicle detail tabs. The arret/modes part is built
// straight from the form's own GET encoding (FormData); everything else is
// added on top, whichever applies -- omitting a field (the default) drops
// it from the URL entirely rather than carrying over a stale one.
function syncUrl({
  stop = null,
  line = null,
  view = null,
  dir = null,
  fleet = null,
  zoom = null,
  lat = null,
  lng = null,
  veh = null,
  active = null,
} = {}) {
  const params = new URLSearchParams(new FormData(searchForm));
  if (stop) params.set("stop", stop);
  if (line) params.set("line", line);
  if (view) params.set("view", view);
  if (dir !== null) params.set("dir", dir);
  if (fleet) params.set("fleet", fleet);
  if (zoom !== null) params.set("zoom", zoom);
  if (lat !== null) params.set("lat", lat.toFixed(5));
  if (lng !== null) params.set("lng", lng.toFixed(5));
  if (veh) params.set("veh", veh);
  if (active !== null) params.set("active", active);
  const search = params.toString();
  history.replaceState(null, "", search ? `?${search}` : location.pathname);
}

// Layers the map's own state -- pan/zoom and open vehicle detail tabs -- on
// top of whichever of line/fleet is currently open, via syncUrl(). Called
// whenever any of that changes (see ensureLineMap's moveend listener, and
// wherever a detail tab opens/closes/gets selected) rather than baked into
// openLineMap/openFleetMap themselves, since those already write the
// line/fleet part before the map has a real view or any vehicles loaded.
function syncMapUrl() {
  if (screens.map.hidden) return;
  const extra = {};
  if (currentLinePassage) extra.line = currentLinePassage.lineRef;
  else if (currentFleetContext) extra.fleet = currentFleetContext.mode;
  else return; // mid-transition (e.g. resetMapTabs before the new line/fleet is set) -- nothing to sync yet
  if (lineMap && typeof lineMap.getZoom() === "number") {
    extra.zoom = lineMap.getZoom();
    const center = lineMap.getCenter();
    extra.lat = center.lat;
    extra.lng = center.lng;
  }
  const vehIds = [...detailTabs.keys()];
  if (vehIds.length > 0) {
    extra.veh = vehIds.join(",");
    extra.active = activeDetailId ?? "all";
  }
  syncUrl(extra);
}

async function runSearch(query) {
  nearbyRequestId++; // discard any pending "nearby stops" geolocation fix
  document.getElementById("search-status").textContent = "";
  if (!query.trim()) {
    await renderLinesBrowser();
    return;
  }
  const resultsEl = document.getElementById("search-results");
  resultsEl.classList.remove("lines-grid");
  resultsEl.innerHTML = "";
  const stops = await client.searchStops(query, { modes: selectedModes() });
  for (const stop of stops) {
    resultsEl.appendChild(stopRowElement(stop, openBoard));
  }
}

// A request id guards against a stale fix landing after the user has since
// typed a search or reopened this screen -- same pattern as geoRequestId
// for the map's recenter button, but kept separate since the two are
// otherwise unrelated (this one never touches a map at all).
let nearbyRequestId = 0;

function showNearbyStops() {
  document.getElementById("search-input").value = "";
  const resultsEl = document.getElementById("search-results");
  const statusEl = document.getElementById("search-status");
  resultsEl.classList.remove("lines-grid");
  resultsEl.innerHTML = "";
  statusEl.textContent = "Recherche de ta position...";

  const requestId = ++nearbyRequestId;
  if (!navigator.geolocation) {
    statusEl.textContent = "Geolocalisation non disponible sur cet appareil.";
    return;
  }
  navigator.geolocation.getCurrentPosition(
    async (position) => {
      if (requestId !== nearbyRequestId) return;
      const stops = await client.nearbyStops(position.coords.latitude, position.coords.longitude, {
        modes: selectedModes(),
      });
      if (requestId !== nearbyRequestId) return;
      statusEl.textContent = stops.length ? "" : "Aucun arret trouve a proximite.";
      for (const stop of stops) {
        resultsEl.appendChild(stopRowElement(stop, openBoard));
      }
    },
    (err) => {
      if (requestId !== nearbyRequestId) return;
      statusEl.textContent =
        err.code === err.PERMISSION_DENIED
          ? "Localisation refusee pour ce site -- verifie les autorisations de position dans les reglages de ton navigateur."
          : "Position indisponible pour le moment.";
    },
    { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 },
  );
}

async function refreshBoard() {
  if (!currentStop) return;
  const statusEl = document.getElementById("board-status");
  const listEl = document.getElementById("board-passages");
  try {
    let passages = await client.stopMonitoring(currentStop.refs);
    const modes = selectedModes();
    if (modes) passages = passages.filter((passage) => modes.includes(passage.mode));
    statusEl.textContent = passages.length ? "" : "Aucun passage prevu pour le moment";
    listEl.innerHTML = "";
    for (const passage of passages) {
      listEl.appendChild(passageRowElement(passage));
    }
  } catch (err) {
    statusEl.textContent = `Erreur : ${err.message}`;
  }
}

let lineMap = null;
let lineMapLayer = null;
let stopMarkersLayer = null;
let vehicleLayer = null;
let quartierLabelsLayer = null;
let vehicleRefreshTimer = null;
let vehicleAnimationFrame = null;
// The live vehicles from the last real refresh, each paired with its own
// marker -- animateVehicles() re-projects these on every animation frame
// between refreshes so markers glide smoothly toward their estimated live
// position instead of sitting frozen at their last fix for up to
// REFRESH_INTERVAL_MS (or jumping in visible steps).
let activeVehicles = [];
// The id of the vehicle the user tapped to follow, or null. Kept across
// refreshes (markers are recreated every REFRESH_INTERVAL_MS) by matching
// on this id each time, so the selection and its open tooltip survive a
// refresh instead of resetting to nothing.
let followedVehicleId = null;
// vehicle id -> timestamp of its last marker tap, for the manual
// double-tap detection in syncVehicleMarkers.
const lastVehicleTapAt = new Map();
const DOUBLE_TAP_MS = 400;
// Which GTFS direction_ids the single-line map is showing (the "Sens 1" /
// "Sens 2" checkboxes). Reset to both on openLineMap.
let mapDirections = new Set([0, 1]);
// The last refresh's vehicles for the open line (already filtered to the
// line, before the direction filter) -- so toggling a direction checkbox
// re-renders without another fetch.
let lastLineVehicles = [];
// The line's own trusted route shape (see openLineMap), as one or more
// [lat, lon] arrays -- animateVehicles() makes estimated positions follow
// this rather than cut across in a straight line. Empty when no route
// shape passed the cross-check against the line's stops.
let currentRoutePolylines = [];
let currentLinePassage = null;
// Set instead of currentLinePassage when the map is showing every vehicle
// of one mode (see openFleetMap) rather than a single line -- { mode,
// linesById } where linesById maps each line's numeric id (lineNumericId)
// to its Line, used to recover which line (and so which color/code) a
// given vehicle belongs to. Exactly one of currentLinePassage /
// currentFleetContext is non-null while the map screen is open.
let currentFleetContext = null;
// Whether the fleet map has already fit its view to the first real vehicle
// fetch's coordinates (see refreshVehicles) -- so it happens once, right
// after opening, rather than re-fitting (and undoing the user's own pan or
// zoom) on every REFRESH_INTERVAL_MS refresh after that.
let fleetMapBoundsFitted = false;
// Numeric line id -> that line's own stop points ([lat, lon] pairs),
// filled in as drawFleetLines fetches each active line's stops. Lets
// refreshVehicles drop a fleet vehicle whose reported position is nowhere
// near its own claimed line's stops -- the same GTFS-RT mistagging sanity
// check single-line mode already does with currentStopPoints, just keyed
// per line since the fleet map mixes several at once. A line with no
// entry here (route/stop fetch still pending, failed, or the fleet view
// skipped drawing routes entirely) isn't filtered -- fails open rather
// than hiding vehicles on a line we simply don't have stops for yet.
let fleetStopPointsByRoute = new Map();
let mapReturnScreen = "search";
let geoRequestId = 0;
let userLocationMarker = null;
// Set once the user has actually pressed the recenter button -- from then
// on, switching to another line's map recenters automatically again
// (see openLineMap). Permission was already granted by that first tap, so
// this never triggers a fresh prompt; it just saves having to press the
// button again on every single line after the first.
let autoRecenterOnOpen = false;
let currentStopNames = new Map();
let currentStopPoints = [];
let lineMapRequestId = 0;

function ensureLineMap() {
  if (lineMap) return lineMap;
  lineMap = L.map("line-map", {
    minZoom: MIN_MAP_ZOOM,
    maxBounds: BORDEAUX_BOUNDS,
    // A firm wall rather than a rubber-band bounce back from beyond the edge.
    maxBoundsViscosity: 1,
  });
  // A lighter, less cluttered basemap than the default OSM raster tiles'
  // dense orange/yellow road network -- closer to how infotbm.com's own
  // line maps read. (CARTO's Positron tiles are the closest visual match,
  // but CARTO now requires a personal API key even for anonymous use, so
  // this uses Esri's free-without-a-key Light Gray Canvas instead: a plain
  // gray base layer plus a separate transparent overlay for roads/labels.)
  const attribution =
    '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, Esri, HERE, Garmin';
  // maxNativeZoom: this service has no tiles past z16 for most areas (it
  // serves an explicit "Map data not yet available" placeholder instead) --
  // Leaflet upscales the z16 tile for deeper zoom levels rather than
  // requesting one that doesn't exist.
  L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}",
    { attribution, maxZoom: 19, maxNativeZoom: 16 },
  ).addTo(lineMap);
  L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
    { maxZoom: 19, maxNativeZoom: 16 },
  ).addTo(lineMap);
  quartierLabelsLayer = L.layerGroup().addTo(lineMap);
  lineMapLayer = L.layerGroup().addTo(lineMap);
  stopMarkersLayer = L.layerGroup().addTo(lineMap);
  vehicleLayer = L.layerGroup().addTo(lineMap);
  // A manual pan means the user wants to look elsewhere -- fighting that by
  // keeping the camera locked onto a followed vehicle would be worse than
  // just letting go of it.
  lineMap.on("dragstart", () => {
    followedVehicleId = null;
  });
  lineMap.on("zoomend", applyZoomScale);
  // moveend covers both panning and zooming (it fires after zoomend too),
  // so this alone keeps the visible label set current either way.
  lineMap.on("moveend", renderQuartierLabels);
  lineMap.on("moveend", syncMapUrl);
  // The map screen is `hidden` (display:none, so a 0x0 container) until
  // openLineMap/openFleetMap show it -- a single requestAnimationFrame
  // after that isn't consistently late enough for the browser to have
  // finished layout by then, especially on mobile, so Leaflet can still
  // compute tiles for a stale (often 0x0) size and just show gray until
  // some other interaction (e.g. a geolocation fix moving the view) forces
  // it to recompute. Watching the container's real size directly instead
  // of guessing a timeout catches that transition reliably.
  new ResizeObserver(() => lineMap.invalidateSize()).observe(document.getElementById("line-map"));
  return lineMap;
}

// Redraws neighbourhood/quartier name labels (see quartiers.js) for whatever
// is currently in view -- recomputed on every pan/zoom rather than drawn
// once, since rendering all ~240 of them at once regardless of viewport
// would be wasteful and, at a city-wide zoom, unreadable.
function renderQuartierLabels() {
  if (!lineMap || !quartierLabelsLayer) return;
  quartierLabelsLayer.clearLayers();
  // getZoom() returns undefined (rather than throwing) on a map that's
  // never had setView/fitBounds called on it at all -- checking that
  // explicitly (instead of just "< QUARTIER_LABELS_MIN_ZOOM", which
  // undefined also satisfies) avoids calling getBounds() below, which
  // Leaflet does throw from ("Set map center and zoom first.") in that
  // same no-view-yet state.
  const zoom = lineMap.getZoom();
  if (typeof zoom !== "number" || zoom < QUARTIER_LABELS_MIN_ZOOM) return;
  const bounds = lineMap.getBounds();
  for (const quartier of QUARTIERS) {
    if (!bounds.contains([quartier.lat, quartier.lon])) continue;
    L.marker([quartier.lat, quartier.lon], {
      icon: L.divIcon({ className: "quartier-label", html: quartier.name, iconSize: null }),
      interactive: false,
      keyboard: false,
    }).addTo(quartierLabelsLayer);
  }
}

// Resizes the map's own drawn elements -- route polylines, stop dots and
// vehicle badges -- to scaleForZoom(current zoom), so zooming out shrinks
// them together instead of leaving a thick tangle. Called on every zoomend
// and once after each map (re)build. Vehicle markers created between calls
// already start at the right scale (see syncVehicleMarkers).
function applyZoomScale() {
  if (!lineMap) return;
  const zoom = lineMap.getZoom();
  // Fleet map only (see FLEET_ROUTES_MIN_ZOOM): toggle whether the drawn
  // routes/stops are attached to the map at all, rather than just fading
  // them out, so a zoomed-out view with dozens of bus lines doesn't also
  // pay for rendering them.
  if (currentFleetContext) {
    const showRoutes = zoom >= FLEET_ROUTES_MIN_ZOOM;
    if (showRoutes) {
      if (lineMapLayer && !lineMap.hasLayer(lineMapLayer)) lineMap.addLayer(lineMapLayer);
      if (stopMarkersLayer && !lineMap.hasLayer(stopMarkersLayer)) lineMap.addLayer(stopMarkersLayer);
    } else {
      if (lineMapLayer && lineMap.hasLayer(lineMapLayer)) lineMap.removeLayer(lineMapLayer);
      if (stopMarkersLayer && lineMap.hasLayer(stopMarkersLayer)) lineMap.removeLayer(stopMarkersLayer);
    }
  }
  // Also covered by the moveend listener, but that one can be skipped by
  // Leaflet when a setView/fitBounds call doesn't actually move the map (e.g.
  // reopening the same line) -- calling it here too keeps labels in sync
  // with every explicit applyZoomScale() call regardless.
  renderQuartierLabels();
  const scale = scaleForZoom(zoom);
  lineMapLayer?.eachLayer((layer) => {
    if (typeof layer.setStyle === "function") layer.setStyle({ weight: ROUTE_WEIGHT * scale });
  });
  stopMarkersLayer?.eachLayer((layer) => {
    if (typeof layer.setRadius === "function") {
      layer.setRadius(STOP_RADIUS * scale);
      layer.setStyle({ weight: STOP_STROKE * scale });
    }
  });
  for (const entry of activeVehicles) {
    entry.marker.getElement()?.querySelector(".vehicle-scale")?.style.setProperty("--veh", scale);
  }
}

// A small circular badge with a single letter ("T" for tram, "B" for bus),
// distinct from the smaller plain dots used for stops. Moving vehicles get
// a pulsing halo (a common "live" indicator); a stopped one is shown dimmed
// with no pulse, so the two states are visually distinct at a glance. A
// vehicle stopped long enough to count as stalled (see refreshVehicles)
// turns red regardless of its line's own color, and stays at full opacity
// so it stands out rather than fading into the dimmed "stopped" look.
// Tapping a marker follows it (see refreshVehicles/animateVehicles);
// is-followed adds a visible ring so it's clear which one that is. A small
// triangle pointing in the vehicle's own reported bearing (0=north, as a
// compass heading) sits just outside the circle, rotated around its
// center -- omitted entirely when bearing isn't known rather than pointing
// somewhere meaningless.
function vehicleDivIcon(letter, color, moving, followed, stalled, bearing, scale = 1) {
  const badgeColor = stalled ? STALLED_COLOR : color;
  const arrow =
    bearing === null
      ? ""
      : `<div class="vehicle-heading" style="transform: rotate(${bearing}deg)"><div class="vehicle-arrow" style="border-bottom-color:${badgeColor}"></div></div>`;
  // .vehicle-scale is display:contents (no box of its own, so the absolutely
  // positioned .vehicle-pulse/.vehicle-heading still resolve against the
  // Leaflet marker icon) -- it only carries --veh, which the badge/arrow
  // sizes are computed from. applyZoomScale() pokes --veh on zoom without
  // rebuilding the icon. iconSize stays 24 so the anchor point doesn't move.
  return L.divIcon({
    className: `vehicle-marker ${moving ? "is-moving" : "is-stopped"}${followed ? " is-followed" : ""}${stalled ? " is-stalled" : ""}`,
    html:
      `<div class="vehicle-scale" style="--veh:${scale}">` +
      `<div class="vehicle-pulse" style="background:${badgeColor}"></div>${arrow}` +
      `<div class="vehicle-badge" style="background:${badgeColor}">${letter}</div>` +
      `</div>`,
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  });
}

// The letter/color/fallback tooltip title a vehicle marker should use --
// the same for every vehicle in single-line mode (currentLinePassage), but
// resolved per vehicle in fleet mode (currentFleetContext) since a fleet
// view mixes vehicles from several different lines, each with its own
// color. Falls back to a plain default when a fleet vehicle's route_id
// isn't one of this mode's known lines (a brand-new or renamed line the
// static line list doesn't have yet).
function vehicleStyle(vehicle) {
  if (currentLinePassage) {
    const passage = currentLinePassage;
    return {
      letter: passage.mode === "tram" ? "T" : "B",
      color: passageAccentColor(passage),
      fallbackLabel: `${passage.mode === "tram" ? "Tram" : "Bus"} ${passage.lineCode}`,
    };
  }
  const { mode, linesById } = currentFleetContext;
  const letter = mode === "tram" ? "T" : "B";
  const modeLabel = mode === "tram" ? "Tram" : "Bus";
  const line = linesById.get(vehicle.routeId);
  if (!line) return { letter, color: DEFAULT_LINE_COLOR, fallbackLabel: modeLabel };
  return {
    letter,
    color: passageAccentColor(lineAsPassage(line)),
    fallbackLabel: `${modeLabel} ${line.code}`,
  };
}

// Builds the vehicle's tooltip: its destination, then either its speed and
// where it's headed (moving) or which stop it's sitting at (stopped) --
// whichever of those is actually known, since stop_id doesn't always
// resolve to a stop this line's own list has a name for.
function formatTime(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// isStalled/stalledSince come from refreshVehicles' cross-refresh tracking
// (see there) of how long this vehicle has been continuously stopped.
function vehicleTooltip(vehicle, fallbackLabel, vehicleIsStalled, stalledSince) {
  const title = vehicle.label || fallbackLabel;
  const stopName = vehicle.stopId ? currentStopNames.get(vehicle.stopId) : null;
  const time = vehicle.timestamp ? formatTime(vehicle.timestamp) : null;
  let detail;
  if (!vehicle.moving) {
    detail = `a l'arret${stopName ? ` : ${stopName}` : ""}`;
  } else {
    const parts = [stopName ? `vers ${stopName}` : "en circulation"];
    if (vehicle.speedKmh !== null) parts.push(`${vehicle.speedKmh} km/h`);
    detail = parts.join(" - ");
  }
  const idLine = vehicle.id ? `<br>vehicule ${vehicle.id}` : "";
  const stalledLine = vehicleIsStalled ? `<br>bloque depuis ${Math.floor((Date.now() - stalledSince) / 60000)} min` : "";
  return `${title}<br>${detail}${idLine}${stalledLine}${time ? `<br>${time}` : ""}`;
}

// How long a marker takes to ease from wherever it was displayed (its
// dead-reckoned estimate, which is rarely exact) to a fresh real fix,
// instead of snapping there the instant a new fetch lands.
const POSITION_TRANSITION_MS = 2000;

// Tapping a vehicle toggles whether the map follows it (animateVehicles
// re-centers on it every frame). Updates the tapped marker's icon (and the
// previously-followed one's, if different) right away, rather than waiting
// for the next refresh to redraw with the new is-followed class -- without
// this the camera would already be tracking the vehicle while its own
// marker still looked unselected for up to REFRESH_INTERVAL_MS.
function setFollowedVehicle(id) {
  const previousId = followedVehicleId;
  followedVehicleId = previousId === id ? null : id;
  if (!currentLinePassage && !currentFleetContext) return;
  for (const entry of activeVehicles) {
    if (entry.vehicle.id !== previousId && entry.vehicle.id !== followedVehicleId) continue;
    const isFollowed = entry.vehicle.id === followedVehicleId;
    const { letter, color } = vehicleStyle(entry.vehicle);
    const scale = lineMap ? scaleForZoom(lineMap.getZoom()) : 1;
    entry.marker.setIcon(
      vehicleDivIcon(letter, color, entry.vehicle.moving, isFollowed, entry.isStalled, entry.vehicle.bearing, scale),
    );
    if (isFollowed) entry.marker.openTooltip();
  }
}

// Shows/hides the below-the-map incident notice based on how many vehicles
// on the currently open line have been stalled (see refreshVehicles) at
// once -- more than LINE_INCIDENT_THRESHOLD reads as a service problem
// rather than ordinary traffic or dwell delays.
function updateLineIncidentStatus(stalledCount) {
  const el = document.getElementById("line-incident");
  if (stalledCount <= LINE_INCIDENT_THRESHOLD) {
    el.hidden = true;
    return;
  }
  const vehicleWord = currentLinePassage?.mode === "tram" ? "trams" : "bus";
  el.textContent = `Possible incident sur la ligne : ${stalledCount} ${vehicleWord} sont actuellement a l'arret depuis plus de 5 minutes.`;
  el.hidden = false;
}

// The #vehicle-stats table is shared between the single-line recap (rows per
// direction) and the fleet recap (rows per line), so its two header cells
// are set by whichever is populating it.
function setStatsHeader(first, second) {
  const cells = document.querySelectorAll("#vehicle-stats thead th");
  if (cells[0]) cells[0].textContent = first;
  if (cells[1]) cells[1].textContent = second;
}

// A single-line-map vehicle passes the "Sens 1 / Sens 2" checkboxes if its
// direction is ticked -- vehicles with no direction_id are always shown.
function directionShown(vehicle) {
  return vehicle.directionId === null || mapDirections.has(vehicle.directionId);
}

// Names the two direction checkboxes after each direction's headsign (from
// the live feed), using the full line's vehicles so a hidden direction still
// gets its label, and hides either checkbox entirely when nothing is
// currently running that way -- offering a filter for a direction with
// nothing to filter is just a dead control.
function updateDirectionLabels(allLineVehicles) {
  const counts = { 0: 0, 1: 0 };
  for (const summary of summarizeByDirection(allLineVehicles)) {
    if (summary.directionId !== 0 && summary.directionId !== 1) continue;
    counts[summary.directionId] = summary.count;
    const el = document.getElementById(`dir-${summary.directionId}-label`);
    if (el && summary.label) el.textContent = summary.label; // the chip's own arrow icon stands for "vers"
  }
  for (const id of [0, 1]) {
    document.getElementById(`dir-${id}`).closest("label").hidden = counts[id] === 0;
  }
}

// Shows both direction checkboxes ticked and generically labelled (a real
// headsign lands once vehicle data arrives) for a single-line map; hides the
// whole row for the fleet map, where "direction" spans several lines.
function resetDirectionFilter(show) {
  mapDirections = new Set([0, 1]);
  lastLineVehicles = [];
  document.getElementById("dir-0").checked = true;
  document.getElementById("dir-1").checked = true;
  // Shown again until the first refresh's updateDirectionLabels hides
  // whichever direction turns out to have nothing running.
  document.getElementById("dir-0").closest("label").hidden = false;
  document.getElementById("dir-1").closest("label").hidden = false;
  document.getElementById("dir-0-label").textContent = "Sens 1";
  document.getElementById("dir-1-label").textContent = "Sens 2";
  document.getElementById("direction-filters").hidden = !show;
}

// Re-renders the open line's markers/recap from the last fetch when a
// direction checkbox is toggled -- no refetch.
function reapplyDirectionFilter() {
  if (!currentLinePassage) return;
  const shown = lastLineVehicles.filter(directionShown);
  const stalledCount = syncVehicleMarkers(shown);
  updateVehicleStats(shown, currentLinePassage, lastLineVehicles);
  updateLineIncidentStatus(stalledCount);
}

// Small per-line, per-direction recap shown below the map as a table: one
// row per direction (see summarizeByDirection), so "2 vers X, 4 vers Y"
// reads at a glance instead of just a single total. `allLineVehicles`, when
// given, is the line's full set (before the direction filter) and is used
// only to label the direction checkboxes.
function updateVehicleStats(vehicles, passage, allLineVehicles = vehicles) {
  updateDirectionLabels(allLineVehicles);

  const table = document.getElementById("vehicle-stats");
  const body = document.getElementById("vehicle-stats-body");
  body.innerHTML = "";
  if (vehicles.length === 0) {
    table.hidden = true;
    return;
  }
  const noun = passage.mode === "tram" ? "tram" : "bus";
  const vehicleCount = (count) => `${count} ${noun}${count > 1 ? "s" : ""}`;

  setStatsHeader("Sens", "Vehicules");
  document.getElementById("vehicle-stats-caption").textContent =
    `${vehicleCount(vehicles.length)} en circulation`;

  for (const direction of summarizeByDirection(vehicles)) {
    const row = document.createElement("tr");
    const sensCell = document.createElement("td");
    // Destination labels come straight from TBM's live feed -- textContent
    // rather than innerHTML so nothing in there is ever parsed as markup.
    sensCell.textContent = direction.label ? `Vers ${direction.label}` : "Sens inconnu";
    const countCell = document.createElement("td");
    countCell.textContent = String(direction.count);
    row.append(sensCell, countCell);
    body.appendChild(row);
  }
  table.hidden = false;
}

// Per-line recap for the fleet ("every tram"/"every bus") map: one row per
// line that currently has a vehicle out, "A ... 6", ordered like the home
// line list (tram A-F, then buses; a route the static line list doesn't know
// yet comes last as "?"). A small colour dot ties each row to its markers.
function updateFleetStats(vehicles, context) {
  const table = document.getElementById("vehicle-stats");
  const body = document.getElementById("vehicle-stats-body");
  body.innerHTML = "";
  if (vehicles.length === 0) {
    table.hidden = true;
    return;
  }
  const modeLabel = context.mode === "tram" ? "trams" : "bus";

  setStatsHeader("Ligne", context.mode === "tram" ? "Trams" : "Bus");
  document.getElementById("vehicle-stats-caption").textContent =
    `${vehicles.length} ${modeLabel} en circulation`;

  const rows = countByRoute(vehicles).map(({ routeId, count }) => {
    const line = routeId === null ? null : context.linesById.get(routeId);
    return {
      code: line ? line.code : "?",
      color: line ? passageAccentColor(lineAsPassage(line)) : DEFAULT_LINE_COLOR,
      known: Boolean(line),
      count,
    };
  });
  rows.sort((a, b) => {
    if (a.known !== b.known) return a.known ? -1 : 1;
    return a.code.localeCompare(b.code, "fr", { numeric: true });
  });

  for (const r of rows) {
    const row = document.createElement("tr");
    const lineCell = document.createElement("td");
    const dot = document.createElement("span");
    dot.className = "line-dot";
    dot.style.background = r.color;
    lineCell.append(dot, document.createTextNode(` ${r.code}`));
    const countCell = document.createElement("td");
    countCell.textContent = String(r.count);
    row.append(lineCell, countCell);
    body.appendChild(row);
  }
  table.hidden = false;
}

// --- below-the-map tabs: "Tous" (the recap) plus one "next stops" tab per
// vehicle the user has double-tapped. detailTabs maps a vehicle id to its
// created DOM: { tabBtn, pane, headerEl, statusEl, listEl, renderToken }.
// activeDetailId is the vehicle whose tab is showing, or null for "Tous".

const detailTabs = new Map();
let activeDetailId = null;

function selectTab(vehicleId) {
  activeDetailId = vehicleId;
  const onAll = vehicleId === null;
  const allBtn = document.getElementById("tab-vehicles");
  allBtn.classList.toggle("is-active", onAll);
  allBtn.setAttribute("aria-selected", String(onAll));
  document.getElementById("pane-vehicles").hidden = !onAll;
  for (const [id, tab] of detailTabs) {
    const on = id === vehicleId;
    tab.tabBtn.classList.toggle("is-active", on);
    tab.tabBtn.setAttribute("aria-selected", String(on));
    tab.pane.hidden = !on;
  }
}

function closeDetailTab(vehicleId) {
  const tab = detailTabs.get(vehicleId);
  if (!tab) return;
  tab.renderToken += 1; // drop any in-flight render for it
  tab.tabBtn.remove();
  tab.pane.remove();
  detailTabs.delete(vehicleId);
  if (activeDetailId === vehicleId) selectTab(null);
}

function closeAllDetailTabs() {
  for (const id of [...detailTabs.keys()]) closeDetailTab(id);
  selectTab(null);
}

// Run when a map (re)opens or closes so stale vehicles never linger.
function resetMapTabs() {
  closeAllDetailTabs();
  document.getElementById("map-tabs").hidden = false;
}

// The short name shown on a detail tab: the vehicle's fleet number (the part
// after the "operator:" prefix in its GTFS-RT id), or the raw id.
function vehicleShortName(vehicle) {
  const id = vehicle.id || "";
  return id.includes(":") ? id.slice(id.lastIndexOf(":") + 1) : id || "?";
}

// Builds a vehicle's tab button (name + close "x") and its empty pane.
function createDetailTab(vehicle) {
  const tabBtn = document.createElement("button");
  tabBtn.type = "button";
  tabBtn.className = "tab";
  tabBtn.setAttribute("role", "tab");
  const name = document.createElement("span");
  name.textContent = vehicleShortName(vehicle);
  const close = document.createElement("span");
  close.className = "tab-close";
  close.title = "Fermer";
  close.textContent = "×";
  tabBtn.append(name, close);
  tabBtn.addEventListener("click", () => {
    selectTab(vehicle.id);
    renderVehicleDetail(vehicle.id);
    syncMapUrl();
  });
  close.addEventListener("click", (event) => {
    event.stopPropagation();
    closeDetailTab(vehicle.id);
    syncMapUrl();
  });
  document.getElementById("tab-bar").appendChild(tabBtn);

  const pane = document.createElement("div");
  pane.className = "tab-pane";
  pane.setAttribute("role", "tabpanel");
  pane.hidden = true;
  const headerEl = document.createElement("p");
  headerEl.className = "detail-header";
  const statusEl = document.createElement("p");
  statusEl.className = "status";
  statusEl.hidden = true;
  const listEl = document.createElement("ol");
  listEl.className = "detail-stops";
  pane.append(headerEl, statusEl, listEl);
  document.getElementById("map-tabs").appendChild(pane);

  const tab = { tabBtn, pane, headerEl, statusEl, listEl, renderToken: 0 };
  detailTabs.set(vehicle.id, tab);
  return tab;
}

// Double-tapping a vehicle opens (or re-focuses) its "next stops" tab.
function openVehicleDetail(vehicleId) {
  const entry = activeVehicles.find((e) => e.vehicle.id === vehicleId);
  if (!entry) return;
  if (!detailTabs.has(vehicleId)) createDetailTab(entry.vehicle);
  selectTab(vehicleId);
  renderVehicleDetail(vehicleId);
  syncMapUrl();
}

// "dans 3 min (14:07)" -- the trip-updates feed's own predicted arrival,
// with a relative countdown for anything within the hour.
function formatEta(date, nowMs) {
  const hm = formatTime(date).slice(0, 5);
  const mins = Math.round((date.getTime() - nowMs) / 60000);
  if (mins <= 0) return `imminent (${hm})`;
  if (mins < 60) return `${mins} min (${hm})`;
  return hm;
}

// Fills one vehicle's detail pane: destination + running delay, then the
// trip's still-upcoming stops with an ETA each. Re-run for every open tab on
// each refresh (the feed fetch is cached ~15s so this is one request total).
async function renderVehicleDetail(vehicleId) {
  const tab = detailTabs.get(vehicleId);
  if (!tab) return;
  const { headerEl, statusEl, listEl } = tab;
  const entry = activeVehicles.find((e) => e.vehicle.id === vehicleId);

  if (!entry) {
    statusEl.textContent = "Ce vehicule n'est plus en circulation.";
    statusEl.hidden = false;
    return;
  }
  const { vehicle } = entry;
  const { fallbackLabel } = vehicleStyle(vehicle);
  headerEl.textContent = vehicle.label || fallbackLabel;

  if (!vehicle.tripId) {
    statusEl.textContent = "Prochains arrets indisponibles pour ce vehicule.";
    statusEl.hidden = false;
    listEl.innerHTML = "";
    return;
  }

  const token = ++tab.renderToken;
  let trip;
  try {
    trip = await fetchTripStops(vehicle.tripId);
  } catch (err) {
    console.error("Impossible de charger les prochains passages :", err);
    if (detailTabs.get(vehicleId)?.renderToken === token) {
      statusEl.textContent = "Prochains passages momentanement indisponibles.";
      statusEl.hidden = false;
    }
    return;
  }
  // The tab may have been closed, or a newer render started, while this was
  // in flight.
  if (detailTabs.get(vehicleId)?.renderToken !== token) return;

  if (trip && trip.delaySec !== null && Math.abs(trip.delaySec) >= 60) {
    const late = trip.delaySec > 0;
    const delayEl = document.createElement("span");
    delayEl.className = `detail-delay ${late ? "late" : "early"}`;
    delayEl.textContent = ` · ${late ? "+" : "−"}${Math.round(Math.abs(trip.delaySec) / 60)} min`;
    headerEl.appendChild(delayEl);
  }

  if (!trip || trip.stops.length === 0) {
    statusEl.textContent = "Aucun prochain arret annonce pour ce trajet.";
    statusEl.hidden = false;
    listEl.innerHTML = "";
    return;
  }

  statusEl.hidden = true;
  listEl.innerHTML = "";
  const nowMs = Date.now();
  for (const stop of trip.stops) {
    const li = document.createElement("li");
    const name = document.createElement("span");
    // Stop names come from the loaded SIRI stop list (currentStopNames);
    // fall back to the raw id for a stop the open line's list doesn't cover.
    name.textContent = (stop.stopId && currentStopNames.get(stop.stopId)) || `Arret ${stop.stopId ?? "?"}`;
    const eta = document.createElement("span");
    eta.className = "eta";
    const when = stop.arrival ?? stop.departure;
    eta.textContent = when ? formatEta(when, nowMs) : "heure inconnue";
    li.append(name, eta);
    listEl.appendChild(li);
  }
}

function renderOpenDetailTabs() {
  for (const id of detailTabs.keys()) renderVehicleDetail(id);
}

// Rebuilds the vehicle markers layer from a fresh vehicle list, matched by
// id against the previous refresh's markers so a vehicle already on screen
// keeps the same marker -- and so its open tooltip, follow ring and
// in-flight position transition survive -- instead of being torn down and
// rebuilt from scratch every refresh. Shared between single-line mode and
// the fleet ("every tram"/"every bus") map: vehicleStyle(vehicle) resolves
// each vehicle's own letter/color/fallback label, which differs per vehicle
// in fleet mode since several lines show at once. Returns how many of the
// given vehicles are currently stalled.
function syncVehicleMarkers(vehicles) {
  const previousById = new Map(activeVehicles.filter((entry) => entry.vehicle.id).map((entry) => [entry.vehicle.id, entry]));
  const seenIds = new Set();
  const nextActiveVehicles = [];
  const mapScale = lineMap ? scaleForZoom(lineMap.getZoom()) : 1;

  for (const vehicle of vehicles) {
    const isFollowed = Boolean(vehicle.id) && vehicle.id === followedVehicleId;
    const previous = vehicle.id ? previousById.get(vehicle.id) : null;
    if (vehicle.id) seenIds.add(vehicle.id);

    // How long this vehicle has been continuously stopped, carried forward
    // across refreshes (matched by id) rather than reset every time. The
    // very first time it's noticed not actually moving, the clock starts
    // from its own last reported fix rather than from right now (see
    // earliestStillSince) -- otherwise reopening this line (or just
    // reloading the page) would reset a vehicle that's already been stuck
    // for a while back to a fresh STALLED_THRESHOLD_MS countdown.
    const stalledSince = trackStalledSince(
      isActuallyMoving(vehicle),
      previous?.stalledSince ?? null,
      earliestStillSince(vehicle.timestamp?.getTime() ?? null, Date.now()),
    );
    const vehicleIsStalled = isStalled(stalledSince, Date.now(), STALLED_THRESHOLD_MS);

    const { letter, color, fallbackLabel } = vehicleStyle(vehicle);
    const icon = vehicleDivIcon(letter, color, vehicle.moving, isFollowed, vehicleIsStalled, vehicle.bearing, mapScale);

    let marker;
    let transition = null;
    if (previous) {
      marker = previous.marker;
      // Ease from wherever the marker is actually displayed right now
      // (its dead-reckoned estimate) to this fresh fix, rather than
      // jumping straight to it -- animateVehicles() blends the two over
      // POSITION_TRANSITION_MS.
      const current = marker.getLatLng();
      transition = { from: [current.lat, current.lng], start: Date.now() };
      marker.setIcon(icon);
      marker.setTooltipContent(vehicleTooltip(vehicle, fallbackLabel, vehicleIsStalled, stalledSince));
    } else {
      marker = L.marker([vehicle.latitude, vehicle.longitude], { icon })
        // A fixed direction (rather than Leaflet's default "auto", which
        // picks left/right based on space around the marker) matters most
        // for a followed vehicle: it sits pinned at the map's center, so
        // "auto" would otherwise flip sides on the smallest jitter.
        .bindTooltip(vehicleTooltip(vehicle, fallbackLabel, vehicleIsStalled, stalledSince), {
          direction: "top",
          offset: [0, -14],
          className: "vehicle-tooltip",
        })
        .addTo(vehicleLayer);
      if (vehicle.id) {
        // Single tap follows the vehicle; a quick second tap opens its "next
        // stops" tab. Detecting the double tap off Leaflet's own `dblclick`
        // proved unreliable (touch, and the map's own double-tap zoom
        // swallowing it), so it's timed off plain `click` here.
        marker.on("click", () => {
          const now = Date.now();
          if (now - (lastVehicleTapAt.get(vehicle.id) ?? 0) < DOUBLE_TAP_MS) {
            lastVehicleTapAt.delete(vehicle.id);
            setFollowedVehicle(vehicle.id); // cancel the first tap's follow toggle
            openVehicleDetail(vehicle.id);
          } else {
            lastVehicleTapAt.set(vehicle.id, now);
            setFollowedVehicle(vehicle.id);
          }
        });
      }
    }
    // A freshly (re)opened tooltip so the selection reads as continuous
    // across refreshes instead of closing and reopening.
    if (isFollowed) marker.openTooltip();

    nextActiveVehicles.push({
      vehicle,
      marker,
      transition,
      stalledSince,
      isStalled: vehicleIsStalled,
      // The direction-arrow element inside this marker's own icon, kept
      // around so animateVehicles() can rotate it every frame directly
      // (see there) rather than only on real refreshes -- setIcon just
      // replaced the icon DOM node, so this has to be re-queried now
      // rather than reused from the previous entry.
      headingEl: marker.getElement()?.querySelector(".vehicle-heading") ?? null,
      // Carried forward across refreshes so animateVehicles() can tell how
      // far (and which way) the dead-reckoned estimate actually moved since
      // last frame, instead of resetting to "no movement yet" every
      // refresh.
      lastEstimatedPosition: previous?.lastEstimatedPosition ?? null,
      // Distance to the line's own closest stop actually ahead of this
      // vehicle at this last known fix -- animateVehicles() uses it so a
      // fast vehicle's estimated position never creeps past a stop it's
      // about to reach before its next fix. Always null in fleet mode
      // (no single line's stops are loaded there), which simply means no
      // braking is applied -- the same graceful fallback as a line whose
      // own route shape/stops didn't check out.
      nearestStopMeters: distanceToStopAhead([vehicle.latitude, vehicle.longitude], vehicle.bearing, currentStopPoints),
    });
  }

  // Vehicles from the previous refresh that no longer appear (finished
  // service, or a matched marker was already reused above) get removed.
  for (const [id, entry] of previousById) {
    if (!seenIds.has(id)) vehicleLayer.removeLayer(entry.marker);
  }
  // Vehicles with no id could never be matched for reuse; the old ones
  // among them are stale copies still sitting on the layer.
  for (const entry of activeVehicles) {
    if (!entry.vehicle.id) vehicleLayer.removeLayer(entry.marker);
  }

  activeVehicles = nextActiveVehicles;
  return nextActiveVehicles.filter((entry) => entry.isStalled).length;
}

async function refreshVehicles() {
  if (!vehicleLayer) return;
  if (currentLinePassage) {
    const passage = currentLinePassage;
    try {
      const vehicles = await fetchVehiclePositions(passage.lineRef);
      // The user may have switched to a different line (or closed the map)
      // while this fetch was in flight -- drop the response rather than
      // paint another line's vehicles onto the one now showing.
      if (currentLinePassage?.lineRef !== passage.lineRef) return;
      // TBM's GTFS-RT feed occasionally mistags a vehicle with the wrong
      // route_id -- it then reports a real position, just nowhere near this
      // line's own stops. Drop it rather than show it confidently in the
      // wrong place.
      const filtered = vehicles.filter((vehicle) =>
        isNearAnyPoint([vehicle.latitude, vehicle.longitude], currentStopPoints, VEHICLE_STOP_DISTANCE_METERS),
      );
      lastLineVehicles = filtered;
      const shown = filtered.filter(directionShown);
      const stalledCount = syncVehicleMarkers(shown);
      updateVehicleStats(shown, passage, filtered);
      updateLineIncidentStatus(stalledCount);
      renderOpenDetailTabs();
    } catch (err) {
      console.error("Impossible de charger les positions des vehicules :", err);
    }
    return;
  }
  if (currentFleetContext) {
    const context = currentFleetContext;
    try {
      const rawVehicles = await fetchVehiclePositionsForRoutes(new Set(context.linesById.keys()));
      // The user may have switched mode (or closed the map) while this
      // fetch was in flight.
      if (currentFleetContext !== context) return;
      // TBM's GTFS-RT feed occasionally mistags a vehicle with the wrong
      // route_id -- it then reports a real position, just nowhere near the
      // stops of the line it claims to be on. Single-line mode already
      // drops these against that line's own stops; here each vehicle is
      // checked against its own claimed line's stops instead, since the
      // fleet map mixes many. A line with no stops on file yet (still
      // loading, fetch failed, or FLEET_MAP_MAX_LINES was exceeded) isn't
      // filtered -- better to show a vehicle we can't verify than to hide
      // it outright.
      const vehicles = rawVehicles.filter((vehicle) => {
        const stopPoints = fleetStopPointsByRoute.get(vehicle.routeId);
        return !stopPoints || isNearAnyPoint([vehicle.latitude, vehicle.longitude], stopPoints, VEHICLE_STOP_DISTANCE_METERS);
      });
      // Frame the view around every vehicle actually running right now,
      // rather than a fixed Bordeaux-center guess -- once, on the first
      // real fetch after opening, not every refresh after that (which
      // would keep undoing the user's own pan/zoom).
      if (!fleetMapBoundsFitted && vehicles.length > 0 && lineMap) {
        lineMap.fitBounds(
          vehicles.map((vehicle) => [vehicle.latitude, vehicle.longitude]),
          { padding: [30, 30], maxZoom: FULL_MAP_ZOOM },
        );
        fleetMapBoundsFitted = true;
      }
      syncVehicleMarkers(vehicles);
      // The running count lives in the recap caption below the map
      // (updateFleetStats); #map-status stays for load errors only.
      updateFleetStats(vehicles, context);
      renderOpenDetailTabs();
    } catch (err) {
      console.error("Impossible de charger les positions des vehicules :", err);
    }
  }
}

// Between real refreshes, glides every vehicle's marker toward its
// estimated current position (dead-reckoned from its last fix's speed and
// bearing, following the line's own route shape when one is trusted) so the
// map reads as continuously live rather than updating in visible jumps every
// REFRESH_INTERVAL_MS. Runs on requestAnimationFrame rather than a
// fixed-interval timer so the motion is as smooth as the display can
// render, not stepped.
// Also, when a vehicle is being followed (see refreshVehicles), keeps it
// centered on every frame as it moves -- setView with animate:false snaps
// straight to the new center instead of stacking a pan transition on top
// of one already running from the previous frame.
// A dead-reckoned vehicle following a route polyline curves through turns
// between real GPS fixes (see estimateVehiclePosition), but the arrow's
// rotation was until now only set once per real refresh from the vehicle's
// raw reported bearing -- it stayed frozen at that same angle through
// REFRESH_INTERVAL_MS worth of on-screen curving, most noticeably wrong
// right where a vehicle actually turns. Ignore movements smaller than this
// (meters) when deriving a frame's heading -- floating-point noise on a
// stopped vehicle's unchanging position, not an actual direction.
const HEADING_UPDATE_MIN_METERS = 0.2;

function animateVehicles() {
  const now = Date.now();
  for (const entry of activeVehicles) {
    const { vehicle, marker, nearestStopMeters, transition } = entry;
    const estimated = estimateVehiclePosition(vehicle, now, { nearestStopMeters, routePolylines: currentRoutePolylines });
    let position = estimated;
    if (transition) {
      const t = (now - transition.start) / POSITION_TRANSITION_MS;
      if (t >= 1) {
        entry.transition = null;
      } else {
        position = lerpLatLng(transition.from, estimated, t);
      }
    }
    marker.setLatLng(position);

    // Heading is derived from the dead-reckoned estimate's own progress,
    // not from the displayed (possibly still transitioning) position: when
    // a fresh real fix lands behind where the marker had drifted to (it
    // overshot, or the route-following projection corrects itself), the
    // POSITION_TRANSITION_MS blend eases the *displayed* dot backwards for
    // a moment -- using that for heading would flip the arrow to point the
    // wrong way for the whole transition instead of reflecting the
    // vehicle's actual direction of travel.
    if (entry.headingEl && entry.lastEstimatedPosition) {
      const moved = distanceMeters(entry.lastEstimatedPosition, estimated);
      if (moved >= HEADING_UPDATE_MIN_METERS) {
        const frameBearing = bearingBetween(entry.lastEstimatedPosition, estimated);
        // A fresh real fix can land behind where the previous refresh's
        // estimate had walked to (an overshoot correcting itself), and
        // projecting onto a route polyline through a tight curve can
        // briefly snap to a different nearby point on it -- either one
        // shows up as a single frame's heading swinging sharply away from
        // the vehicle's own last reported GPS bearing. Ignoring those (and
        // keeping whatever heading was already showing) avoids the arrow
        // flipping to face backward for a frame instead of reflecting the
        // vehicle's real direction of travel.
        if (vehicle.bearing === null || angleBetweenBearings(frameBearing, vehicle.bearing) <= 100) {
          entry.headingEl.style.transform = `rotate(${frameBearing}deg)`;
        }
      }
    }
    entry.lastEstimatedPosition = estimated;

    if (vehicle.id && vehicle.id === followedVehicleId) {
      lineMap.setView(position, lineMap.getZoom(), { animate: false });
    }
  }
  vehicleAnimationFrame = requestAnimationFrame(animateVehicles);
}

// Recenters the map on the user's live position once geolocation resolves,
// keeping whatever zoom the route/stops fit already picked. Marked directly
// on the map object (not one of the layer groups openLineMap() clears) so it
// survives switching lines; a request id discards a stale fix if the user
// switches lines again before it resolves. Silent on failure/denial: this is
// a progressive enhancement, not something worth showing an error for.
function centerOnUserLocation(map) {
  if (!navigator.geolocation) return;
  const requestId = ++geoRequestId;
  navigator.geolocation.getCurrentPosition(
    (position) => {
      if (requestId !== geoRequestId) return;
      const userPoint = [position.coords.latitude, position.coords.longitude];
      if (userLocationMarker) userLocationMarker.remove();
      userLocationMarker = L.circleMarker(userPoint, {
        radius: 8,
        color: "#ffffff",
        weight: 2,
        fillColor: "#1a73e8",
        fillOpacity: 1,
      })
        .bindTooltip("Vous etes ici")
        .addTo(map);
      // Keep the whole displayed line in view alongside the user's own
      // position, rather than recentering tightly on just them -- if the
      // user is some distance from the line, that would otherwise pan its
      // route/stops/vehicles out of view entirely. Falls back to a plain
      // recenter when there's no single line's own points to keep in frame
      // (the fleet map, or a line whose stops/shape didn't load).
      const linePoints = currentStopPoints.length > 0 ? currentStopPoints : currentRoutePolylines.flat();
      if (linePoints.length > 0) {
        map.fitBounds([...linePoints, userPoint], { padding: [20, 20] });
      } else {
        map.setView(userPoint, map.getZoom());
      }
    },
    (err) => {
      console.warn("Geolocalisation indisponible :", err.message);
      if (requestId !== geoRequestId) return;
      // Silent failure used to mean tapping the recenter button did nothing
      // visible at all -- most often because the browser already denied
      // this site location access on an earlier visit, so it never even
      // shows the OS permission prompt again. Falling back to fitting the
      // line itself gives the button something to actually do even without
      // location: not a recenter on "you", but still a useful "show me the
      // whole line" reset.
      const statusEl = document.getElementById("map-status");
      if (statusEl) {
        statusEl.textContent =
          err.code === err.PERMISSION_DENIED
            ? "Localisation refusee pour ce site -- verifie les autorisations de position dans les reglages de ton navigateur."
            : "Position indisponible pour le moment.";
      }
      const linePoints = currentStopPoints.length > 0 ? currentStopPoints : currentRoutePolylines.flat();
      if (linePoints.length > 0) map.fitBounds(linePoints, { padding: [20, 20] });
    },
    { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 },
  );
}

// restore, when given (only ever by init() reopening a bookmarked/refreshed
// URL), carries a previously-saved { zoom, lat, lng, veh, active } to put
// the map back exactly where it was instead of re-fitting to the line and
// starting with no detail tabs open (see syncMapUrl).
async function openLineMap(passage, restore = null) {
  // Opening a line is async (stops, then shape, both fetched over the
  // network); if the user switches to another line before those resolve, a
  // late response must not paint its stops/route onto the line now showing.
  // Each call gets its own id and checks after every await that it's still
  // the most recent one before touching any layer.
  const requestId = ++lineMapRequestId;
  document.getElementById("map-title").textContent = `${passage.mode === "tram" ? "Tram" : "Bus"} ${passage.lineCode}`;
  const statusEl = document.getElementById("map-status");
  statusEl.textContent = "";
  document.getElementById("line-incident").hidden = true;
  document.getElementById("vehicle-stats").hidden = true;
  resetMapTabs();
  resetDirectionFilter(true);
  // The line list opens the map straight from search; a passage badge opens
  // it from the board. "Retour" should go back to whichever that was --
  // switching over from the same line's stops list is just another view of
  // it, so that keeps whatever the stops list would have gone back to.
  const openedFrom = Object.keys(screens).find((key) => !screens[key].hidden);
  if (openedFrom !== "stops") mapReturnScreen = openedFrom ?? "search";
  document.getElementById("map-to-stops").hidden = false;
  showScreen("map");
  syncUrl({ line: passage.lineRef });
  const map = ensureLineMap();
  // The map container was hidden (display:none) until showScreen ran just
  // above, so Leaflet needs a nudge to pick up its now-real size.
  requestAnimationFrame(() => map.invalidateSize());
  // A single line's own route/stops always show regardless of zoom -- but
  // the fleet map's zoom gating (applyZoomScale) may have detached these
  // same shared layers from the map entirely if it was open last at a low
  // zoom, and nothing since re-attached them. Without this, a line opened
  // right after visiting the fleet map would draw its route onto a layer
  // that's silently not on the map at all.
  if (!map.hasLayer(lineMapLayer)) map.addLayer(lineMapLayer);
  if (!map.hasLayer(stopMarkersLayer)) map.addLayer(stopMarkersLayer);

  currentLinePassage = passage;
  currentFleetContext = null;
  followedVehicleId = null;
  lineMapLayer.clearLayers();
  stopMarkersLayer.clearLayers();
  vehicleLayer.clearLayers();
  activeVehicles = [];

  const color = passageAccentColor(passage);
  // Tints the direction filter chips in the line's own color.
  screens.map.style.setProperty("--line-color", color);

  let stops = [];
  try {
    stops = await client.stopsForLine(passage.lineRef);
  } catch (err) {
    console.error("Impossible de charger les arrets de la ligne :", err);
  }
  if (requestId !== lineMapRequestId) return;
  const stopPoints = stops.map((stop) => [stop.latitude, stop.longitude]);
  currentStopNames = new Map(
    stops.map((stop) => [stopNumericId(stop.ref), stop.name]).filter(([id]) => id !== null),
  );
  currentStopPoints = stopPoints;

  let routeBounds = [];
  currentRoutePolylines = [];
  try {
    const shapes = await fetchLineShapes(passage.lineRef);
    const shapePoints = shapes.flatMap((shape) => shape.latLngs);
    // Bordeaux Metropole's open data frequently tags a route shape with the
    // wrong line id -- if it doesn't actually pass near most of this line's
    // own stops, it's not this line's route: skip drawing it rather than
    // show a confidently wrong path. shapeCoversStops already returns false
    // for an empty shapePoints array (no shape records at all for this
    // line), so that case shows the same message instead of silently
    // drawing nothing with no explanation.
    if (!shapeCoversStops(shapePoints, stopPoints)) {
      statusEl.textContent = "Trace indisponible pour cette ligne";
    } else {
      for (const shape of shapes) {
        L.polyline(shape.latLngs, {
          color,
          weight: ROUTE_WEIGHT,
          // Faded enough that a same-colored vehicle marker sitting on the
          // route still stands out against it.
          opacity: shape.direction === "retour" ? 0.3 : 0.5,
        }).addTo(lineMapLayer);
      }
      routeBounds = shapePoints;
      currentRoutePolylines = shapes.map((shape) => shape.latLngs);
    }
  } catch (err) {
    console.error("Impossible de charger le trace de la ligne :", err);
    // A network hiccup fetching the shape (more likely on a spotty mobile
    // connection) used to fail this completely silently -- stops and
    // vehicles still loaded fine (separate fetches), so the map looked
    // normal except for a route that just never appeared, with nothing
    // explaining why.
    statusEl.textContent = "Trace indisponible pour cette ligne (erreur reseau)";
  }
  if (requestId !== lineMapRequestId) return;

  for (const stop of stops) {
    L.circleMarker([stop.latitude, stop.longitude], {
      // A touch larger than the route polyline with a crisper white ring, so
      // stops read clearly against the line rather than blending into it.
      radius: STOP_RADIUS,
      color: "#ffffff",
      weight: STOP_STROKE,
      fillColor: color,
      fillOpacity: 1,
    })
      .bindTooltip(stop.name)
      .addTo(stopMarkersLayer);
  }
  // Fit to whichever points are actually trustworthy: the route when it
  // checked out, otherwise the stops so the map still lands on the line.
  // fitBounds on a whole line lands quite wide; nudge in a step so it opens
  // closer to street level. Geolocation is never requested automatically
  // until the user has pressed the recenter button at least once (see
  // autoRecenterOnOpen below) -- opening a line used to always silently
  // request location on its own (permission prompts, denials, and slow/
  // failed fixes included) for a recenter the user hadn't asked for yet.
  //
  // This must run before applyZoomScale(): on a brand new map (the very
  // first one opened this session) nothing has ever called setView/
  // fitBounds yet, and applyZoomScale() (via renderQuartierLabels()) calls
  // getBounds(), which Leaflet throws on until the map has a view at all
  // ("Set map center and zoom first."). That exception used to abort the
  // rest of this function silently -- no route, no vehicles, no refresh
  // loop -- on every fresh page load, recovering only once something else
  // (the recenter button) gave the map its first view.
  if (restore) {
    map.setView([restore.lat, restore.lng], restore.zoom, { animate: false });
  } else {
    const fitPoints = routeBounds.length > 0 ? routeBounds : stopPoints;
    if (fitPoints.length > 0) {
      map.fitBounds(fitPoints, { padding: [20, 20], animate: false });
      map.setZoom(Math.min(map.getMaxZoom(), map.getZoom() + LINE_FIT_ZOOM_IN), { animate: false });
    }
  }
  applyZoomScale();
  // Once the user has opted in via the recenter button, keep recentering
  // automatically on every line switch too -- permission is already
  // granted by then, so this never shows a fresh prompt, it just saves
  // having to press the button again for every single line after the
  // first. Skipped when restoring a saved view -- that already picked a
  // deliberate position, which an automatic recenter would just override.
  if (!restore && autoRecenterOnOpen) centerOnUserLocation(map);

  // Awaited (rather than fire-and-forget like every later refresh) only so
  // a saved vehicle detail tab below has activeVehicles to reopen against.
  await refreshVehicles();
  if (vehicleRefreshTimer) clearInterval(vehicleRefreshTimer);
  vehicleRefreshTimer = setInterval(refreshVehicles, REFRESH_INTERVAL_MS);
  if (vehicleAnimationFrame) cancelAnimationFrame(vehicleAnimationFrame);
  vehicleAnimationFrame = requestAnimationFrame(animateVehicles);

  if (restore?.veh.length > 0) {
    for (const id of restore.veh) openVehicleDetail(id); // no-ops for a vehicle no longer running
    selectTab(restore.active === "all" ? null : restore.active);
  }
}

// Draws every line's route shapes + stop dots onto the fleet map, each in
// its own line colour, faded so live vehicles still read on top. Only for a
// handful of lines (see FLEET_MAP_MAX_LINES) -- fires one fetch pair per
// line. Also fills currentStopNames so vehicle tooltips can name stops here
// too. `guard()` returns false once a newer openFleetMap/openLineMap has
// started, so a slow response never paints onto the wrong screen.
async function drawFleetLines(linesByRef, guard) {
  await Promise.all(
    [...linesByRef.values()].map(async (line) => {
      const lineColor = passageAccentColor(lineAsPassage(line));
      const [shapes, stops] = await Promise.all([
        fetchLineShapes(line.ref).catch(() => []),
        client.stopsForLine(line.ref).catch(() => []),
      ]);
      if (!guard()) return;
      const numericLineId = lineNumericId(line.ref);
      if (numericLineId && stops.length > 0) {
        fleetStopPointsByRoute.set(numericLineId, stops.map((stop) => [stop.latitude, stop.longitude]));
      }
      for (const shape of shapes) {
        L.polyline(shape.latLngs, {
          color: lineColor,
          weight: ROUTE_WEIGHT,
          opacity: shape.direction === "retour" ? 0.25 : 0.4,
        }).addTo(lineMapLayer);
      }
      for (const stop of stops) {
        L.circleMarker([stop.latitude, stop.longitude], {
          radius: STOP_RADIUS,
          color: "#ffffff",
          weight: STOP_STROKE,
          fillColor: lineColor,
          fillOpacity: 1,
        })
          .bindTooltip(stop.name)
          .addTo(stopMarkersLayer);
        const numericId = stopNumericId(stop.ref);
        if (numericId !== null) currentStopNames.set(numericId, stop.name);
      }
    }),
  );
  if (guard()) applyZoomScale();
}

// Shows every vehicle of one mode (every tram, or every bus) at once,
// rather than a single line's -- opened by tapping the "Trams"/"Bus"
// heading on the home line list. For a small network (the trams) it also
// draws every line's route + stops for context (drawFleetLines); vehicles
// are still dead-reckoned in a straight line with no stop-approach braking,
// and there's no incident notice. The recap below the map lists vehicles
// per line (updateFleetStats) rather than per direction.
// restore: see openLineMap's own doc comment -- same idea, applied to the
// fleet map's placeholder view and fit-to-vehicles behavior instead.
async function openFleetMap(mode, restore = null) {
  const requestId = ++lineMapRequestId;
  document.getElementById("map-title").textContent = mode === "tram" ? "Tous les trams" : "Tous les bus";
  const statusEl = document.getElementById("map-status");
  statusEl.textContent = "";
  document.getElementById("line-incident").hidden = true;
  document.getElementById("vehicle-stats").hidden = true;
  resetMapTabs();
  resetDirectionFilter(false); // fleet map: "direction" isn't one thing across lines
  mapReturnScreen = Object.keys(screens).find((key) => !screens[key].hidden) ?? "search";
  document.getElementById("map-to-stops").hidden = true; // no single line's stops to list
  showScreen("map");
  syncUrl({ fleet: mode });
  const map = ensureLineMap();
  requestAnimationFrame(() => map.invalidateSize());

  currentLinePassage = null;
  followedVehicleId = null;
  lineMapLayer.clearLayers();
  stopMarkersLayer.clearLayers();
  vehicleLayer.clearLayers();
  activeVehicles = [];
  currentRoutePolylines = [];
  currentStopPoints = [];
  currentStopNames = new Map();

  let lines = [];
  let activeIds = null;
  try {
    [lines, activeIds] = await Promise.all([client.listLines(), getActiveRouteIds()]);
  } catch (err) {
    console.error("Impossible de charger les lignes :", err);
  }
  if (requestId !== lineMapRequestId) return;
  const modeLines = lines.filter((line) => line.mode === mode);
  const linesById = new Map(modeLines.map((line) => [lineNumericId(line.ref), line]));
  currentFleetContext = { mode, linesById };
  // Restoring a saved view already counts as "fitted" -- otherwise the
  // first vehicle fetch below would immediately re-fit to every vehicle's
  // coordinates and override the pan/zoom just restored.
  fleetMapBoundsFitted = Boolean(restore);
  fleetStopPointsByRoute = new Map();

  if (restore) {
    map.setView([restore.lat, restore.lng], restore.zoom, { animate: false });
  } else {
    // Placeholder view (Bordeaux-wide) until the first vehicle fetch lands
    // and refreshVehicles fits the view to every vehicle's own coordinates
    // instead -- centerOnUserLocation isn't called automatically here (it
    // would fight with that fit); the recenter button still calls it on
    // demand.
    map.setView([44.84, -0.58], 12);
  }

  // Only draw routes/stops for lines actually running right now, not the
  // full catalogue (~130+ bus lines, most idle at any given moment) --
  // otherwise buses would almost always blow past FLEET_MAP_MAX_LINES even
  // though a much smaller number are genuinely active. Falls back to every
  // catalogued line of this mode if activity couldn't be determined (see
  // getActiveRouteIds), same as the home screen's line list.
  const activeModeLines = activeIds ? modeLines.filter((line) => activeIds.has(lineNumericId(line.ref))) : modeLines;
  if (activeModeLines.length > 0 && activeModeLines.length <= FLEET_MAP_MAX_LINES) {
    const linesByRef = new Map(activeModeLines.map((line) => [line.ref, line]));
    drawFleetLines(linesByRef, () => requestId === lineMapRequestId && currentFleetContext?.mode === mode);
  }

  // Awaited (rather than fire-and-forget like every later refresh) only so
  // a saved vehicle detail tab below has activeVehicles to reopen against.
  await refreshVehicles();
  if (vehicleRefreshTimer) clearInterval(vehicleRefreshTimer);
  vehicleRefreshTimer = setInterval(refreshVehicles, REFRESH_INTERVAL_MS);
  if (vehicleAnimationFrame) cancelAnimationFrame(vehicleAnimationFrame);
  vehicleAnimationFrame = requestAnimationFrame(animateVehicles);

  if (restore?.veh.length > 0) {
    for (const id of restore.veh) openVehicleDetail(id); // no-ops for a vehicle no longer running
    selectTab(restore.active === "all" ? null : restore.active);
  }
}

function closeLineMap() {
  if (vehicleRefreshTimer) {
    clearInterval(vehicleRefreshTimer);
    vehicleRefreshTimer = null;
  }
  if (vehicleAnimationFrame) {
    cancelAnimationFrame(vehicleAnimationFrame);
    vehicleAnimationFrame = null;
  }
  activeVehicles = [];
  currentRoutePolylines = [];
  followedVehicleId = null;
  closeAllDetailTabs();
  currentLinePassage = null;
  currentFleetContext = null;
}

// ---------------------------------------------------------------------------
// Line stops screen: the line's stops in travel order, one direction at a
// time, drawn as a vertical line (like infotbm's own "Horaires" page for a
// line) with every vehicle currently running placed along it, and each
// stop's next passages. The data side lives in lineStops.js.

// The stop order and per-stop times come from SIRI's estimated-timetable,
// which changes slowly -- refreshed less often than vehicle positions
// (every REFRESH_INTERVAL_MS).
const STOPS_TIMETABLE_REFRESH_MS = 30000;
// Branch/variant patterns seen on earlier visits, per line + direction, so a
// branch with nothing running in the feed's ~1h window still shows (see
// lineStops.js mergeRememberedPatterns).
const STOPS_MEMORY_PREFIX = "tbm.lineStops.v1.";
const CONNECTIONS_SHOWN = 8; // connection badges per stop before a "+N"
const VEHICLE_MIN_GAP_PX = 20; // nudge apart vehicle labels closer than this

let stopsState = null;
let stopsRefreshTimer = null;
let stopsRequestId = 0;

function loadStopsMemory(lineRef, directionRef) {
  try {
    const raw = localStorage.getItem(`${STOPS_MEMORY_PREFIX}${lineRef}.${directionRef}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null; // corrupted entry or storage disabled: start from the live feed alone
  }
}

function saveStopsMemory(lineRef, directionRef, memory) {
  try {
    localStorage.setItem(`${STOPS_MEMORY_PREFIX}${lineRef}.${directionRef}`, JSON.stringify(memory));
  } catch {
    // storage full or disabled: the list just won't remember branches between visits
  }
}

function syncStopsUrl() {
  if (!stopsState) return;
  syncUrl({ line: stopsState.passage.lineRef, view: "stops", dir: stopsState.activeDir });
}

function closeLineStops() {
  stopsRequestId++; // drops a load still in flight (see openLineStops)
  if (stopsRefreshTimer) {
    clearInterval(stopsRefreshTimer);
    stopsRefreshTimer = null;
  }
  stopsState = null;
}

async function openLineStops(passage, { dir = null } = {}) {
  const openedFrom = Object.keys(screens).find((key) => !screens[key].hidden);
  // Switching over from the same line's map keeps wherever the map would
  // have gone back to -- they're two views of the same line.
  if (openedFrom !== "map") mapReturnScreen = openedFrom ?? "search";
  closeLineStops();
  // Loading is async; leaving the screen (closeLineStops) or opening another
  // line meanwhile bumps stopsRequestId, so a late response is dropped
  // rather than restarting a refresh loop for a screen no longer shown.
  const requestId = stopsRequestId;
  showScreen("stops");
  screens.stops.style.setProperty("--line-color", passageAccentColor(passage));

  const titleEl = document.getElementById("stops-title");
  titleEl.innerHTML = "";
  const badge = document.createElement("span");
  badge.className = "line-badge-round";
  badge.textContent = passage.lineCode;
  paintSolidBadge(badge, passage);
  titleEl.append(badge, document.createTextNode(passage.lineName || `${passage.mode === "tram" ? "Tram" : "Bus"} ${passage.lineCode}`));

  const statusEl = document.getElementById("stops-status");
  statusEl.textContent = "Chargement des arrets...";
  document.getElementById("stops-directions").innerHTML = "";
  document.getElementById("stops-diagram").innerHTML = "";
  syncUrl({ line: passage.lineRef, view: "stops", dir });

  let lines = [];
  let linePlatforms = [];
  let groups = [];
  try {
    [lines, linePlatforms, groups] = await Promise.all([
      client.listLines(),
      client.stopsForLine(passage.lineRef),
      client.listStops(),
    ]);
  } catch (err) {
    if (requestId === stopsRequestId) statusEl.textContent = `Erreur : ${err.message}`;
    return;
  }
  if (requestId !== stopsRequestId) return;

  const linesByRef = new Map(lines.map((line) => [line.ref, line]));
  const directions = linesByRef.get(passage.lineRef)?.directions?.length
    ? linesByRef.get(passage.lineRef).directions
    : [
        { ref: "0", name: "" },
        { ref: "1", name: "" },
      ];
  // A stop row opens that stop's board, and lists the other lines serving
  // it -- both come from the stop as search knows it (grouped by name).
  const groupByStopId = new Map();
  for (const group of groups) {
    for (const ref of group.refs) {
      const id = stopNumericId(ref);
      if (id) groupByStopId.set(id, group);
    }
  }

  const state = {
    passage,
    linesByRef,
    directions,
    activeDir: directions.some((direction) => direction.ref === dir) ? dir : directions[0].ref,
    models: new Map(), // directionRef -> buildDirection() result
    errors: new Map(), // directionRef -> message
    vehicles: [],
    timetableAt: 0,
    stopCoords: new Map(
      linePlatforms.map((stop) => [stopNumericId(stop.ref), [stop.latitude, stop.longitude]]).filter(([id]) => id),
    ),
    groupByStopId,
    renderedKey: null,
    rowsByKey: new Map(),
    segmentByKey: new Map(),
    vehicleEls: new Map(),
  };
  stopsState = state;
  syncStopsUrl();

  await refreshLineStops(true);
  if (stopsState !== state) return; // left (or switched line) while loading
  stopsRefreshTimer = setInterval(() => refreshLineStops(false), REFRESH_INTERVAL_MS);
}

async function refreshLineStops(forceTimetable = false) {
  const state = stopsState;
  if (!state) return;
  const lineRef = state.passage.lineRef;
  const wantTimetable = forceTimetable || Date.now() - state.timetableAt >= STOPS_TIMETABLE_REFRESH_MS;

  const [timetables, vehicles] = await Promise.all([
    wantTimetable
      ? Promise.allSettled(state.directions.map((direction) => client.estimatedTimetablePayload(lineRef, direction.ref)))
      : null,
    fetchVehiclePositions(lineRef).catch((err) => {
      console.error("Impossible de charger les positions des vehicules :", err);
      return null;
    }),
  ]);
  if (stopsState !== state) return;

  if (timetables) {
    state.timetableAt = Date.now();
    timetables.forEach((result, i) => {
      const directionRef = state.directions[i].ref;
      let journeys = null;
      try {
        if (result.status !== "fulfilled") throw result.reason;
        journeys = parseEstimatedTimetable(result.value);
        state.errors.delete(directionRef);
      } catch (err) {
        state.errors.set(directionRef, err?.message ?? "erreur reseau");
      }
      // A failed refresh keeps showing what was already there rather than
      // blanking the list.
      if (journeys === null && state.models.has(directionRef)) return;
      const model = buildDirection(journeys ?? [], loadStopsMemory(lineRef, directionRef));
      if (journeys?.length > 0) saveStopsMemory(lineRef, directionRef, model.memory);
      state.models.set(directionRef, model);
    });
  }
  if (vehicles) state.vehicles = vehicles;
  renderLineStops();
}

function directionPlacements(state, directionRef) {
  const model = state.models.get(directionRef);
  if (!model) return [];
  return placeVehicles(model, state.vehicles, { directionRef, stopCoords: state.stopCoords });
}

function renderDirectionTabs(state) {
  const tabsEl = document.getElementById("stops-directions");
  tabsEl.innerHTML = "";
  const vehicleWord = state.passage.mode === "tram" ? "tram" : "bus";
  state.directions.forEach((direction, i) => {
    const model = state.models.get(direction.ref);
    const termini = model ? diagramTermini(model.diagram).map((key) => model.names.get(key)) : [];
    const count = directionPlacements(state, direction.ref).length;

    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "direction-tab";
    tab.setAttribute("role", "tab");
    const active = direction.ref === state.activeDir;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));

    const caption = document.createElement("span");
    caption.className = "direction-tab-caption";
    caption.textContent = "Direction";
    const name = document.createElement("span");
    name.className = "direction-tab-name";
    name.textContent = termini.length > 0 ? termini.slice(0, 2).join(" / ") : direction.name || `Sens ${i + 1}`;
    const countEl = document.createElement("span");
    countEl.className = "direction-tab-count";
    countEl.textContent = count > 0 ? `${count} ${vehicleWord}${count > 1 && vehicleWord === "tram" ? "s" : ""} en ligne` : "";
    tab.append(caption, name, countEl);

    tab.addEventListener("click", () => {
      if (state.activeDir === direction.ref) return;
      state.activeDir = direction.ref;
      renderLineStops();
      // The other direction runs the line the other way round: start it
      // from its own first stop rather than mid-list.
      document.getElementById("stops-diagram").scrollTop = 0;
      window.scrollTo({ top: 0 });
      syncStopsUrl();
    });
    tabsEl.appendChild(tab);
  });
}

function renderLineStops() {
  const state = stopsState;
  if (!state) return;
  renderDirectionTabs(state);

  const statusEl = document.getElementById("stops-status");
  const diagramEl = document.getElementById("stops-diagram");
  const model = state.models.get(state.activeDir);
  const error = state.errors.get(state.activeDir);
  const segments = model?.diagram.segments ?? [];

  if (segments.length === 0) {
    diagramEl.innerHTML = "";
    state.renderedKey = null;
    state.vehicleEls.clear();
    statusEl.textContent = error
      ? `Erreur : ${error}`
      : "Aucun passage prevu dans ce sens pour le moment -- la liste des arrets s'affichera des qu'un vehicule y sera annonce.";
    return;
  }

  if (error) {
    statusEl.textContent = "Temps reel momentanement indisponible -- derniers horaires connus.";
  } else if (!segments.some((segment) => segment.live)) {
    statusEl.textContent = "Aucun vehicule annonce dans ce sens pour le moment (arrets d'apres les derniers passages connus).";
  } else {
    statusEl.textContent = "";
  }

  // Rebuilt only when the diagram itself changes (another direction, a
  // branch appearing...), so a routine refresh doesn't reset the list's
  // scroll position -- times and vehicles are updated in place below.
  const key = `${state.activeDir}|${segments.map((segment) => `${segment.kind}:${segment.live}:${segment.stops.join(">")}`).join("|")}`;
  if (key !== state.renderedKey) {
    buildStopsDiagram(state, model);
    state.renderedKey = key;
  }
  updateStopTimes(state, model);
  updateDiagramVehicles(state);
}

function branchLabel(segment, model) {
  const first = model.names.get(segment.stops[0]);
  const last = model.names.get(segment.stops[segment.stops.length - 1]);
  if (segment.kind === "start") return `Branche ${first}`;
  if (segment.kind === "end") return `Branche ${last}`;
  return `Variante par ${first}`;
}

function sortConnections(lines) {
  return lines.slice().sort((a, b) => {
    if (a.mode !== b.mode) return a.mode === "tram" ? -1 : 1;
    return a.code.localeCompare(b.code, "fr", { numeric: true });
  });
}

function stopGroupForKey(state, model, key) {
  for (const id of model.stopIds.get(key) ?? []) {
    const group = state.groupByStopId.get(id);
    if (group) return group;
  }
  return null;
}

function stopDiagramRow(state, model, key) {
  const li = document.createElement("li");
  li.className = "diagram-stop";

  const dot = document.createElement("span");
  dot.className = "diagram-dot";

  const main = document.createElement("div");
  main.className = "diagram-stop-main";
  const name = document.createElement("span");
  name.className = "diagram-stop-name";
  name.textContent = model.names.get(key) ?? key;
  main.appendChild(name);

  const group = stopGroupForKey(state, model, key);
  if (group) {
    const others = sortConnections(
      group.lineRefs
        .filter((ref) => ref !== state.passage.lineRef)
        .map((ref) => state.linesByRef.get(ref))
        .filter(Boolean),
    );
    if (others.length > 0) {
      const connections = document.createElement("span");
      connections.className = "diagram-connections";
      for (const line of others.slice(0, CONNECTIONS_SHOWN)) {
        const badge = document.createElement("span");
        badge.className = "mini-badge";
        badge.textContent = line.code;
        badge.title = line.name;
        paintSolidBadge(badge, lineAsPassage(line), 1);
        connections.appendChild(badge);
      }
      if (others.length > CONNECTIONS_SHOWN) {
        const more = document.createElement("span");
        more.className = "mini-badge more";
        more.textContent = `+${others.length - CONNECTIONS_SHOWN}`;
        connections.appendChild(more);
      }
      main.appendChild(connections);
    }

    li.tabIndex = 0;
    li.setAttribute("role", "button");
    const open = () => {
      closeLineStops();
      openBoard(group);
    };
    li.addEventListener("click", open);
    li.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      open();
    });
  }

  const times = document.createElement("span");
  times.className = "diagram-stop-times";
  li.append(dot, main, times);
  return li;
}

function buildStopsDiagram(state, model) {
  const diagramEl = document.getElementById("stops-diagram");
  const scrollTop = diagramEl.scrollTop;
  diagramEl.innerHTML = "";
  state.rowsByKey = new Map();
  state.segmentByKey = new Map();
  state.vehicleEls = new Map();

  for (const segment of model.diagram.segments) {
    const segmentEl = document.createElement("div");
    segmentEl.className = `diagram-segment kind-${segment.kind}`;
    segmentEl.classList.toggle("is-inactive", !segment.live);
    if (segment.kind !== "trunk") {
      const heading = document.createElement("div");
      heading.className = "diagram-branch-heading";
      heading.textContent = branchLabel(segment, model);
      if (!segment.live) {
        const note = document.createElement("span");
        note.className = "diagram-branch-note";
        note.textContent = "pas de service en ce moment";
        heading.appendChild(note);
      }
      segmentEl.appendChild(heading);
    }
    const list = document.createElement("ol");
    list.className = "diagram-stops";
    segment.stops.forEach((key, i) => {
      const row = stopDiagramRow(state, model, key);
      if (segment.origin && i === 0) row.classList.add("is-terminus", "is-line-start");
      if (segment.terminal && i === segment.stops.length - 1) row.classList.add("is-terminus", "is-line-end");
      list.appendChild(row);
      state.rowsByKey.set(key, row);
      state.segmentByKey.set(key, segmentEl);
    });
    segmentEl.appendChild(list);
    diagramEl.appendChild(segmentEl);
  }
  diagramEl.scrollTop = scrollTop;
}

function updateStopTimes(state, model) {
  const now = Date.now();
  for (const [key, row] of state.rowsByKey) {
    const timesEl = row.querySelector(".diagram-stop-times");
    timesEl.innerHTML = "";
    // Nobody boards at the end of the line in this direction -- its
    // "passages" are just arrivals.
    if (row.classList.contains("is-line-end")) continue;
    const upcoming = (model.upcoming.get(key) ?? []).filter((when) => when.getTime() >= now - 30000);
    upcoming.forEach((when, i) => {
      const el = document.createElement("span");
      el.textContent = formatWait(when, now);
      if (i > 0) el.className = "later";
      timesEl.appendChild(el);
    });
  }
}

function rowCenter(row) {
  return row.offsetTop + row.offsetHeight / 2;
}

// Positions every vehicle of the active direction on the line, between the
// stop it just left and the one it's heading to (or on a stop's dot while
// stopped there). Each vehicle keeps its own element across refreshes so
// it glides to its new spot (CSS transition on top) rather than jumping.
function updateDiagramVehicles(state) {
  const placements = directionPlacements(state, state.activeDir);
  const positioned = [];
  for (const placement of placements) {
    const row = state.rowsByKey.get(placement.key);
    const segmentEl = state.segmentByKey.get(placement.key);
    if (!row || !segmentEl) continue;
    let top = rowCenter(row);
    if (placement.fraction < 1) {
      const prev = placement.prevKey ? state.rowsByKey.get(placement.prevKey) : null;
      if (prev && prev.nextElementSibling === row) {
        top = rowCenter(prev) + placement.fraction * (rowCenter(row) - rowCenter(prev));
      } else {
        // Coming from another segment (a branch joining the trunk) or from
        // nowhere known: somewhere in the half-row just above the stop.
        top = rowCenter(row) - (1 - placement.fraction) * (row.offsetHeight / 2);
      }
    }
    positioned.push({ placement, segmentEl, top });
  }

  // Vehicles bunched together (several waiting at a terminus...) would
  // stack their labels on top of each other: spread them out a little.
  positioned.sort((a, b) => a.top - b.top);
  const lastTopBySegment = new Map();
  for (const item of positioned) {
    const lastTop = lastTopBySegment.get(item.segmentEl);
    if (lastTop !== undefined && item.top - lastTop < VEHICLE_MIN_GAP_PX) item.top = lastTop + VEHICLE_MIN_GAP_PX;
    lastTopBySegment.set(item.segmentEl, item.top);
  }

  const seen = new Set();
  for (const { placement, segmentEl, top } of positioned) {
    const vehicle = placement.vehicle;
    const id = vehicle.id || `${vehicle.tripId}`;
    seen.add(id);
    let el = state.vehicleEls.get(id);
    if (!el) {
      el = document.createElement("button");
      el.type = "button";
      el.className = "diagram-vehicle";
      el.innerHTML = '<span class="diagram-vehicle-label"></span><span class="diagram-vehicle-chip"></span>';
      el.addEventListener("click", () => {
        // Open the map right on this vehicle, with its "next stops" tab.
        const current = state.vehicles.find((v) => (v.id || `${v.tripId}`) === id) ?? vehicle;
        const passage = state.passage;
        closeLineStops();
        openLineMap(passage, { zoom: 16, lat: current.latitude, lng: current.longitude, veh: [current.id], active: current.id });
      });
      state.vehicleEls.set(id, el);
    }
    if (el.parentElement !== segmentEl) segmentEl.appendChild(el);
    el.style.top = `${top}px`;
    el.classList.toggle("is-moving", vehicle.moving);
    el.classList.toggle("is-stopped", !vehicle.moving);

    const label = el.querySelector(".diagram-vehicle-label");
    label.textContent = vehicleShortName(vehicle);
    const delay = placement.delayMinutes;
    if (delay !== null && Math.abs(delay) >= 2) {
      const delayEl = document.createElement("span");
      delayEl.className = `diagram-vehicle-delay ${delay > 0 ? "late" : "early"}`;
      delayEl.textContent = delay > 0 ? `+${delay}` : `${delay}`;
      label.appendChild(delayEl);
    }
    const kind = state.passage.mode === "tram" ? "Rame" : "Bus";
    const delayText =
      delay === null ? "" : delay === 0 ? " - a l'heure" : delay > 0 ? ` - ${delay} min de retard` : ` - ${-delay} min d'avance`;
    el.title = `${kind} ${vehicleShortName(vehicle)}${vehicle.label ? ` vers ${vehicle.label}` : ""}${delayText}${vehicle.moving ? "" : " (a l'arret)"}`;
    el.setAttribute("aria-label", el.title);
  }
  for (const [id, el] of state.vehicleEls) {
    if (!seen.has(id)) {
      el.remove();
      state.vehicleEls.delete(id);
    }
  }
}

// Row heights change with the viewport width (long names wrap), so vehicle
// offsets computed for the old layout would drift off their stops.
window.addEventListener("resize", () => {
  if (stopsState && !screens.stops.hidden) updateDiagramVehicles(stopsState);
});

// The star fills in (gold, see #favorite-toggle.is-on) once the stop is a
// favorite; the label stays short so the stop name keeps room in the header.
function updateFavoriteButton() {
  const btn = document.getElementById("favorite-toggle");
  const isFavorite = favorites.load().includes(currentStop.ref);
  btn.classList.toggle("is-on", isFavorite);
  btn.setAttribute("aria-pressed", String(isFavorite));
  btn.title = isFavorite ? "Retirer des favoris" : "Ajouter aux favoris";
}

function openBoard(stop) {
  currentStop = stop;
  document.getElementById("board-title").textContent = stop.name;
  showScreen("board");
  updateFavoriteButton();
  refreshBoard();
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(refreshBoard, REFRESH_INTERVAL_MS);
  syncUrl({ stop: stop.ref });
}

async function renderFavorites() {
  const listEl = document.getElementById("favorites-list");
  listEl.innerHTML = "";
  const favoriteRefs = favorites.load();
  if (!favoriteRefs.length) return;
  const stops = await client.listStops();
  const byRef = new Map(stops.map((stop) => [stop.ref, stop]));
  for (const ref of favoriteRefs) {
    const stop = byRef.get(ref) ?? { ref, name: ref, refs: [ref] };
    listEl.appendChild(stopRowElement(stop, openBoard));
  }
}

const searchForm = document.getElementById("search-form");

searchForm.addEventListener("submit", (event) => {
  event.preventDefault(); // stay a live-updating SPA; the GET encoding is only used for the URL
  syncUrl();
  runSearch(document.getElementById("search-input").value);
});

document.getElementById("search-input").addEventListener("input", (event) => {
  syncUrl();
  runSearch(event.target.value);
});

for (const id of ["filter-tram", "filter-bus"]) {
  document.getElementById(id).addEventListener("change", (event) => {
    const noneChecked =
      !document.getElementById("filter-tram").checked && !document.getElementById("filter-bus").checked;
    if (noneChecked) {
      event.target.checked = true; // keep at least one mode selected
      return;
    }
    // The filter is shared across screens: re-render whichever one is
    // showing, and keep the URL's ?stop=/?line=/?fleet= matching it rather
    // than dropping it just because the filter changed.
    if (!screens.board.hidden) {
      syncUrl({ stop: currentStop.ref });
      refreshBoard();
    } else if (!screens.map.hidden && currentLinePassage) {
      syncUrl({ line: currentLinePassage.lineRef });
    } else if (!screens.map.hidden && currentFleetContext) {
      syncUrl({ fleet: currentFleetContext.mode });
    } else if (!screens.stops.hidden && stopsState) {
      syncStopsUrl();
    } else {
      syncUrl();
      runSearch(document.getElementById("search-input").value);
    }
  });
}

function goHome() {
  if (refreshTimer) clearInterval(refreshTimer);
  closeLineMap();
  closeLineStops();
  showScreen("search");
  syncUrl(); // drop the ?stop= param, keep the search text/filters
}

document.getElementById("home-link").addEventListener("click", goHome);
document.getElementById("back-from-board").addEventListener("click", goHome);
document.getElementById("back-from-favorites").addEventListener("click", goHome);
document.getElementById("back-from-map").addEventListener("click", () => {
  closeLineMap();
  showScreen(mapReturnScreen);
  // Drop the ?line=/?fleet= param; restore ?stop= instead when heading back
  // to a stop board rather than the search screen.
  syncUrl(mapReturnScreen === "board" && currentStop ? { stop: currentStop.ref } : {});
});

document.getElementById("back-from-stops").addEventListener("click", () => {
  closeLineStops();
  showScreen(mapReturnScreen);
  syncUrl(mapReturnScreen === "board" && currentStop ? { stop: currentStop.ref } : {});
});

// The map and the stops list are two views of the same line: each header
// has a button switching straight to the other.
document.getElementById("map-to-stops").addEventListener("click", () => {
  const passage = currentLinePassage;
  if (!passage) return;
  closeLineMap();
  openLineStops(passage);
});

document.getElementById("stops-to-map").addEventListener("click", () => {
  const passage = stopsState?.passage;
  if (!passage) return;
  closeLineStops();
  openLineMap(passage);
});

document.getElementById("tab-vehicles").addEventListener("click", () => {
  selectTab(null);
  syncMapUrl();
});

for (const id of ["dir-0", "dir-1"]) {
  document.getElementById(id).addEventListener("change", (event) => {
    const d0 = document.getElementById("dir-0").checked;
    const d1 = document.getElementById("dir-1").checked;
    if (!d0 && !d1) {
      event.target.checked = true; // keep at least one direction visible
      return;
    }
    mapDirections = new Set([...(d0 ? [0] : []), ...(d1 ? [1] : [])]);
    reapplyDirectionFilter();
  });
}

document.getElementById("recenter-button").addEventListener("click", () => {
  autoRecenterOnOpen = true;
  if (lineMap) centerOnUserLocation(lineMap);
});

document.getElementById("go-nearby").addEventListener("click", showNearbyStops);

document.getElementById("go-favorites").addEventListener("click", async () => {
  showScreen("favorites");
  await renderFavorites();
});

document.getElementById("favorite-toggle").addEventListener("click", () => {
  favorites.toggle(currentStop.ref);
  updateFavoriteButton();
});

// Reads the map-view/detail-tabs part of syncMapUrl's own URL back out --
// null when there's nothing to restore (a plain ?line=/?fleet= link with no
// saved view yet, or one written before this existed).
function parseMapRestore(params) {
  const zoom = params.get("zoom");
  const lat = params.get("lat");
  const lng = params.get("lng");
  if (zoom === null || lat === null || lng === null) return null;
  const veh = params.get("veh");
  return { zoom: Number(zoom), lat: Number(lat), lng: Number(lng), veh: veh ? veh.split(",") : [], active: params.get("active") };
}

async function init() {
  showScreen("search");

  const params = new URLSearchParams(location.search);
  document.getElementById("search-input").value = params.get("arret") ?? "";
  const modes = params.getAll("modes");
  if (modes.length > 0) {
    document.getElementById("filter-tram").checked = modes.includes("tram");
    document.getElementById("filter-bus").checked = modes.includes("bus");
  }
  if (!document.getElementById("filter-tram").checked && !document.getElementById("filter-bus").checked) {
    document.getElementById("filter-tram").checked = true; // never leave both unchecked
  }

  const lineRef = params.get("line");
  if (lineRef) {
    const lines = await client.listLines();
    const line = lines.find((l) => l.ref === lineRef);
    if (line && params.get("view") === "stops") {
      openLineStops(lineAsPassage(line), { dir: params.get("dir") }); // same for its stops list, on the same direction
      return;
    }
    if (line) {
      openLineMap(lineAsPassage(line), parseMapRestore(params)); // refreshing a line map reopens the same line instead of losing it
      return;
    }
  }

  const fleetMode = params.get("fleet");
  if (fleetMode === "tram" || fleetMode === "bus") {
    openFleetMap(fleetMode, parseMapRestore(params)); // refreshing a fleet map reopens the same one instead of losing it
    return;
  }

  const stopRef = params.get("stop");
  if (stopRef) {
    const stops = await client.listStops();
    const stop = stops.find((s) => s.ref === stopRef || s.refs.includes(stopRef));
    if (stop) {
      openBoard(stop); // refreshing the board page reopens the same stop instead of losing it
      return;
    }
  }

  await runSearch(document.getElementById("search-input").value);
}

init();

// Registers the app-shell service worker (see sw.js) so the site becomes
// installable and its own static files load instantly on a later visit --
// never gates page functionality on this, since older/unsupporting
// browsers must keep working exactly as before.
//
// updateViaCache: "none" stops the browser from ever reusing its own plain
// HTTP cache to check whether sw.js itself changed -- without it, a stale
// HTTP-cached copy of sw.js can make the browser believe nothing changed
// (byte-identical to what it already has) even right after a real deploy,
// no matter how often CACHE_VERSION gets bumped inside it. The explicit
// update() call on top asks for that check immediately on every load
// rather than waiting for the browser's own schedule for it.
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("sw.js", { updateViaCache: "none" })
      .then((registration) => registration.update())
      .catch((err) => console.error("Service worker non enregistre :", err));
  });
}
