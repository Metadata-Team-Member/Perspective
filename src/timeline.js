// Deterministic timeline & state engine for Evaluating New Information.
// All positions, sightlines, marker percentages, and chapter transitions
// are pure functions of (timeSeconds, modeOverride).

export const DURATION = 100; // seconds (Chapter 6 extended so the longer closing caption is comfortable to read)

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
    title: "The Vantage Point",
    start: 30,
    end: 46,
    caption: "Instead, step back to the Vantage Point. Like reaching the top of a hill, this spot lets your sightlines reach all the way from 0% to 100% — keeping the entire spectrum in view.",
    defaultMode: "outside",
  },
  {
    id: 4,
    short: "4. Updating",
    title: "The Marker Moves, You Don't",
    start: 46,
    end: 64,
    caption: "A shaky rumour pulls confidence to 32%. A solid study shifts it to 74%. A later revision settles it at 58%. The marker glides freely while you stay steady at the Vantage Point.",
    defaultMode: "outside",
  },
  {
    id: 5,
    short: "5. Conversation",
    title: "“That's an interesting perspective”",
    start: 64,
    end: 80,
    caption: "When someone tries to enforce the nod or pull you into an argument, avoid stepping onto the line. You simply evaluate privately, stay neutral, and keep it conversational.",
    defaultMode: "outside",
  },
  {
    id: 6,
    short: "6. Open Horizon",
    title: "Healthy, Productive Scepticism",
    start: 80,
    end: 100,
    caption: "An example of a truth statement would be a Pink Lady apple that looks 100% red; however, upon further investigation we understand that it is actually absorbing other wavelengths of light and reflecting red light. Those open gaps keep 0% and 100% out of reach — leaving you free to discover deeper truths about reality as knowledge grows.",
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

// Quintic easing: zero velocity AND zero acceleration at both ends, so motion
// starts and settles without any visible kick.
export function smootherstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * t * (t * (t * 6 - 15) + 10);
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

// [time, position xyz, lookAt xyz]
const CAMERA_KEYS = [
  [0, [-1.4, 5.8, 10.2], [0, 0.7, 0.9]],
  [14, [0.4, 5.2, 9.2], [0, 0.7, 0.9]],
  [22, [1.5, 5.2, 8.9], [1.1, 0.75, 0.55]],
  [30, [1.5, 5.2, 8.9], [1.1, 0.75, 0.55]],
  [38, [0.0, 7.3, 10.2], [0, 0.55, 1.55]],
  [46, [0.0, 7.3, 10.2], [0, 0.55, 1.55]],
  [51, [0.6, 5.6, 9.3], [0, 0.75, 0.95]],
  [60, [-0.6, 5.6, 9.3], [0, 0.75, 0.95]],
  [64, [0, 5.6, 9.3], [0, 0.8, 1.1]],
  [70, [0, 4.9, 9.8], [0, 0.9, 1.4]],
  [80, [0, 4.9, 9.8], [0, 0.9, 1.4]],
  [85, [0.0, 5.9, 9.6], [0, 0.72, 1.1]],
];

function cameraAt(t) {
  // Chapter 6 finale: ease out of the conversation framing into a slow panoramic sweep
  if (t >= 85) {
    const e = smootherstep(85, DURATION, t);
    const a = e * 0.5;
    return [
      [Math.sin(a) * 3.4, lerp(5.9, 6.4, e), Math.cos(a) * 9.6],
      [0, 0.68, 1.0],
    ];
  }
  let i = 0;
  while (i < CAMERA_KEYS.length - 2 && t >= CAMERA_KEYS[i + 1][0]) i++;
  const k0 = CAMERA_KEYS[i];
  const k1 = CAMERA_KEYS[i + 1];
  const p = smootherstep(k0[0], k1[0], t);
  return [
    [0, 1, 2].map((j) => lerp(k0[1][j], k1[1][j], p)),
    [0, 1, 2].map((j) => lerp(k0[2][j], k1[2][j], p)),
  ];
}

/**
 * Compute full deterministic scene state at time t (0..DURATION).
 * modeOverride: null (follow story) | "outside" | "on-line"
 */
export function evaluateState(tRaw, modeOverride = null) {
  const t = clamp(tRaw, 0, DURATION);
  const chapter = getChapterForTime(t);

  // 1. Confidence marker percentage along the 0%–100% scale
  let markerPct = 50;
  if (t < 14) {
    markerPct = lerp(50, 62, smootherstep(3, 12, t));
  } else if (t < 30) {
    markerPct = lerp(62, 85, smootherstep(14.5, 18.5, t));
  } else if (t < 46) {
    markerPct = lerp(85, 60, smootherstep(32, 42, t));
  } else if (t < 64) {
    const s1 = smootherstep(47.2, 51.2, t);
    const s2 = smootherstep(53.2, 57.5, t);
    const s3 = smootherstep(59.0, 63.0, t);
    markerPct = 60 + (32 - 60) * s1 + (74 - 32) * s2 + (58 - 74) * s3;
  } else if (t < 80) {
    const tugR = smootherstep(66.5, 70.0, t);
    const tugL = smootherstep(71.5, 74.5, t);
    const calm = smootherstep(75.5, 79.0, t);
    markerPct = 58 + (67 - 58) * tugR + (46 - 67) * tugL + (56 - 46) * calm;
  } else {
    // Gentle breathing that starts from rest (zero velocity at t = 80)
    markerPct = 56 + 9 * Math.sin((t - 80) * 0.45) * smootherstep(80, 84, t);
  }

  // 2. Observer stance: 0 = Outside on vantage pedestal (z=3.75), 1 = On the line (z=0.58)
  let naturalOnLine = 0;
  if (t >= 14 && t < 30) {
    naturalOnLine = smootherstep(14.3, 17.8, t);
  } else if (t >= 30 && t < 34) {
    naturalOnLine = 1 - smootherstep(30.4, 34.0, t);
  } else {
    naturalOnLine = 0;
  }

  let onLineFactor = naturalOnLine;
  if (modeOverride === "outside") onLineFactor = 0;
  if (modeOverride === "on-line") onLineFactor = 1;

  const isOnLine = onLineFactor > 0.5;
  markerPct = clamp(markerPct, 5, 95);
  const markerX = pctToBarX(markerPct);

  const observerX = lerp(0, markerX, onLineFactor);
  const observerZ = lerp(3.75, 0.58, onLineFactor);
  const observerY = lerp(0.11, 0.0, onLineFactor);

  // Sightline endpoints along the beam (in %)
  const narrowLow = clamp(markerPct - 12, 0, 100);
  const narrowHigh = clamp(markerPct + 12, 0, 100);
  const viewLowPct = lerp(0, narrowLow, onLineFactor);
  const viewHighPct = lerp(100, narrowHigh, onLineFactor);

  // 3. Active callout / event label
  let eventBadge = "Observing incoming claims";
  let speechBubble = null;
  if (t < 14) {
    eventBadge = t < 5 ? "New information arrives" : "Initial mental estimate";
  } else if (t < 30) {
    eventBadge = isOnLine ? "Position fused to 85% — counter-evidence bounces off" : "Comparing: the Vantage Point keeps the full view";
  } else if (t < 46) {
    eventBadge = isOnLine ? "Tunnel view on the line" : "Vantage Point — full 0%–100% spectrum in view";
  } else if (t < 52.5) {
    eventBadge = "Unverified rumour → marker slides to 32%";
  } else if (t < 58.5) {
    eventBadge = "Solid independent study → marker shifts to 74%";
  } else if (t < 64) {
    eventBadge = "Later revision → marker settles at 58%";
  } else if (t < 80) {
    eventBadge = isOnLine
      ? "Pulled onto the line by social pressure"
      : "Staying conversational — evaluating quietly";
    if (t >= 66 && t < 71.2) {
      speechBubble = { speaker: "right", text: "Surely you agree with this?" };
    } else if (t >= 71.2 && t < 75.0) {
      speechBubble = { speaker: "left", text: "No — you have to push back!" };
    } else if (t >= 75.0 && t < 79.8) {
      speechBubble = { speaker: "observer", text: "“That’s an interesting perspective.”" };
    }
  } else {
    eventBadge = isOnLine
      ? "Locked to one spot on the line"
      : "Open horizon — healthy, productive scepticism";
  }

  // 4. Speakers visibility (Ch 5)
  const speakersAlpha =
    smootherstep(64.2, 66.6, t) * (1 - smootherstep(79.2, 81.6, t));

  // 5. Bounce-off counter-evidence pulse in Ch 2
  const bouncePulse =
    t >= 20 && t <= 29 ? ((t - 20) % 3.0) / 3.0 : -1;

  // 6. Evidence wave index in Ch 4
  let evidenceWave = -1;
  let evidenceProgress = 0;
  if (t >= 46.5 && t < 52.5) {
    evidenceWave = 0;
    evidenceProgress = smootherstep(46.5, 52.5, t);
  } else if (t >= 52.5 && t < 58.5) {
    evidenceWave = 1;
    evidenceProgress = smootherstep(52.5, 58.5, t);
  } else if (t >= 58.5 && t < 64.0) {
    evidenceWave = 2;
    evidenceProgress = smootherstep(58.5, 64.0, t);
  }

  // 7. Camera framing: one continuous path through keyframes, eased with
  // smootherstep so there are no cuts or velocity jumps at chapter boundaries.
  const [camPos, camLook] = cameraAt(t);

  return {
    t,
    chapter,
    markerPct: Math.round(markerPct),
    markerPctExact: markerPct,
    markerX,
    onLineFactor,
    isOnLine,
    observerPos: [observerX, observerY, observerZ],
    viewLowPct: Math.round(viewLowPct),
    viewLowExact: viewLowPct,
    viewHighExact: viewHighPct,
    viewHighPct: Math.round(viewHighPct),
    viewSpanPct: Math.round(viewHighPct - viewLowPct),
    eventBadge,
    speechBubble,
    speakersAlpha,
    bouncePulse,
    evidenceWave,
    evidenceProgress,
    camPos,
    camLook,
  };
}
