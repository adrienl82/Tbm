// Client for Bordeaux Metropole's public SIRI-Lite real-time transport feed.
//
// Real-time bus/tram data is published as JSON through the SIRI-Lite web
// services documented on
// https://transport.data.gouv.fr/datasets/offres-de-services-bus-tram-et-scolaire-au-format-gtfs-netex-gtfs-rt-siri-lite
// using the shared public account key below (no registration needed). The
// API sends permissive CORS headers, so the browser can call it directly
// with no backend in between.

import { distanceMeters, isValidCoordinate } from "./geoBounds.js";

export const BASE_URL = "https://bdx.mecatran.com/utw/ws/siri/2.0/bordeaux";
export const ACCOUNT_KEY = "opendata-bordeaux-metropole-flux-gtfs-rt";

const STOPS_CACHE_TTL_MS = 24 * 3600 * 1000;
const LINES_CACHE_TTL_MS = 24 * 3600 * 1000;

export class TbmApiError extends Error {}

function firstValue(entries, fallback = "") {
  if (!entries || entries.length === 0) return fallback;
  return entries[0].value ?? fallback;
}

function parseTime(value) {
  return value ? new Date(value) : null;
}

export function parseStops(payload) {
  const refs = payload?.Siri?.StopPointsDelivery?.AnnotatedStopPointRef ?? [];
  return refs.map((entry) => {
    const location = entry.Location ?? {};
    const valid = isValidCoordinate(location.latitude, location.longitude);
    return {
      ref: entry.StopPointRef.value,
      name: entry.StopName?.value ?? "?",
      // Bad/missing coordinates (e.g. (0, 0)) are dropped rather than kept
      // as a wrong location -- the stop itself (name, refs, lines) is
      // still perfectly usable without one.
      latitude: valid ? location.latitude : null,
      longitude: valid ? location.longitude : null,
      lineRefs: (entry.Lines ?? []).map((line) => line.value),
    };
  });
}

// A named stop (e.g. "Quinconces") is really a cluster of physical stop
// points -- one per platform/direction, sometimes a dozen+ on a big square.
// Group them so the search only shows one row per name, keeping every
// member ref so stopMonitoring() can query all of them and merge the
// results. Points with no line at all are stale/decommissioned SAEIV
// entries; drop them unless they're all a name has.
export function groupStopsByName(stops) {
  const byName = new Map();
  for (const stop of stops) {
    const key = stop.name.trim().toLowerCase();
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(stop);
  }

  const grouped = [];
  for (const points of byName.values()) {
    const active = points.filter((point) => point.lineRefs.length > 0);
    const members = (active.length > 0 ? active : points).slice().sort((a, b) => a.ref.localeCompare(b.ref));
    // Averaged over whichever platforms have a valid fix rather than just
    // picking members[0]'s -- a big square's platforms can sit a block or
    // two apart, so this centers the group closer to the stop as a whole
    // (used for "nearby stops", see nearbyStops()). null when none do.
    const located = members.filter((point) => point.latitude !== null && point.longitude !== null);
    const latitude = located.length > 0 ? located.reduce((sum, p) => sum + p.latitude, 0) / located.length : null;
    const longitude = located.length > 0 ? located.reduce((sum, p) => sum + p.longitude, 0) / located.length : null;
    grouped.push({
      ref: members[0].ref,
      name: members[0].name,
      refs: members.map((point) => point.ref),
      lineRefs: [...new Set(members.flatMap((point) => point.lineRefs))],
      latitude,
      longitude,
    });
  }
  return grouped;
}

// Bare numeric id embedded in a SIRI stop ref, e.g.
// "bordeaux:StopPoint:BP:4970:LOC" -> "4970". This is the same id the
// GTFS-RT vehicle positions feed reports as a vehicle's current/next
// stop_id, letting the live map name that stop using data already fetched
// from SIRI rather than a separate lookup.
export function stopNumericId(stopRef) {
  const match = /^bordeaux:StopPoint:\w+:(\w+):LOC$/.exec(stopRef ?? "");
  return match ? match[1] : null;
}

// SIRI-Lite has no explicit transport-mode field, so mode is inferred from
// the line's own name/code: TBM's 6 tram lines are named "Tram A".."Tram F"
// with a single-letter code -- everything else (Lianes, night buses, Flex,
// "Navette Tram" rail-replacement buses, boats...) is bucketed as "bus".
function lineMode(name, code) {
  return /^tram\b/i.test(name) && /^[a-f]$/i.test(code) ? "tram" : "bus";
}

// Each line also carries its directions as SIRI announces them -- the
// DirectionRef ("0"/"1") that estimated-timetable is queried with, and a
// PlaceName listing that direction's usual destinations (e.g. "Hopital
// Pellegrin / Le Haillan Rostand") -- in feed order.
export function parseLines(payload) {
  const refs = payload?.Siri?.LinesDelivery?.AnnotatedLineRef ?? [];
  const byRef = new Map();
  for (const entry of refs) {
    const ref = entry.LineRef.value;
    const code = entry.LineCode?.value ?? "";
    const name = firstValue(entry.LineName);
    const directions = (entry.Destinations ?? [])
      .filter((destination) => destination.DirectionRef?.value !== undefined)
      .map((destination) => ({ ref: String(destination.DirectionRef.value), name: firstValue(destination.PlaceName) }));
    byRef.set(ref, { ref, code, name, mode: lineMode(name, code), directions });
  }
  return byRef;
}

export function parsePassages(payload, linesByRef) {
  const deliveries = payload?.Siri?.ServiceDelivery?.StopMonitoringDelivery ?? [];
  if (deliveries.length > 0 && deliveries[0].Status === false) {
    throw new TbmApiError(deliveries[0].ErrorCondition ?? "reponse invalide de l'API TBM");
  }

  const passages = [];
  for (const delivery of deliveries) {
    for (const visit of delivery.MonitoredStopVisit ?? []) {
      const vehicleJourney = visit.MonitoredVehicleJourney;
      const call = vehicleJourney.MonitoredCall ?? {};
      const lineRef = vehicleJourney.LineRef.value;
      const line = linesByRef.get(lineRef);
      const direction = firstValue(vehicleJourney.DirectionName) || firstValue(vehicleJourney.DestinationName, "?");
      const destination = firstValue(vehicleJourney.DestinationName) || direction;
      const aimedTime = parseTime(call.AimedArrivalTime);
      const expectedTime = parseTime(call.ExpectedArrivalTime);
      passages.push({
        lineRef,
        lineCode: line ? line.code : lineRef,
        lineName: line ? line.name : "",
        mode: line ? line.mode : "bus",
        direction,
        destination,
        aimedTime,
        expectedTime,
        bestTime: expectedTime || aimedTime,
        delayMinutes:
          aimedTime && expectedTime ? Math.round((expectedTime - aimedTime) / 60000) : null,
      });
    }
  }

  passages.sort((a, b) => (a.bestTime?.getTime() ?? Infinity) - (b.bestTime?.getTime() ?? Infinity));
  return passages;
}

export class TbmClient {
  constructor({ storage = null, fetchImpl = null } = {}) {
    this.storage = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    this.fetchImpl = fetchImpl ?? (typeof fetch !== "undefined" ? fetch.bind(globalThis) : null);
    this._linesByRef = null;
  }

  async _get(endpoint, params = {}) {
    const url = new URL(`${BASE_URL}/${endpoint}`);
    url.searchParams.set("AccountKey", ACCOUNT_KEY);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    const response = await this.fetchImpl(url.toString());
    if (!response.ok) {
      throw new TbmApiError(`HTTP ${response.status} en appelant ${endpoint}`);
    }
    return response.json();
  }

  async _cachedJson(cacheKey, ttlMs, fetchFn) {
    if (this.storage) {
      const raw = this.storage.getItem(cacheKey);
      if (raw) {
        try {
          const { timestamp, data } = JSON.parse(raw);
          if (Date.now() - timestamp < ttlMs) return data;
        } catch {
          // corrupted cache entry: fall through and refetch
        }
      }
    }
    const data = await fetchFn();
    this.storage?.setItem(cacheKey, JSON.stringify({ timestamp: Date.now(), data }));
    return data;
  }

  async _rawStops() {
    const payload = await this._cachedJson("tbm.cache.stops", STOPS_CACHE_TTL_MS, () =>
      this._get("stoppoints-discovery.json"),
    );
    return parseStops(payload);
  }

  async listStops() {
    return groupStopsByName(await this._rawStops());
  }

  // Individual physical stop points (platforms) served by a line, each at
  // its own real position -- unlike listStops()'s grouped-by-name stops,
  // which collapse platforms into one representative point. Used to plot
  // stop markers along a line's route on the map. Points with no valid
  // coordinate (see parseStops) are skipped rather than plotted at (0, 0).
  async stopsForLine(lineRef) {
    const stops = await this._rawStops();
    return stops.filter(
      (stop) => stop.lineRefs.includes(lineRef) && stop.latitude !== null && stop.longitude !== null,
    );
  }

  // modes, when given, keeps only stops served by at least one line in that
  // set (e.g. ["tram"] or ["bus"]). Omit it (or pass both) to not filter.
  async searchStops(query, { limit = 30, modes = null } = {}) {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    let stops = await this.listStops();
    stops = stops.filter((stop) => stop.name.toLowerCase().includes(needle));

    if (modes && modes.length > 0) {
      const linesByRef = await this._lines();
      stops = stops.filter((stop) =>
        stop.lineRefs.some((ref) => modes.includes(linesByRef.get(ref)?.mode)),
      );
    }

    return stops.sort((a, b) => a.name.localeCompare(b.name)).slice(0, limit);
  }

  // Named stops (see groupStopsByName) closest to (latitude, longitude),
  // nearest first, each carrying its own distanceMeters. modes filters like
  // searchStops. Stops with no located platform at all (see
  // groupStopsByName) are dropped -- there's no distance to sort them by.
  async nearbyStops(latitude, longitude, { limit = 20, modes = null } = {}) {
    let stops = await this.listStops();
    stops = stops.filter((stop) => stop.latitude !== null && stop.longitude !== null);

    if (modes && modes.length > 0) {
      const linesByRef = await this._lines();
      stops = stops.filter((stop) =>
        stop.lineRefs.some((ref) => modes.includes(linesByRef.get(ref)?.mode)),
      );
    }

    return stops
      .map((stop) => ({ ...stop, distanceMeters: distanceMeters([latitude, longitude], [stop.latitude, stop.longitude]) }))
      .sort((a, b) => a.distanceMeters - b.distanceMeters)
      .slice(0, limit);
  }

  async _lines() {
    if (this._linesByRef) return this._linesByRef;
    const payload = await this._cachedJson("tbm.cache.lines", LINES_CACHE_TTL_MS, () =>
      this._get("lines-discovery.json"),
    );
    this._linesByRef = parseLines(payload);
    return this._linesByRef;
  }

  // Raw estimated-timetable payload for one line + direction: its journeys
  // running now or due within the next hour or so, each with its full
  // ordered list of stops and their aimed/expected times. Parsed by
  // lineStops.js's parseEstimatedTimetable (kept out of here so that module,
  // which already builds on this one, doesn't become a circular import).
  async estimatedTimetablePayload(lineRef, directionRef) {
    return this._get("estimated-timetable.json", { LineRef: lineRef, DirectionRef: directionRef });
  }

  // Every known line (tram and bus), for browsing by line rather than by
  // stop.
  async listLines() {
    const linesByRef = await this._lines();
    return [...linesByRef.values()];
  }

  // stopRefs is either a single physical stop ref or an array of them (a
  // named stop's platforms, from a grouped Stop's `refs`). Results from all
  // refs are merged into one time-sorted list; a failure on some refs
  // doesn't hide the ones that answered.
  async stopMonitoring(stopRefs, limit = 10) {
    const refs = Array.isArray(stopRefs) ? stopRefs : [stopRefs];
    const linesByRef = await this._lines();
    const settled = await Promise.allSettled(
      refs.map((ref) => this._get("stop-monitoring.json", { MonitoringRef: ref })),
    );

    const passages = [];
    let lastError = null;
    for (const result of settled) {
      if (result.status !== "fulfilled") {
        lastError = result.reason;
        continue;
      }
      try {
        passages.push(...parsePassages(result.value, linesByRef));
      } catch (err) {
        lastError = err;
      }
    }
    if (passages.length === 0 && lastError) throw lastError;

    passages.sort((a, b) => (a.bestTime?.getTime() ?? Infinity) - (b.bestTime?.getTime() ?? Infinity));
    return passages.slice(0, limit);
  }
}
