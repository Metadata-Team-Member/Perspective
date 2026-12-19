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
export function evaluateState(tRaw, modeOverride = null) {
  const t = clamp(tRaw, 0, DURATION);
  const chapter = getChapterForTime(t);

  // 1. Confidence marker percentage along the 0%–100% scale
  let markerPct = 50;
  if (t < 14) {
    markerPct = lerp(50, 62, smoothstep(3, 12, t));
  } else if (t < 30) {
    markerPct = lerp(62, 85, smoothstep(14.5, 18.5, t));
  } else if (t < 46) {
    markerPct = lerp(85, 60, smoothstep(32, 42, t));
  } else if (t < 64) {
    const s1 = smoothstep(47.2, 51.2, t);
    const s2 = smoothstep(53.2, 57.5, t);
    const s3 = smoothstep(59.0, 63.0, t);
    markerPct = 60 + (32 - 60) * s1 + (74 - 32) * s2 + (58 - 74) * s3;
  } else if (t < 80) {
    const tugR = smoothstep(66.5, 70.0, t);
    const tugL = smoothstep(71.5, 74.5, t);
    const calm = smoothstep(75.5, 79.0, t);
    markerPct = 58 + (67 - 58) * tugR + (46 - 67) * tugL + (56 - 46) * calm;
  } else {
    markerPct = 56 + Math.sin((t - 80) * 0.45) * 9;
  }

  // 2. Observer stance: 0 = Outside on vantage pedestal (z=3.75), 1 = On the line (z=0.58)
  let naturalOnLine = 0;
  if (t >= 14 && t < 30) {
    naturalOnLine = smoothstep(14.3, 17.5, t);
  } else if (t >= 30 && t < 34) {
    naturalOnLine = 1 - smoothstep(30.4, 33.8, t);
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
    eventBadge = isOnLine ? "Position fused to 85% — counter-evidence bounces off" : "Comparing: standing outside keeps the full view";
  } else if (t < 46) {
    eventBadge = isOnLine ? "Tunnel view on the line" : "Outside the scale — full 0%–100% spectrum in view";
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
    smoothstep(64.2, 66.2, t) * (1 - smoothstep(79.2, 81.2, t));

  // 5. Bounce-off counter-evidence pulse in Ch 2
  const bouncePulse =
    t >= 20 && t <= 29 ? ((t - 20) % 3.0) / 3.0 : -1;

  // 6. Evidence wave index in Ch 4
  let evidenceWave = -1;
  let evidenceProgress = 0;
  if (t >= 46.5 && t < 52.5) {
    evidenceWave = 0;
    evidenceProgress = clamp((t - 46.5) / 5.5, 0, 1);
  } else if (t >= 52.5 && t < 58.5) {
    evidenceWave = 1;
    evidenceProgress = clamp((t - 52.5) / 5.5, 0, 1);
  } else if (t >= 58.5 && t < 64.0) {
    evidenceWave = 2;
    evidenceProgress = clamp((t - 58.5) / 5.0, 0, 1);
  }

  // 7. Camera framing
  let camPos = [0, 5.4, 9.6];
  let camLook = [0, 0.7, 0.9];
  if (t < 14) {
    const p = smoothstep(0, 14, t);
    camPos = [lerp(-1.4, 0.4, p), lerp(5.8, 5.2, p), lerp(10.2, 9.2, p)];
  } else if (t < 30) {
    const p = smoothstep(14, 22, t);
    camPos = [lerp(0.4, 1.5, p), lerp(5.2, 5.2, p), lerp(9.2, 8.9, p)];
    camLook = [lerp(0, 1.1, p), 0.75, lerp(0.9, 0.55, p)];
  } else if (t < 46) {
    const p = smoothstep(30, 38, t);
    camPos = [lerp(1.5, 0.0, p), lerp(5.2, 7.3, p), lerp(8.9, 10.2, p)];
    camLook = [lerp(1.1, 0.0, p), 0.55, lerp(0.55, 1.55, p)];
  } else if (t < 64) {
    const p = smoothstep(46, 64, t);
    camPos = [Math.sin(p * Math.PI) * 1.1, 5.6, 9.3];
    camLook = [0, 0.75, 0.95];
  } else if (t < 80) {
    const p = smoothstep(64, 70, t);
    camPos = [0, lerp(5.6, 4.8, p), lerp(9.3, 9.8, p)];
    camLook = [0, 0.9, 1.4];
  } else {
    const a = ((t - 80) / 12) * 0.55;
    camPos = [Math.sin(a) * 3.8, 6.4, Math.cos(a) * 9.5];
    camLook = [0, 0.65, 1.0];
  }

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
