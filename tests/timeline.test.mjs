import test from "node:test";
import assert from "node:assert/strict";
import { CHAPTERS, DURATION, evaluateState, pctToX } from "../src/timeline.js";

test("chapters cover 0..DURATION contiguously", () => {
  assert.equal(CHAPTERS[0].start, 0);
  assert.equal(CHAPTERS.at(-1).end, DURATION);
  for (let i = 1; i < CHAPTERS.length; i++) {
    assert.equal(CHAPTERS[i].start, CHAPTERS[i - 1].end);
  }
});

test("standing outside keeps full 0%–100% spectrum in view", () => {
  const s = evaluateState(38);
  assert.equal(s.isOnLine, false);
  assert.equal(s.viewLowPct, 0);
  assert.equal(s.viewHighPct, 100);
  assert.equal(s.viewSpanPct, 100);
});

test("standing on the line collapses field of view into a narrow tunnel", () => {
  const s = evaluateState(24);
  assert.equal(s.isOnLine, true);
  assert.ok(s.viewSpanPct <= 30, "expected narrow tunnel, got " + s.viewSpanPct + "%");
});

test("mode override works at any timestamp", () => {
  const forcedOutside = evaluateState(24, "outside");
  assert.equal(forcedOutside.isOnLine, false);
  assert.equal(forcedOutside.viewSpanPct, 100);

  const forcedOnLine = evaluateState(55, "on-line");
  assert.equal(forcedOnLine.isOnLine, true);
  assert.ok(forcedOnLine.viewSpanPct <= 30);
});

test("marker moves across evidence waves in chapter 4 while observer stays outside", () => {
  const rumour = evaluateState(51.5);
  const study = evaluateState(57.8);
  const revision = evaluateState(63.2);
  assert.ok(rumour.markerPct < 40);
  assert.ok(study.markerPct > 68);
  assert.ok(revision.markerPct > 50 && revision.markerPct < 65);
  assert.equal(rumour.isOnLine, false);
  assert.equal(study.isOnLine, false);
  assert.equal(revision.isOnLine, false);
});

test("pctToX maps 0..100 to -4..+4", () => {
  assert.equal(pctToX(0), -4);
  assert.equal(pctToX(50), 0);
  assert.equal(pctToX(100), 4);
});

test("marker respects deliberate open gaps and never reaches absolute 0% or 100%", () => {
  for (let t = 0; t <= DURATION; t += 0.5) {
    const s = evaluateState(t);
    assert.ok(s.markerPct >= 5 && s.markerPct <= 95, "marker hit absolute at t=" + t + ": " + s.markerPct);
    assert.ok(s.markerX >= -3.2 && s.markerX <= 3.2, "marker crossed into gap at t=" + t + ": " + s.markerX);
  }
});

test("try-it style override keeps marker within open gaps", () => {
  const s = evaluateState(40, "outside");
  assert.ok(s.markerPct >= 5 && s.markerPct <= 95);
  const forced = evaluateState(40, "on-line");
  assert.ok(forced.isOnLine);
});
