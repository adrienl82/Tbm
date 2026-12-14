import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildDirection,
  buildLineDiagram,
  diagramTermini,
  formatWait,
  journeyPatterns,
  journeyTripId,
  mergeRememberedPatterns,
  parseEstimatedTimetable,
  placeVehicles,
  stopKey,
  upcomingByStop,
} from "../js/lineStops.js";
import { TbmApiError } from "../js/tbmApi.js";

const T0 = Date.parse("2026-12-14T08:00:00Z");
const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();

// One EstimatedCall; `minutes` is its aimed time, `delay` how late it's expected.
function call(id, name, minutes, delay = 0) {
  return {
    StopPointRef: { value: `bordeaux:StopPoint:BP:${id}:LOC` },
    StopPointName: [{ value: name, lang: "fr" }],
    AimedArrivalTime: at(minutes),
    ExpectedArrivalTime: at(minutes + delay),
    AimedDepartureTime: at(minutes),
    ExpectedDepartureTime: at(minutes + delay),
  };
}

function journey(tripId, calls, extra = {}) {
  return {
    LineRef: { value: "bordeaux:Line:59:LOC" },
    DirectionRef: { value: "0" },
    VehicleJourneyRef: { value: `bordeaux:ServiceJourney:${tripId}:LOC` },
    Cancellation: false,
    Monitored: true,
    EstimatedCalls: { EstimatedCall: calls },
    ...extra,
  };
}

function payload(journeys, delivery = {}) {
  return {
    Siri: {
      ServiceDelivery: {
        EstimatedTimetableDelivery: [
          { Status: false, EstimatedJourneyVersionFrame: [{ EstimatedVehicleJourney: journeys }], ...delivery },
        ],
      },
    },
  };
}

// Patterns straight from stop keys, for the diagram-only tests.
const pattern = (stops, count = 1, live = true) => ({ stops, count, live, lastSeen: T0 });

test("journeyTripId extracts the GTFS trip id from a SIRI journey ref", () => {
  assert.equal(
    journeyTripId("bordeaux:ServiceJourney:56067919-2027_HIVER-TR_A410-Lun-Mer-37:LOC"),
    "56067919-2027_HIVER-TR_A410-Lun-Mer-37",
  );
  assert.equal(journeyTripId("garbage"), null);
});

test("stopKey ignores case and spacing differences between platforms of a stop", () => {
  assert.equal(stopKey("Gare de bègles"), stopKey(" Gare de  Bègles "));
});

test("parseEstimatedTimetable reads journeys despite the feed's Status:false, skipping cancelled ones", () => {
  const journeys = parseEstimatedTimetable(
    payload([
      journey("T1", [call(1, "Alpha", 0), call(2, "Beta", 2, 1)]),
      journey("T2", [call(1, "Alpha", 10)], { Cancellation: true }),
    ]),
  );
  assert.equal(journeys.length, 1);
  const [first] = journeys;
  assert.equal(first.tripId, "T1");
  assert.equal(first.directionRef, "0");
  assert.deepEqual(
    first.calls.map((c) => [c.stopId, c.key, c.name]),
    [
      ["1", "alpha", "Alpha"],
      ["2", "beta", "Beta"],
    ],
  );
  assert.equal(first.calls[1].expected.getTime() - first.calls[1].aimed.getTime(), 60000);
});

test("parseEstimatedTimetable includes already-recorded calls before the estimated ones", () => {
  const [only] = parseEstimatedTimetable(
    payload([journey("T1", [call(2, "Beta", 2)], { RecordedCalls: { RecordedCall: [call(1, "Alpha", 0)] } })]),
  );
  assert.deepEqual(
    only.calls.map((c) => c.key),
    ["alpha", "beta"],
  );
});

test("parseEstimatedTimetable throws the feed's own error text when there's nothing else", () => {
  assert.throws(
    () =>
      parseEstimatedTimetable({
        Siri: {
          ServiceDelivery: {
            EstimatedTimetableDelivery: [
              { Status: false, ErrorCondition: { UnapprovedKeyAccessError: { ErrorText: "Invalid direction ref: null" } } },
            ],
          },
        },
      }),
    (err) => err instanceof TbmApiError && err.message === "Invalid direction ref: null",
  );
});

test("journeyPatterns folds short turns into the full pattern, summing their journeys", () => {
  const journeys = parseEstimatedTimetable(
    payload([
      journey("T1", [call(1, "A", 0), call(2, "B", 1), call(3, "C", 2), call(4, "D", 3)]),
      journey("T2", [call(2, "B", 5), call(3, "C", 6)]),
      journey("T3", [call(1, "A", 10), call(2, "B", 11), call(3, "C", 12), call(4, "D", 13)]),
    ]),
  );
  const patterns = journeyPatterns(journeys, T0);
  assert.equal(patterns.length, 1);
  assert.deepEqual(patterns[0].stops, ["a", "b", "c", "d"]);
  assert.equal(patterns[0].count, 3);
});

test("journeyPatterns treats two same-named platforms as one stop (no fake one-stop branch)", () => {
  // Like Tram B at Claveau: terminating trams use another platform than
  // the ones running on to Berges de la Garonne.
  const journeys = parseEstimatedTimetable(
    payload([
      journey("T1", [call(1, "A", 0), call(2, "Claveau", 1)]),
      journey("T2", [call(1, "A", 5), call(3, "Claveau", 6), call(4, "Berges", 7)]),
    ]),
  );
  const patterns = journeyPatterns(journeys, T0);
  assert.equal(patterns.length, 1);
  assert.deepEqual(patterns[0].stops, ["a", "claveau", "berges"]);
});

test("buildLineDiagram splits a line forking at both ends into branches around a trunk", () => {
  const diagram = buildLineDiagram([
    pattern(["s1", "s2", "t1", "t2", "t3", "e1"], 5),
    pattern(["x1", "t1", "t2", "t3", "f1", "f2"], 3),
  ]);
  assert.deepEqual(
    diagram.segments.map((s) => [s.kind, s.stops, s.origin, s.terminal]),
    [
      ["start", ["s1", "s2"], true, false],
      ["start", ["x1"], true, false],
      ["trunk", ["t1", "t2", "t3"], false, false],
      ["end", ["e1"], false, true],
      ["end", ["f1", "f2"], false, true],
    ],
  );
  assert.deepEqual(diagramTermini(diagram), ["e1", "f2"]);
});

test("buildLineDiagram marks a mid-line variant as 'via'", () => {
  const diagram = buildLineDiagram([pattern(["a", "b", "c", "d"], 4), pattern(["a", "x", "d"], 1)]);
  assert.deepEqual(
    diagram.segments.map((s) => [s.kind, s.stops]),
    [
      ["trunk", ["a"]],
      ["via", ["b", "c"]],
      ["via", ["x"]],
      ["trunk", ["d"]],
    ],
  );
});

test("buildLineDiagram shows a looping pattern as-is rather than as a graph", () => {
  const diagram = buildLineDiagram([pattern(["a", "b", "c", "a"], 2), pattern(["b", "c", "d"], 1)]);
  assert.equal(diagram.segments.length, 1);
  assert.deepEqual(diagram.segments[0].stops, ["a", "b", "c", "a"]);
});

test("buildLineDiagram falls back to the busiest pattern when patterns cross each other", () => {
  const diagram = buildLineDiagram([pattern(["a", "b", "c"], 3), pattern(["c", "x", "a"], 1)]);
  assert.equal(diagram.segments.length, 1);
  assert.deepEqual(diagram.segments[0].stops, ["a", "b", "c"]);
});

test("mergeRememberedPatterns keeps a recent branch as not live and forgets old ones", () => {
  const day = 24 * 3600 * 1000;
  const merged = mergeRememberedPatterns(
    [pattern(["a", "b", "c"], 4)],
    [
      { stops: ["a", "b", "z"], lastSeen: T0 - day },
      { stops: ["a", "b", "old"], lastSeen: T0 - 30 * day },
      { stops: ["b", "c"], lastSeen: T0 - day }, // a run of the live one: folded in
    ],
    { now: T0 },
  );
  assert.deepEqual(
    merged.map((p) => [p.stops.join(">"), p.live]),
    [
      ["a>b>c", true],
      ["a>b>z", false],
    ],
  );
  const diagram = buildLineDiagram(merged);
  assert.deepEqual(
    diagram.segments.map((s) => [s.kind, s.stops, s.live]),
    [
      ["trunk", ["a", "b"], true],
      ["end", ["c"], true],
      ["end", ["z"], false],
    ],
  );
});

test("upcomingByStop lists each stop's next passages, soonest first, skipping past ones", () => {
  const journeys = parseEstimatedTimetable(
    payload([
      journey("T1", [call(1, "A", -10), call(2, "B", 4)]),
      journey("T2", [call(1, "A", 2), call(2, "B", 12)]),
      journey("T3", [call(1, "A", 20), call(2, "B", 30)]),
    ]),
  );
  const upcoming = upcomingByStop(journeys, { now: T0, limit: 2 });
  assert.deepEqual(
    upcoming.get("a").map((d) => d.toISOString()),
    [at(2), at(20)],
  );
  assert.deepEqual(
    upcoming.get("b").map((d) => d.toISOString()),
    [at(4), at(12)],
  );
});

test("formatWait shows minutes under an hour and a clock time beyond", () => {
  assert.equal(formatWait(new Date(T0 + 20000), T0), "proche");
  assert.equal(formatWait(new Date(T0 + 5 * 60000 + 10000), T0), "5 min");
  assert.equal(formatWait(new Date(T0 + 90 * 60000), T0), "10:30"); // 09:30Z = 10:30 in Paris
});

function line59Direction() {
  const journeys = parseEstimatedTimetable(
    payload([
      journey("T1", [call(1, "A", 0), call(2, "B", 2), call(3, "C", 4, 3)]),
      journey("T2", [call(1, "A", 10), call(2, "B", 12), call(3, "C", 14)]),
    ]),
  );
  return buildDirection(journeys, null, { now: T0 });
}

test("buildDirection maps platforms to diagram stops and remembers what it saw", () => {
  const direction = line59Direction();
  assert.deepEqual(direction.diagram.segments[0].stops, ["a", "b", "c"]);
  assert.equal(direction.names.get("c"), "C");
  assert.equal(direction.keyOfStop.get("3"), "c");
  assert.deepEqual(direction.memory.patterns, [{ stops: ["a", "b", "c"], lastSeen: T0 }]);
  assert.deepEqual(direction.memory.nodes.b, { name: "B", stopIds: ["2"] });
});

test("buildDirection still draws a remembered line when nothing runs right now", () => {
  const remembered = line59Direction().memory;
  const direction = buildDirection([], remembered, { now: T0 + 3600 * 1000 });
  assert.deepEqual(direction.diagram.segments[0].stops, ["a", "b", "c"]);
  assert.equal(direction.diagram.segments[0].live, false);
  assert.equal(direction.names.get("a"), "A");
});

test("placeVehicles puts a moving vehicle between the stop it left and the next, by GPS distance", () => {
  const direction = line59Direction();
  const stopCoords = new Map([
    ["2", [44.8, -0.6]],
    ["3", [44.81, -0.6]],
  ]);
  const placements = placeVehicles(
    direction,
    [
      // 1/4 of the way from B to C, on trip T1 (expected 3 min late at C)
      { id: "v1", tripId: "T1", directionId: 0, stopId: "3", moving: true, latitude: 44.8025, longitude: -0.6 },
      // stopped at A
      { id: "v2", tripId: "T2", directionId: 0, stopId: "1", moving: false, latitude: 44.79, longitude: -0.6 },
      // the other direction: not on this diagram
      { id: "v3", tripId: "T9", directionId: 1, stopId: "2", moving: true, latitude: 44.8, longitude: -0.6 },
      // a stop this direction doesn't serve
      { id: "v4", tripId: null, directionId: 0, stopId: "999", moving: true, latitude: 44.8, longitude: -0.6 },
    ],
    { directionRef: "0", stopCoords },
  );
  assert.equal(placements.length, 2);
  const [moving, stopped] = placements;
  assert.equal(moving.key, "c");
  assert.equal(moving.prevKey, "b");
  assert.ok(Math.abs(moving.fraction - 0.25) < 0.01, `fraction ${moving.fraction}`);
  assert.equal(moving.delayMinutes, 3);
  // waiting at its journey's first stop: no delay to speak of yet
  assert.deepEqual([stopped.key, stopped.prevKey, stopped.fraction, stopped.delayMinutes], ["a", null, 1, null]);
});

test("placeVehicles keeps a moving vehicle visibly off its stop's dot", () => {
  const direction = line59Direction();
  const [placement] = placeVehicles(
    direction,
    [{ id: "v1", tripId: "T1", directionId: 0, stopId: "3", moving: true, latitude: 44.81, longitude: -0.6 }],
    {
      directionRef: "0",
      stopCoords: new Map([
        ["2", [44.8, -0.6]],
        ["3", [44.81, -0.6]],
      ]),
    },
  );
  assert.equal(placement.fraction, 0.9);
});
