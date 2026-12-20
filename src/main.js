import { CHAPTERS, DURATION, evaluateState, pctToBarX } from "./timeline.js";
import { PerspectiveScene } from "./scene.js";

function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m + ":" + String(r).padStart(2, "0");
}

async function boot() {
  const canvas = document.getElementById("stage-canvas");
  const playBtn = document.getElementById("btn-play");
  const restartBtn = document.getElementById("btn-restart");
  const scrubber = document.getElementById("scrubber");
  const timeReadout = document.getElementById("time-readout");
  const chapterList = document.getElementById("chapter-list");
  const captionTitle = document.getElementById("caption-title");
  const captionText = document.getElementById("caption-text");
  const eventBadge = document.getElementById("event-badge");

  const hudStance = document.getElementById("hud-stance");
  const hudMarker = document.getElementById("hud-marker");
  const hudView = document.getElementById("hud-view");
  const gaugeFill = document.getElementById("gauge-fill");
  const gaugeNeedle = document.getElementById("gauge-needle");
  const gaugeBand = document.getElementById("gauge-band");

  const modeStoryBtn = document.getElementById("mode-story");
  const modeOutsideBtn = document.getElementById("mode-outside");
  const modeOnlineBtn = document.getElementById("mode-online");
  const loadingOverlay = document.getElementById("stage-loading");
  const modeTryBtn = document.getElementById("mode-try");
  const tryPanel = document.getElementById("try-it-panel");
  const trySlider = document.getElementById("try-slider");
  const tryValue = document.getElementById("try-value");
  const tryClaim = document.getElementById("try-claim");
  const captionBox = document.querySelector(".caption-box");
  if (captionBox) captionBox.setAttribute("aria-live", "polite");

  const scene = new PerspectiveScene(canvas);
  scrubber.max = String(DURATION);
  await scene.loadModels();
  if (loadingOverlay) loadingOverlay.hidden = true;

  const reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let currentTime = reducedMotion ? 36 : 0;
  let playing = !reducedMotion;
  let modeOverride = null; // null | "outside" | "on-line" | "try"
  let tryMarkerPct = 50;
  let tryOnLine = false;
  let lastTs = performance.now();
  scene.reducedMotion = reducedMotion;
  if (reducedMotion) scene.snapNextFrame();

  // Only touch the DOM when a displayed value actually changes.
  const lastShown = new Map();
  function setText(el, value) {
    if (lastShown.get(el) !== value) { lastShown.set(el, value); el.textContent = value; }
  }
  function setAttr(el, name, value) {
    const key = el === null ? null : name;
    if (el.getAttribute(key) !== value) el.setAttribute(key, value);
  }

  // Build chapter buttons
  const chapterButtons = CHAPTERS.map((ch) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chapter-pill";
    btn.textContent = ch.short;
    btn.dataset.chapterId = String(ch.id);
    btn.addEventListener("click", () => {
      currentTime = ch.start + 0.1;
      modeOverride = null;
      syncModeButtons();
      renderFrame(0.016);
    });
    chapterList.appendChild(btn);
    return btn;
  });

  function syncPlayButton() {
    playBtn.textContent = playing ? "Pause" : "Play";
    playBtn.setAttribute("aria-pressed", String(playing));
  }

  function syncModeButtons() {
    modeStoryBtn.setAttribute("aria-pressed", String(modeOverride === null));
    modeOutsideBtn.setAttribute("aria-pressed", String(modeOverride === "outside" || (modeOverride === "try" && !tryOnLine)));
    modeOnlineBtn.setAttribute("aria-pressed", String(modeOverride === "on-line" || (modeOverride === "try" && tryOnLine)));
    if (modeTryBtn) modeTryBtn.setAttribute("aria-pressed", String(modeOverride === "try"));
    if (tryPanel) tryPanel.hidden = modeOverride !== "try";
  }

  function renderFrame(dt) {
    let state = evaluateState(currentTime, modeOverride === "try" ? null : modeOverride);
    if (modeOverride === "try") {
      state = {
        ...state,
        markerPct: tryMarkerPct,
        markerPctExact: tryMarkerPct,
        markerX: pctToBarX(tryMarkerPct),
        onLineFactor: tryOnLine ? 1 : 0,
        isOnLine: tryOnLine,
        eventBadge: tryClaim?.value ? "Evaluating: " + tryClaim.value.slice(0, 40) : "Try it — slide your estimate",
        speechBubble: null,
      };
    }
    scene.update(state, dt);

    const scrub = currentTime.toFixed(2);
    if (scrubber.value !== scrub && document.activeElement !== scrubber) scrubber.value = scrub;
    else if (document.activeElement !== scrubber && scrubber.value !== scrub) scrubber.value = scrub;
    setText(timeReadout, formatTime(currentTime) + " / " + formatTime(DURATION));

    setText(captionTitle, "Chapter " + state.chapter.id + " · " + state.chapter.title);
    setText(captionText, state.chapter.caption);
    setText(eventBadge, state.eventBadge);

    // HUD follows the smoothed stance so labels change exactly when the scene settles
    const stance = Math.max(0, Math.min(1, scene.stance));
    const onLine = stance > 0.5;
    const m = state.markerPctExact;
    const lowExact = (m - 12 < 0 ? 0 : m - 12) * stance;
    const highExact = 100 + ((m + 12 > 100 ? 100 : m + 12) - 100) * stance;
    const low = Math.round(lowExact);
    const high = Math.round(highExact);

    // Colour-blind accessible telemetry HUD (icon + text + numbers)
    if (onLine) {
      setText(hudStance, "▲ On the line (" + state.markerPct + "%)");
      if (hudStance.dataset.stance !== "online") hudStance.dataset.stance = "online";
      setText(hudView, "Narrow tunnel (" + low + "%–" + high + "%)");
      if (hudView.dataset.stance !== "online") hudView.dataset.stance = "online";
    } else {
      setText(hudStance, "○ Vantage Point");
      if (hudStance.dataset.stance !== "outside") hudStance.dataset.stance = "outside";
      setText(hudView, "Full spectrum (0%–100%)");
      if (hudView.dataset.stance !== "outside") hudView.dataset.stance = "outside";
    }
    setText(hudMarker, state.markerPct + "%");

    // Update SVG mini-gauge (CSP-safe: pure SVG geometry attributes)
    const xPos = ((m / 100) * 200).toFixed(1);
    const bandX = ((lowExact / 100) * 200).toFixed(1);
    const bandW = Math.max(4, ((highExact - lowExact) / 100) * 200).toFixed(1);
    setAttr(gaugeBand, "x", bandX);
    setAttr(gaugeBand, "width", bandW);
    setAttr(gaugeBand, "class", onLine ? "gauge-band online" : "gauge-band outside");
    setAttr(gaugeFill, "width", xPos);
    setAttr(gaugeNeedle, "cx", xPos);

    for (const btn of chapterButtons) {
      const active = Number(btn.dataset.chapterId) === state.chapter.id;
      setAttr(btn, "aria-current", active ? "step" : "false");
    }
  }

  playBtn.addEventListener("click", () => {
    if (currentTime >= DURATION - 0.1) currentTime = 0;
    playing = !playing;
    syncPlayButton();
  });

  restartBtn.addEventListener("click", () => {
    currentTime = 0;
    modeOverride = null;
    playing = true;
    syncModeButtons();
    syncPlayButton();
    renderFrame(0.016);
  });

  scrubber.addEventListener("input", () => {
    currentTime = Number(scrubber.value);
    renderFrame(0.016);
  });

  modeStoryBtn.addEventListener("click", () => {
    if (modeOverride === "try" && !reducedMotion && currentTime < DURATION - 0.1) {
      playing = true;
      syncPlayButton();
    }
    modeOverride = null;
    syncModeButtons();
    renderFrame(0.016);
  });
  modeOutsideBtn.addEventListener("click", () => {
    if (modeOverride === "try") {
      tryOnLine = false;
      syncModeButtons();
      renderFrame(0.016);
      return;
    }
    modeOverride = "outside";
    syncModeButtons();
    renderFrame(0.016);
  });
  modeOnlineBtn.addEventListener("click", () => {
    if (modeOverride === "try") {
      tryOnLine = true;
      syncModeButtons();
      renderFrame(0.016);
      return;
    }
    modeOverride = "on-line";
    syncModeButtons();
    renderFrame(0.016);
  });
  modeTryBtn?.addEventListener("click", () => {
    modeOverride = "try";
    playing = false;
    syncModeButtons();
    syncPlayButton();
    renderFrame(0.016);
  });
  trySlider?.addEventListener("input", () => {
    tryMarkerPct = Number(trySlider.value);
    if (tryValue) tryValue.textContent = tryMarkerPct + "%";
    renderFrame(0.016);
  });

  window.addEventListener("keydown", (e) => {
    if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
    if (e.code === "Space") {
      e.preventDefault();
      playBtn.click();
    } else if (e.key === "r" || e.key === "R") {
      restartBtn.click();
    } else if (e.key >= "1" && e.key <= "6") {
      const idx = Number(e.key) - 1;
      if (CHAPTERS[idx]) {
        currentTime = CHAPTERS[idx].start + 0.1;
        renderFrame(0.016);
      }
    } else if (e.key === "m" || e.key === "M") {
      if (modeOverride === "try") tryOnLine = !tryOnLine;
      else modeOverride = modeOverride === "on-line" ? "outside" : "on-line";
      syncModeButtons();
      renderFrame(0.016);
    }
  });

  window.addEventListener("resize", () => scene.resize());

  // Expose deterministic inspection hook for automated visual testing
  window.__perspectiveApp = {
    seek(sec, mode = null) {
      playing = false;
      scene.snapNextFrame();
      currentTime = sec;
      modeOverride = mode;
      syncPlayButton();
      syncModeButtons();
      // Jump camera smoothly to target for instant crisp frame
      const st = evaluateState(currentTime, modeOverride);
      scene.smoothCamPos.set(...st.camPos);
      scene.smoothCamLook.set(...st.camLook);
      renderFrame(0.016);
    },
    getState() {
      return evaluateState(currentTime, modeOverride);
    },
    getVisual() {
      return { stance: scene.stance, cam: scene.smoothCamPos.toArray() };
    },
  };

  syncPlayButton();
  syncModeButtons();
  renderFrame(0.016);

  let settleUntil = 0;
  const origRenderFrame = renderFrame;
  renderFrame = function (dt) {
    origRenderFrame(dt);
    settleUntil = performance.now() + 3000; // keep easing camera/stance after a paused change
  };
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) settleUntil = performance.now() + 3000;
  });

  function tick(now) {
    if (document.hidden) {
      requestAnimationFrame(tick);
      return;
    }
    const dt = Math.min((now - lastTs) / 1000, 0.05);
    lastTs = now;
    if (playing && modeOverride !== "try") {
      currentTime += dt;
      if (currentTime >= DURATION) {
        currentTime = DURATION;
        playing = false;
        syncPlayButton();
      }
    }
    // Only render if playing, dragging, or recent mode change; otherwise skip after settle
    if (playing || scene.isDragging || modeOverride === "try" || now < settleUntil) {
      renderFrame(dt);
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

boot().catch((err) => {
  console.error("Failed to initialise 3D stage:", err);
});
