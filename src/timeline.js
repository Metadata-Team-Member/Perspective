// Deterministic timeline & state engine for Evaluating New Information.
// All positions, sightlines, marker percentages, and chapter transitions
// are pure functions of (timeSeconds, modeOverride).

export const DURATION = 92; // seconds

export const CHAPTERS = [
  {
    id: 1,
    short: "1. Stream",
    title: "The Information Stream",
    start: 0,
    end: 14,
    caption: "New claims arrive from people and media. Notice the deliberate gaps before 0% and 100%: your confidence estimate slides along the bar between them, never locking to an absolute.",
    defaultMode: "outside",
  },
  {
    id: 2,
    short: "2. The Trap",
    title: "Standing on the Line",
    start: 14,
    end: 30,
    caption: "When you step onto the scale and plant yourself at 85%, your view collapses into a narrow tunnel — and conflicting evidence feels like a personal attack.",
    defaultMode: "on-line",
  },
  {
    id: 3,
    short: "3. Step Back",
    title: "Outside the Confidence Scale",
    start: 30,
    end: 46,
    caption: "Instead, hold your position outside the scale. From this vantage point, your sightlines reach all the way from 0% to 100% — keeping the entire spectrum in view.",
    defaultMode: "outside",
  },
  {
    id: 4,
    short: "4. Updating",
    title: "The Marker Moves, You Don't",
    start: 46,
    end: 64,
    caption: "A shaky rumour pulls confidence to 32%. A solid study shifts it to 74%. A later revision settles it at 58%. The marker glides freely while you stay steady outside.",
    defaultMode: "outside",
  },
  {
    id: 5,
    short: "5. Conversation",
    title: "“That's an interesting perspective”",
    start: 64,
    end: 80,
    caption: "When someone tries to enforce the nod or pull you into an argument, you don't step onto the line. You evaluate privately, stay warm, and keep it conversational.",
    defaultMode: "outside",
  },
  {
    id: 6,
    short: "6. Open Horizon",
    title: "Healthy, Productive Scepticism",
    start: 80,
    end: 92,
    caption: "Even a Pink Lady apple that looks 100% red is actually absorbing other wavelengths and reflecting red light. Those open gaps keep 0% and 100% out of reach — leaving you free to discover deeper truths as knowledge grows.",
    defaultMode: "outside",
  },
];

export function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

export function getChapterForTime(t) {
  const time = clamp(t, 0, DURATION);
  for (let i = CHAPTERS.length - 1; i >= 0; i--) {
    if (time >= CHAPTERS[i].start) return CHAPTERS[i];
  }
  return CHAPTERS[0];
}

// Convert full-spectrum percentage (0..100) to world X coordinate (-4..+4) for sightlines
export function pctToX(pct) {
  return lerp(-4.0, 4.0, clamp(pct, 0, 100) / 100);
}

// Convert active confidence marker percentage (strictly 5..95) onto the inner bar (-3.2..+3.2),
// respecting the intentional open gaps before absolute 0% and 100%.
export function pctToBarX(pct) {
  const bounded = clamp(pct, 5, 95);
  return lerp(-3.15, 3.15, (bounded - 5) / 90);
}

/**
 * Compute full deterministic scene state at time t (0..DURATION).
 * modeOverride: null (follow story) | "outside" | "on-line"
 */