// A line's ordered list of stops per direction -- the vertical "thermometer"
// of the stops screen (see app.js openLineStops) -- plus where each running
// vehicle sits along it and the next passages at every stop.
//
// SIRI-Lite's stoppoints-discovery (tbmApi.js) lists which stops a line
// serves, but in no particular order. The order comes from SIRI-Lite's
// estimated-timetable instead: queried per line *and* direction, it returns
// every journey currently running or due within the next hour or so, each
// with its full ordered list of calls (passed ones included) and their
// aimed/expected times. A line can run several stop patterns per direction
// (Tram B's two Pessac branches, short turns, depot runs...) -- they're
// merged here into one diagram of segments.
//
// Stops are keyed by *name* here, not by physical platform: a terminus often
// has a separate arrival platform from the through one (Tram B's Claveau,
// Tram D's Hippodrome), which would otherwise turn every short turn there
// into a fake one-stop branch.
//
// Pure functions only (no DOM, no fetch) so they're unit-testable.

import { distanceMeters } from "./geoBounds.js";
import { TbmApiError, stopNumericId } from "./tbmApi.js";

function firstValue(entries, fallback = "") {
  if (!entries || entries.length === 0) return fallback;
  return entries[0].value ?? fallback;
}

function parseTime(value) {
  return value ? new Date(value) : null;
}

// SIRI's ErrorCondition wraps its text one level down, under a key naming
// the kind of error (e.g. { UnapprovedKeyAccessError: { ErrorText } }).
function errorText(condition) {
  if (typeof condition === "string") return condition;
  for (const value of Object.values(condition ?? {})) {
    if (value?.ErrorText) return value.ErrorText;
  }
  return "reponse invalide de l'API TBM";
}

// The diagram's key for a stop name: case/spacing differences between
// platforms of the same stop ("Gare de bègles" vs "Gare de Bègles") don't
// make them different stops.
export function stopKey(name) {
  return (name ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

// "bordeaux:ServiceJourney:56067919-2027_HIVER-TR_A410-Lun-Mer-37:LOC" ->
// "56067919-2027_HIVER-TR_A410-Lun-Mer-37", the same id GTFS-RT reports as
// a vehicle's trip_id -- which is how a live vehicle is matched to its own
// journey's calls (and so to its delay and the stop it just left).
export function journeyTripId(journeyRef) {
  const match = /^[^:]+:ServiceJourney:(.+):LOC$/.exec(journeyRef ?? "");
  return match ? match[1] : null;
}

function parseCall(call) {
  const ref = call.StopPointRef?.value ?? "";
  const name = firstValue(call.StopPointName, "?");
  return {
    key: stopKey(name),
    name,
    // The bare numeric platform id: what GTFS-RT vehicle positions report
    // as their stop_id.
    stopId: stopNumericId(ref) ?? ref,
    stopRef: ref,
    aimed: parseTime(call.AimedArrivalTime) ?? parseTime(call.AimedDepartureTime),
    expected: parseTime(call.ExpectedArrivalTime) ?? parseTime(call.ExpectedDepartureTime),
  };
}

// Journeys of one line + direction, each { ref, tripId, directionRef,
// calls: [{ key, name, stopId, stopRef, aimed, expected }] } with calls in
// travel order. Cancelled journeys are dropped (no vehicle will show up for
// them). The feed sets Status:false on this delivery even when it carries
// perfectly good journeys, so a delivery only counts as an error when it
// has nothing else to offer.
export function parseEstimatedTimetable(payload) {
  const deliveries = payload?.Siri?.ServiceDelivery?.EstimatedTimetableDelivery ?? [];
  const journeys = [];
  let error = null;
  for (const delivery of deliveries) {
    const frames = delivery.EstimatedJourneyVersionFrame ?? [];
    if (frames.length === 0 && delivery.Status === false) {
      error = errorText(delivery.ErrorCondition);
      continue;
    }
    for (const frame of frames) {
      for (const vj of frame.EstimatedVehicleJourney ?? []) {
        if (vj.Cancellation) continue;
        const calls = [
          ...(vj.RecordedCalls?.RecordedCall ?? []),
          ...(vj.EstimatedCalls?.EstimatedCall ?? []),
        ].map(parseCall);
        if (calls.length === 0) continue;
        const ref = vj.VehicleJourneyRef?.value ?? vj.DatedVehicleJourneyRef?.value ?? "";
        journeys.push({ ref, tripId: journeyTripId(ref), directionRef: vj.DirectionRef?.value ?? null, calls });
      }
    }
  }
  if (journeys.length === 0 && error) throw new TbmApiError(error);
  return journeys;
}

// Whether `inner` appears as one unbroken run inside `outer`.
function isContiguousRun(inner, outer) {
  if (inner.length > outer.length) return false;
  const start = outer.indexOf(inner[0]);
  if (start < 0 || start + inner.length > outer.length) return false;
  return inner.every((key, i) => outer[start + i] === key);
}

// Drops every pattern that's just a contiguous run of a longer one (a short
// turn, a journey starting from the depot stop it then serves anyway...),
// its journey count and liveness folded into that longer one. Patterns are
// { stops: [key...], count, live, lastSeen }. Busiest first, then longest.
export function prunePatterns(patterns) {
  const byLength = patterns
    .filter((pattern) => pattern.stops.length > 0)
    .map((pattern) => ({ ...pattern, stops: pattern.stops.slice() }))
    .sort((a, b) => b.stops.length - a.stops.length || b.count - a.count);
  const kept = [];
  for (const pattern of byLength) {
    const container = kept.find((other) => isContiguousRun(pattern.stops, other.stops));
    if (container) {
      container.count += pattern.count;
      container.live = container.live || pattern.live;
      container.lastSeen = Math.max(container.lastSeen ?? 0, pattern.lastSeen ?? 0);
    } else {
      kept.push(pattern);
    }
  }
  return kept.sort((a, b) => b.count - a.count || b.stops.length - a.stops.length);
}

// The distinct stop patterns of a set of journeys (see prunePatterns).
export function journeyPatterns(journeys, now = Date.now()) {
  const bySignature = new Map();
  for (const journey of journeys) {
    const stops = [];
    for (const call of journey.calls) {
      if (stops[stops.length - 1] !== call.key) stops.push(call.key);
    }
    const signature = stops.join(">");
    if (!bySignature.has(signature)) bySignature.set(signature, { stops, count: 0, live: true, lastSeen: now });
    bySignature.get(signature).count += 1;
  }
  return prunePatterns([...bySignature.values()]);
}

// Folds patterns remembered from earlier visits into the live ones, so a
// branch that simply has no journey in the feed's ~1h window right now
// (evening-only variants, a branch cut during a strike...) still shows in
// the list -- marked as not live. Remembered patterns not seen for maxAgeMs
// are forgotten, so a temporary deviation doesn't linger forever.
export function mergeRememberedPatterns(live, remembered, { now = Date.now(), maxAgeMs = 7 * 24 * 3600 * 1000 } = {}) {
  const liveSignatures = new Set(live.map((pattern) => pattern.stops.join(">")));
  const old = (remembered ?? [])
    .filter((pattern) => Array.isArray(pattern?.stops) && now - (pattern.lastSeen ?? 0) <= maxAgeMs)
    .filter((pattern) => !liveSignatures.has(pattern.stops.join(">")))
    .map((pattern) => ({ stops: pattern.stops, count: 0, live: false, lastSeen: pattern.lastSeen }));
  return prunePatterns([...live, ...old]);
}

// Turns a direction's patterns into a diagram that can be drawn as one
// vertical list:
//   { segments: [{ stops: [key...], kind, count, live, origin, terminal }],
//     keys: Set }
// A segment is a maximal run of stops with no fork or join inside it.
// kind is "trunk" (served by every pattern), "start" (a branch the line
// starts on, before joining the trunk), "end" (a branch it ends on) or "via"
// (a variant in the middle). origin / terminal flag a segment nothing leads
// into / nothing follows. Segments come in travel order, busiest first
// wherever two are interchangeable (both start branches, say). A pattern
// that comes back to a stop it already served (circular lines) can't be
// drawn as a fork-free graph -- the busiest pattern is then shown alone,
// as-is.
export function buildLineDiagram(patterns) {
  const usable = patterns.filter((pattern) => pattern.stops.length > 0);
  if (usable.length === 0) return { segments: [], keys: new Set() };

  const single = (pattern) => ({
    segments: [
      { stops: pattern.stops.slice(), kind: "trunk", count: pattern.count, live: pattern.live, origin: true, terminal: true },
    ],
    keys: new Set(pattern.stops),
  });
  if (usable.length === 1 || usable.some((pattern) => new Set(pattern.stops).size !== pattern.stops.length)) {
    return single(usable[0]);
  }

  const succ = new Map();
  const pred = new Map();
  const discovery = new Map(); // key -> first-seen order, for stable tie-breaks
  for (const pattern of usable) {
    pattern.stops.forEach((key, i) => {
      if (!discovery.has(key)) {
        discovery.set(key, discovery.size);
        succ.set(key, new Set());
        pred.set(key, new Set());
      }
      if (i > 0) {
        succ.get(pattern.stops[i - 1]).add(key);
        pred.get(key).add(pattern.stops[i - 1]);
      }
    });
  }

  const startsSegment = (key) => {
    const preds = pred.get(key);
    if (preds.size !== 1) return true;
    const [only] = preds;
    return succ.get(only).size !== 1;
  };

  const segmentOf = new Map();
  const segments = [];
  for (const key of discovery.keys()) {
    if (!startsSegment(key)) continue;
    const stops = [key];
    let current = key;
    while (succ.get(current).size === 1) {
      const [next] = succ.get(current);
      if (startsSegment(next)) break;
      stops.push(next);
      current = next;
    }
    const segment = { stops, order: discovery.get(key) };
    for (const stop of stops) segmentOf.set(stop, segment);
    segments.push(segment);
  }
  // A stop never reached from a segment start lives on a pure cycle.
  if (segmentOf.size !== discovery.size) return single(usable[0]);

  for (const segment of segments) {
    const members = new Set(segment.stops);
    const covering = usable.filter((pattern) => pattern.stops.some((key) => members.has(key)));
    segment.count = covering.reduce((sum, pattern) => sum + pattern.count, 0);
    segment.live = covering.some((pattern) => pattern.live);
    segment.coverage = covering.length;
    segment.next = new Set([...succ.get(segment.stops[segment.stops.length - 1])].map((key) => segmentOf.get(key)));
    segment.prev = new Set([...pred.get(segment.stops[0])].map((key) => segmentOf.get(key)));
  }

  // Kahn's topological sort over segments, busiest ready one first.
  const remainingIn = new Map(segments.map((segment) => [segment, segment.prev.size]));
  const ready = segments.filter((segment) => segment.prev.size === 0);
  const ordered = [];
  while (ready.length > 0) {
    ready.sort((a, b) => b.count - a.count || a.order - b.order);
    const segment = ready.shift();
    ordered.push(segment);
    for (const next of segment.next) {
      remainingIn.set(next, remainingIn.get(next) - 1);
      if (remainingIn.get(next) === 0) ready.push(next);
    }
  }
  if (ordered.length !== segments.length) return single(usable[0]); // cycle across patterns

  return {
    segments: ordered.map((segment) => {
      let kind = "trunk";
      if (segment.coverage !== usable.length) {
        if (segment.prev.size === 0) kind = "start";
        else if (segment.next.size === 0) kind = "end";
        else kind = "via";
      }
      return {
        stops: segment.stops,
        kind,
        count: segment.count,
        live: segment.live,
        origin: segment.prev.size === 0,
        terminal: segment.next.size === 0,
      };
    }),
    keys: new Set(discovery.keys()),
  };
}

// The direction's terminus stop keys -- the last stop of every segment with
// nothing after it -- busiest first. Used to name a direction tab.
export function diagramTermini(diagram) {
  return diagram.segments
    .filter((segment) => segment.terminal)
    .sort((a, b) => b.count - a.count)
    .map((segment) => segment.stops[segment.stops.length - 1]);
}

// Every stop's next passages (Date[], soonest first, at most `limit`) in
// this direction, from the journeys' expected (else aimed) times. Times
// more than a short grace period in the past -- calls a journey has already
// made -- are skipped.
export function upcomingByStop(journeys, { now = Date.now(), limit = 2, graceMs = 30_000 } = {}) {
  const byStop = new Map();
  for (const journey of journeys) {
    for (const call of journey.calls) {
      const when = call.expected ?? call.aimed;
      if (!when || when.getTime() < now - graceMs) continue;
      if (!byStop.has(call.key)) byStop.set(call.key, []);
      byStop.get(call.key).push(when);
    }
  }
  for (const [key, times] of byStop) {
    byStop.set(key, times.sort((a, b) => a - b).slice(0, limit));
  }
  return byStop;
}

// "proche" / "3 min" / "14:05" for a stop row's next passage.
export function formatWait(when, now = Date.now()) {
  const minutes = Math.floor((when.getTime() - now) / 60000);
  if (minutes < 1) return "proche";
  if (minutes < 60) return `${minutes} min`;
  return when.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" });
}

// Everything the stops screen needs for one direction, from its live
// journeys plus what's remembered of it (see mergeRememberedPatterns):
//   { diagram, names: Map key -> display name, stopIds: Map key -> stopId[],
//     keyOfStop: Map stopId -> key, journeysByTrip, upcoming, memory }
// memory is the updated { patterns, nodes } to remember for next time
// (plain JSON, for localStorage).
export function buildDirection(journeys, memory = null, { now = Date.now() } = {}) {
  const nodes = { ...(memory?.nodes ?? {}) };
  for (const journey of journeys) {
    for (const call of journey.calls) {
      const node = nodes[call.key] ?? { name: call.name, stopIds: [] };
      if (!node.stopIds.includes(call.stopId)) node.stopIds = [...node.stopIds, call.stopId];
      nodes[call.key] = node;
    }
  }

  const live = journeyPatterns(journeys, now);
  const patterns = mergeRememberedPatterns(live, memory?.patterns, { now });
  const diagram = buildLineDiagram(patterns);

  const names = new Map();
  const stopIds = new Map();
  const keyOfStop = new Map();
  for (const key of diagram.keys) {
    const node = nodes[key];
    names.set(key, node?.name ?? key);
    stopIds.set(key, node?.stopIds ?? []);
    for (const id of node?.stopIds ?? []) keyOfStop.set(id, key);
  }

  const keptNodes = {};
  for (const key of diagram.keys) if (nodes[key]) keptNodes[key] = nodes[key];

  return {
    diagram,
    names,
    stopIds,
    keyOfStop,
    journeysByTrip: new Map(journeys.filter((journey) => journey.tripId).map((journey) => [journey.tripId, journey])),
    upcoming: upcomingByStop(journeys, { now }),
    memory: {
      patterns: patterns.map((pattern) => ({ stops: pattern.stops, lastSeen: pattern.lastSeen })),
      nodes: keptNodes,
    },
  };
}

// Where each live vehicle (from vehiclePositions.js) sits on a direction
// (from buildDirection):
//   { vehicle, key, prevKey, fraction, delayMinutes }
// key is the stop it's at (fraction 1) or heading to; prevKey the one it
// just left, when known; fraction how far along that gap it is (0..1), from
// its GPS fix's distance to both platforms. Vehicles running the other way,
// or whose stop isn't on this direction's diagram, are left out.
//   stopCoords: Map stopId -> [lat, lon]
export function placeVehicles(direction, vehicles, { directionRef, stopCoords = new Map() } = {}) {
  const predecessors = new Map();
  for (const segment of direction.diagram.segments) {
    segment.stops.forEach((key, i) => {
      if (i > 0) predecessors.set(key, segment.stops[i - 1]);
    });
  }

  const placements = [];
  for (const vehicle of vehicles) {
    if (vehicle.directionId !== null && vehicle.directionId !== undefined && String(vehicle.directionId) !== String(directionRef)) {
      continue;
    }
    const key = direction.keyOfStop.get(vehicle.stopId);
    if (!key) continue;

    const journey = vehicle.tripId ? direction.journeysByTrip.get(vehicle.tripId) : null;
    const callIndex = journey ? journey.calls.findIndex((call) => call.stopId === vehicle.stopId) : -1;
    const call = callIndex >= 0 ? journey.calls[callIndex] : null;
    // No delay for a vehicle still on its way to / waiting at its journey's
    // first stop: it hasn't set off yet, so "13 min early" there just means
    // it showed up at the terminus well before its departure.
    const delayMinutes =
      callIndex > 0 && call.aimed && call.expected
        ? Math.round((call.expected.getTime() - call.aimed.getTime()) / 60000)
        : null;

    if (!vehicle.moving) {
      placements.push({ vehicle, key, prevKey: null, fraction: 1, delayMinutes });
      continue;
    }

    const prevCall = callIndex > 0 ? journey.calls[callIndex - 1] : null;
    const prevKey = prevCall?.key ?? predecessors.get(key) ?? null;
    let fraction = 0.5;
    const from = prevCall ? stopCoords.get(prevCall.stopId) : null;
    const to = stopCoords.get(vehicle.stopId);
    if (from && to && typeof vehicle.latitude === "number") {
      const here = [vehicle.latitude, vehicle.longitude];
      const done = distanceMeters(from, here);
      const left = distanceMeters(here, to);
      if (done + left > 0) fraction = done / (done + left);
    }
    // Never drawn exactly on a dot while still moving -- that reads as
    // "stopped at", which the feed specifically said it isn't.
    fraction = Math.min(0.9, Math.max(0.1, fraction));
    placements.push({ vehicle, key, prevKey, fraction, delayMinutes });
  }
  return placements;
}
