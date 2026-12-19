import { CHAPTERS, DURATION, evaluateState } from "./timeline.js";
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

  const scene = new PerspectiveScene(canvas);
  await scene.loadModels();
  if (loadingOverlay) loadingOverlay.hidden = true;

  const reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let currentTime = reducedMotion ? 36 : 0;
  let playing = !reducedMotion;
  let modeOverride = null; // null | "outside" | "on-line"
  let lastTs = performance.now();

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
    modeOutsideBtn.setAttribute("aria-pressed", String(modeOverride === "outside"));
    modeOnlineBtn.setAttribute("aria-pressed", String(modeOverride === "on-line"));
  }

  function renderFrame(dt) {
    const state = evaluateState(currentTime, modeOverride);
    scene.update(state, dt);

    scrubber.value = String(currentTime.toFixed(2));
    timeReadout.textContent = formatTime(currentTime) + " / " + formatTime(DURATION);

    captionTitle.textContent = "Chapter " + state.chapter.id + " · " + state.chapter.title;
    captionText.textContent = state.chapter.caption;
    eventBadge.textContent = state.eventBadge;

    // Colour-blind accessible telemetry HUD (icon + text + numbers)
    if (state.isOnLine) {
      hudStance.textContent = "▲ On the line (" + state.markerPct + "%)";
      hudStance.dataset.stance = "online";
      hudView.textContent = "Narrow tunnel (" + state.viewLowPct + "%–" + state.viewHighPct + "%)";
      hudView.dataset.stance = "online";
    } else {
      hudStance.textContent = "○ Outside the scale";
      hudStance.dataset.stance = "outside";
      hudView.textContent = "Full spectrum (0%–100%)";
      hudView.dataset.stance = "outside";
    }
    hudMarker.textContent = state.markerPct + "%";

    // Update SVG mini-gauge (CSP-safe: pure SVG geometry attributes)
    const xPos = (state.markerPctExact / 100) * 200;
    const bandX = (state.viewLowPct / 100) * 200;
    const bandW = Math.max(4, ((state.viewHighPct - state.viewLowPct) / 100) * 200);
    gaugeBand.setAttribute("x", bandX.toFixed(1));
    gaugeBand.setAttribute("width", bandW.toFixed(1));
    gaugeBand.setAttribute("class", state.isOnLine ? "gauge-band online" : "gauge-band outside");
    gaugeFill.setAttribute("width", xPos.toFixed(1));
    gaugeNeedle.setAttribute("cx", xPos.toFixed(1));

    for (const btn of chapterButtons) {
      const active = Number(btn.dataset.chapterId) === state.chapter.id;
      btn.setAttribute("aria-current", active ? "step" : "false");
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
    modeOverride = null;
    syncModeButtons();
    renderFrame(0.016);
  });
  modeOutsideBtn.addEventListener("click", () => {
    modeOverride = "outside";
    syncModeButtons();
    renderFrame(0.016);
  });
  modeOnlineBtn.addEventListener("click", () => {
    modeOverride = "on-line";
    syncModeButtons();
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
      modeOverride = modeOverride === "on-line" ? "outside" : "on-line";
      syncModeButtons();
      renderFrame(0.016);
    }
  });

  window.addEventListener("resize", () => scene.resize());

  // Expose deterministic inspection hook for automated visual testing
  window.__perspectiveApp = {
    seek(sec, mode = null) {
      playing = false;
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
  };

  syncPlayButton();
  syncModeButtons();
  renderFrame(0.016);

  function tick(now) {
    const dt = Math.min((now - lastTs) / 1000, 0.1);
    lastTs = now;
    if (playing) {
      currentTime += dt;
      if (currentTime >= DURATION) {
        currentTime = DURATION;
        playing = false;
        syncPlayButton();
      }
    }
    renderFrame(dt);
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

boot().catch((err) => {
  console.error("Failed to initialise 3D stage:", err);
});
