import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { pctToX, lerp, clamp } from "./timeline.js";

// Frame-rate independent exponential damping factor.
function dampAlpha(lambda, dt) {
  return 1 - Math.exp(-lambda * dt);
}

function dampAngle(current, target, lambda, dt) {
  let diff = target - current;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return current + diff * dampAlpha(lambda, dt);
}

// Give every mesh under a root its own transparent-capable material so a whole
// figure can fade in and out instead of popping.
function makeFadeable(root) {
  root.traverse((obj) => {
    if (obj.isMesh) {
      obj.material = obj.material.clone();
      obj.material.transparent = true;
    }
  });
}

function setFade(root, opacity) {
  root.traverse((obj) => {
    if (obj.isMesh) obj.material.opacity = opacity;
  });
}

// Critically damped spring (no overshoot), advanced exactly over dt.
function springStep(x, v, target, omega, dt) {
  const dx = x - target;
  const e = Math.exp(-omega * dt);
  const temp = (v + omega * dx) * dt;
  return [target + (dx + temp) * e, (v - omega * temp) * e];
}

// Piecewise quintic Hermite through keys [[t, value], ...]; passes through every
// key with zero velocity, so there are no corners or kinks.
function hermiteAt(keys, t) {
  if (t <= keys[0][0]) return keys[0][1];
  const last = keys[keys.length - 1];
  if (t >= last[0]) return last[1];
  let i = 0;
  while (i < keys.length - 2 && t >= keys[i + 1][0]) i++;
  const [t0, v0] = keys[i];
  const [t1, v1] = keys[i + 1];
  const u = (t - t0) / (t1 - t0);
  const e = u * u * u * (u * (u * 6 - 15) + 10);
  return v0 + (v1 - v0) * e;
}

function makeTextSprite(text, options = {}) {
  const {
    fontSize = 36,
    color = "#E8EEF7",
    bg = "rgba(18, 25, 43, 0.88)",
    border = "rgba(99, 210, 198, 0.55)",
    padX = 24,
    padY = 14,
    scale = 0.0062,
  } = options;

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  const font = "600 " + fontSize + "px system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  ctx.font = font;
  const metrics = ctx.measureText(text);
  const w = Math.ceil(metrics.width + padX * 2);
  const h = Math.ceil(fontSize * 1.35 + padY * 2);
  canvas.width = w;
  canvas.height = h;

  ctx.font = font;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  // Rounded pill
  const r = Math.min(h / 2, 18);
  ctx.beginPath();
  ctx.moveTo(r, 2);
  ctx.lineTo(w - r, 2);
  ctx.quadraticCurveTo(w - 2, 2, w - 2, r);
  ctx.lineTo(w - 2, h - r);
  ctx.quadraticCurveTo(w - 2, h - 2, w - r, h - 2);
  ctx.lineTo(r, h - 2);
  ctx.quadraticCurveTo(2, h - 2, 2, h - r);
  ctx.lineTo(2, r);
  ctx.quadraticCurveTo(2, 2, r, 2);
  ctx.closePath();

  ctx.fillStyle = bg;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = border;
  ctx.stroke();

  ctx.fillStyle = color;
  ctx.fillText(text, w / 2, h / 2 + 1);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;

  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(w * scale, h * scale, 1);
  sprite.renderOrder = 10;
  return sprite;
}

export class PerspectiveScene {
  constructor(canvas) {
    this.canvas = canvas;
    this.ready = false;
    this.reducedMotion = false;
    // Smoothed stance: 0 = Vantage Point, 1 = on the line. Springs toward the
    // story/toggle target so mode switches, chapter jumps, scrubbing and
    // restarts glide instead of snapping.
    this.stance = 0;
    this.stanceVel = 0;
    this.viewF = 0;
    this.viewFVel = 0;
    this.initialised = false;
    this.snapNext = false;
    this._v1 = new THREE.Vector3();
    this._v2 = new THREE.Vector3();
    this._v3 = new THREE.Vector3();
    this._cTeal = new THREE.Color("#63D2C6");
    this._cCoral = new THREE.Color("#E88B5A");
    this._cMix = new THREE.Color();
    this.userOrbitX = 0;
    this.userOrbitY = 0;
    this.isDragging = false;
    this.lastPointer = { x: 0, y: 0 };

    // Renderer
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      powerPreference: "high-performance",
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.12;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap; // cheaper; soft look kept via 1024 map + lighting

    // Scene & calm deep-navy atmosphere
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color("#0F1629");
    this.scene.fog = new THREE.FogExp2("#0F1629", 0.032);

    // Camera
    this.camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.1, 80);
    this.camera.position.set(0, 5.4, 9.6);
    this.camera.lookAt(0, 0.7, 0.9);
    this.smoothCamPos = new THREE.Vector3(0, 5.4, 9.6);
    this.smoothCamLook = new THREE.Vector3(0, 0.7, 0.9);

    this._setupLights();
    this._setupStageFloor();
    this._setupSightlines();
    this._setupLabels();
    this._setupSpeechBubbles();
    this._setupPointerOrbit();

    // Model roots
    this.observerGroup = new THREE.Group();
    this.markerGroup = new THREE.Group();
    this.scaleGroup = new THREE.Group();
    this.pedestalGroup = new THREE.Group();
    this.speakerLeft = new THREE.Group();
    this.speakerRight = new THREE.Group();
    this.evidenceOrbs = [];

    this.scene.add(
      this.scaleGroup,
      this.pedestalGroup,
      this.markerGroup,
      this.observerGroup,
      this.speakerLeft,
      this.speakerRight
    );

    // Pedestal sits outside the confidence bar at Z = +3.75 (outside vantage circle)
    this.pedestalGroup.position.set(0, 0, 3.75);

    // Speakers positioned on left & right of observer for Ch 5
    this.speakerLeft.position.set(-2.6, 0, 3.25);
    this.speakerLeft.rotation.y = Math.PI * 0.42;
    this.speakerLeft.visible = false;

    this.speakerRight.position.set(2.6, 0, 3.25);
    this.speakerRight.rotation.y = -Math.PI * 0.42;
    this.speakerRight.visible = false;

    // Subtle deflection shield ring (appears when On the line in Ch 2)
    const shieldGeo = new THREE.RingGeometry(0.68, 0.78, 36);
    const shieldMat = new THREE.MeshBasicMaterial({
      color: "#E88B5A",
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0,
    });
    this.deflectRing = new THREE.Mesh(shieldGeo, shieldMat);
    this.deflectRing.rotation.y = Math.PI * 0.35;
    this.scene.add(this.deflectRing);

    this.resize();
  }

  _setupLights() {
    const hemi = new THREE.HemisphereLight("#C6DBFF", "#162038", 1.1);
    this.scene.add(hemi);

    const key = new THREE.DirectionalLight("#FFF5E4", 1.75);
    key.position.set(5.5, 11.5, 7.5);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.camera.near = 1;
    key.shadow.camera.far = 30;
    const d = 8.5;
    key.shadow.camera.left = -d;
    key.shadow.camera.right = d;
    key.shadow.camera.top = d;
    key.shadow.camera.bottom = -d;
    key.shadow.bias = -0.0005;
    this.scene.add(key);

    const rim = new THREE.DirectionalLight("#63D2C6", 0.75);
    rim.position.set(-7, 5, -6);
    this.scene.add(rim);

    const warmFill = new THREE.PointLight("#F2A93B", 0.9, 14);
    warmFill.position.set(0, 2.8, 0.5);
    this.markerLight = warmFill;
    this.scene.add(warmFill);
  }

  _setupStageFloor() {
    // Sleek dark matte studio disc floor with subtle concentric radar rings
    const floorGeo = new THREE.CircleGeometry(18, 64);
    const floorMat = new THREE.MeshStandardMaterial({
      color: "#121B31",
      roughness: 0.85,
      metalness: 0.1,
    });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.scene.add(floor);

    // Subtle polar reference grid
    const gridMat = new THREE.LineBasicMaterial({
      color: "#223254",
      transparent: true,
      opacity: 0.55,
    });
    for (const r of [2.5, 4.5, 6.8, 9.5]) {
      const pts = [];
      for (let i = 0; i <= 72; i++) {
        const a = (i / 72) * Math.PI * 2;
        pts.push(new THREE.Vector3(Math.cos(a) * r, 0.01, Math.sin(a) * r + 1.2));
      }
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      this.scene.add(new THREE.Line(geo, gridMat));
    }

    // Subtle starfield dust particles in the calm dark backdrop
    const starCount = 120;
    const positions = new Float32Array(starCount * 3);
    for (let i = 0; i < starCount; i++) {
      const angle = (i * 2.39996) % (Math.PI * 2);
      const rad = 11 + (i % 7) * 1.4;
      positions[i * 3] = Math.cos(angle) * rad;
      positions[i * 3 + 1] = 1.5 + (i % 11) * 0.65;
      positions[i * 3 + 2] = Math.sin(angle) * rad - 2.0;
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    const starMat = new THREE.PointsMaterial({
      color: "#7BA4D9",
      size: 0.08,
      transparent: true,
      opacity: 0.45,
    });
    this.scene.add(new THREE.Points(starGeo, starMat));
  }

  _setupSightlines() {
    // Translucent vision fan triangle from Observer -> Left view bound -> Right view bound
    const fanGeo = new THREE.BufferGeometry();
    const fanPos = new Float32Array(9);
    fanGeo.setAttribute("position", new THREE.BufferAttribute(fanPos, 3));
    this.fanMat = new THREE.MeshBasicMaterial({
      color: "#63D2C6",
      transparent: true,
      opacity: 0.17,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.visionFan = new THREE.Mesh(fanGeo, this.fanMat);
    this.scene.add(this.visionFan);

    // Two crisp sightline beams (matching the two angled lines in the concept diagram)
    this.leftBeamMat = new THREE.MeshBasicMaterial({
      color: "#63D2C6",
      transparent: true,
      opacity: 0.88,
    });
    this.rightBeamMat = new THREE.MeshBasicMaterial({
      color: "#63D2C6",
      transparent: true,
      opacity: 0.88,
    });

    const beamGeo = new THREE.CylinderGeometry(0.032, 0.032, 1, 10);
    beamGeo.rotateX(Math.PI / 2);
    this.leftBeam = new THREE.Mesh(beamGeo, this.leftBeamMat);
    this.rightBeam = new THREE.Mesh(beamGeo, this.rightBeamMat);
    this.scene.add(this.leftBeam, this.rightBeam);

    // Dashed indicator line for On-the-Line tunnel warning (colour-blind secondary pattern cue!)
    const dashGeo = new THREE.BufferGeometry();
    dashGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(12), 3));
    this.tunnelDashMat = new THREE.LineDashedMaterial({
      color: "#E88B5A",
      dashSize: 0.3,
      gapSize: 0.16,
      transparent: true,
      opacity: 0,
    });
    this.tunnelDash = new THREE.LineSegments(dashGeo, this.tunnelDashMat);
    this.scene.add(this.tunnelDash);
  }

  _setupLabels() {
    // 0% and 100% bold end-post labels + 50% midpoint label
    const lbl0 = makeTextSprite("0%", {
      fontSize: 42,
      color: "#FFD4B8",
      border: "rgba(232, 139, 90, 0.85)",
      scale: 0.0066,
    });
    lbl0.position.set(-4.0, 1.85, 0);
    this.scene.add(lbl0);

    const lbl50 = makeTextSprite("50%", {
      fontSize: 30,
      color: "#B8CBE6",
      border: "rgba(184, 203, 230, 0.45)",
      scale: 0.0056,
    });
    lbl50.position.set(0.0, 1.55, 0);
    this.scene.add(lbl50);

    const lbl100 = makeTextSprite("100%", {
      fontSize: 42,
      color: "#B9F5EE",
      border: "rgba(99, 210, 198, 0.85)",
      scale: 0.0066,
    });
    lbl100.position.set(4.0, 1.85, 0);
    this.scene.add(lbl100);

    // Subtle open-gap markers just outside the 0% and 100% ends
    const gapLeft = makeTextSprite("open gap", {
      fontSize: 24,
      color: "#C9D6EC",
      bg: "rgba(15, 22, 41, 0.7)",
      border: "rgba(166, 183, 212, 0.5)",
      scale: 0.0048,
      padX: 12,
      padY: 6,
    });
    gapLeft.position.set(-4.55, 1.55, 0.1);
    this.scene.add(gapLeft);

    const gapRight = makeTextSprite("open gap", {
      fontSize: 24,
      color: "#C9D6EC",
      bg: "rgba(15, 22, 41, 0.7)",
      border: "rgba(166, 183, 212, 0.5)",
      scale: 0.0048,
      padX: 12,
      padY: 6,
    });
    gapRight.position.set(4.55, 1.55, 0.1);
    this.scene.add(gapRight);

    // Pedestal label: "Vantage Point" — raised slightly so finale camera never clips it
    this.vantageLabel = makeTextSprite("Vantage Point", {
      fontSize: 28,
      color: "#B9F5EE",
      bg: "rgba(16, 26, 44, 0.85)",
      border: "rgba(99, 210, 198, 0.65)",
      scale: 0.0052,
    });
    this.vantageLabel.position.set(0, 0.35, 5.05);
    this.scene.add(this.vantageLabel);
  }

  _setupSpeechBubbles() {
    this.bubbles = {
      right: makeTextSprite("“Surely you agree with this?”", {
        fontSize: 30,
        color: "#FFE3B8",
        bg: "rgba(38, 28, 20, 0.92)",
        border: "rgba(242, 169, 59, 0.85)",
        scale: 0.0055,
      }),
      left: makeTextSprite("“No — you have to push back!”", {
        fontSize: 30,
        color: "#FFD2BE",
        bg: "rgba(42, 24, 22, 0.92)",
        border: "rgba(232, 139, 90, 0.85)",
        scale: 0.0055,
      }),
      observer: makeTextSprite("“That’s an interesting perspective.”", {
        fontSize: 32,
        color: "#D6FFF9",
        bg: "rgba(14, 38, 46, 0.95)",
        border: "rgba(99, 210, 198, 0.95)",
        scale: 0.0058,
      }),
    };
    this.bubbles.right.position.set(2.5, 2.25, 3.1);
    this.bubbles.left.position.set(-2.5, 2.25, 3.1);
    this.bubbles.observer.position.set(0, 2.35, 3.65);

    for (const b of Object.values(this.bubbles)) {
      b.visible = false;
      b.material.opacity = 0;
      this.scene.add(b);
    }
    this.bubbleOpacity = { right: 0, left: 0, observer: 0 };
    this.leanL = 0;
    this.leanR = 0;
  }

  _setupPointerOrbit() {
    const el = this.canvas;
    el.addEventListener("pointerdown", (e) => {
      this.isDragging = true;
      this.lastPointer = { x: e.clientX, y: e.clientY };
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener("pointermove", (e) => {
      if (!this.isDragging) return;
      const dx = e.clientX - this.lastPointer.x;
      const dy = e.clientY - this.lastPointer.y;
      this.lastPointer = { x: e.clientX, y: e.clientY };
      this.userOrbitX = clamp(this.userOrbitX - dx * 0.006, -0.75, 0.75);
      this.userOrbitY = clamp(this.userOrbitY + dy * 0.005, -0.35, 0.55);
    });
    const endDrag = () => {
      this.isDragging = false;
    };
    el.addEventListener("pointerup", endDrag);
    el.addEventListener("pointercancel", endDrag);
  }

  async loadModels() {
    const loader = new GLTFLoader();
    const loadOne = (url) =>
      new Promise((resolve, reject) => {
        loader.load(url, (gltf) => resolve(gltf.scene), undefined, reject);
      });

    const results = await Promise.allSettled([
      loadOne("./assets/models/observer.glb"),
      loadOne("./assets/models/speaker.glb"),
      loadOne("./assets/models/scale_rig.glb"),
      loadOne("./assets/models/marker_puck.glb"),
      loadOne("./assets/models/vantage_pedestal.glb"),
      loadOne("./assets/models/evidence_orb.glb"),
    ]);
    const [observer, speaker, scaleRig, markerPuck, pedestal, evidenceOrb] = results.map(r => r.status === "fulfilled" ? r.value : null);
    if (!observer || !scaleRig) {
      if (this.canvas.parentElement) {
        const note = document.createElement("div");
        note.className = "stage-loading";
        note.textContent = "Some 3D models could not load. The explainer continues with available visuals.";
        this.canvas.parentElement.appendChild(note);
      }
    }

    for (const root of [observer, speaker, scaleRig, markerPuck, pedestal, evidenceOrb]) {
      if (!root) continue;
      root.traverse((obj) => {
        if (obj.isMesh) {
          obj.castShadow = true;
          obj.receiveShadow = true;
        }
      });
    }

    // Observer faces the confidence scale (-Z in Three.js)
    if (observer) {
      observer.rotation.y = Math.PI;
      this.observerGroup.add(observer);
    }
    if (scaleRig) this.scaleGroup.add(scaleRig);
    if (markerPuck) this.markerGroup.add(markerPuck);
    if (pedestal) this.pedestalGroup.add(pedestal);

    if (speaker) {
      this.speakerLeft.add(speaker.clone());
      this.speakerRight.add(speaker.clone());
    }
    makeFadeable(this.speakerLeft);
    makeFadeable(this.speakerRight);

    // Create 6 reusable floating evidence orbs
    for (let i = 0; evidenceOrb && i < 6; i++) {
      const orb = evidenceOrb.clone();
      orb.visible = false;
      this.scene.add(orb);
      this.evidenceOrbs.push(orb);
    }

    // Procedural stylised Pink Lady apple for Chapter 6 metaphor
    this.appleGroup = new THREE.Group();
    this.appleGroup.visible = false;
    const appleGeo = new THREE.SphereGeometry(0.38, 24, 18);
    const appleMat = new THREE.MeshStandardMaterial({
      color: "#E85D4C",
      roughness: 0.55,
      metalness: 0.05,
    });
    const apple = new THREE.Mesh(appleGeo, appleMat);
    apple.castShadow = true;
    apple.receiveShadow = true;
    this.appleGroup.add(apple);
    // Stem
    const stemGeo = new THREE.CylinderGeometry(0.02, 0.025, 0.18, 8);
    const stemMat = new THREE.MeshStandardMaterial({ color: "#5C4033" });
    const stem = new THREE.Mesh(stemGeo, stemMat);
    stem.position.y = 0.42;
    this.appleGroup.add(stem);
    // Leaf
    const leafGeo = new THREE.SphereGeometry(0.12, 12, 8);
    const leafMat = new THREE.MeshStandardMaterial({ color: "#4CAF50" });
    const leaf = new THREE.Mesh(leafGeo, leafMat);
    leaf.scale.set(1.2, 0.35, 0.6);
    leaf.position.set(0.08, 0.48, 0);
    leaf.rotation.z = 0.4;
    this.appleGroup.add(leaf);
    this.appleGroup.position.set(0, 1.8, -1.2);
    this.scene.add(this.appleGroup);

    // Simple light rays (incoming white, reflecting red)
    // White light arrives from the upper left and lands on the apple;
    // only red light reflects back, down toward the viewer.
    const appleCentre = new THREE.Vector3(0, 1.8, -1.2);
    const inStart = new THREE.Vector3(-1.9, 3.0, -0.3);
    const inDir = appleCentre.clone().sub(inStart).normalize();
    const inLen = appleCentre.distanceTo(inStart) - 0.4;
    this.rayIn = new THREE.ArrowHelper(inDir, inStart, inLen, 0xffffff, 0.26, 0.16);
    const outStart = appleCentre.clone().add(new THREE.Vector3(0.22, -0.12, 0.3));
    const outDir = new THREE.Vector3(0.55, -0.45, 1).normalize();
    this.rayOut = new THREE.ArrowHelper(outDir, outStart, 1.5, 0xff5a4e, 0.26, 0.16);
    for (const ray of [this.rayIn, this.rayOut]) {
      ray.line.material.linewidth = 2;
      ray.traverse((o) => { if (o.material) { o.material.depthTest = false; o.material.transparent = true; } o.renderOrder = 5; });
    }
    this.rayIn.visible = false;
    this.rayOut.visible = false;
    this.scene.add(this.rayIn, this.rayOut);

    this.ready = true;
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(rect.width || 960, 320);
    const h = Math.max(rect.height || 540, 200);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // Keep roughly the desktop horizontal field of view on narrow (phone) stages so
    // side speech bubbles and the 0%/100% posts never clip off the left or right edge.
    const refAspect = 16 / 9;
    if (w / h < refAspect) {
      const halfH = Math.atan(Math.tan(THREE.MathUtils.degToRad(20)) * refAspect / (w / h));
      this.camera.fov = Math.min(62, THREE.MathUtils.radToDeg(halfH) * 2);
    } else {
      this.camera.fov = 40;
    }
    this.camera.updateProjectionMatrix();
  }

  _positionBeam(mesh, startVec, endVec) {
    const mid = this._v3.copy(startVec).add(endVec).multiplyScalar(0.5);
    const len = Math.max(startVec.distanceTo(endVec), 0.001);
    mesh.position.copy(mid);
    mesh.scale.set(1, 1, len);
    mesh.lookAt(endVec);
  }

  // Ask the next update to jump straight to the target (used by the test hook).
  snapNextFrame() {
    this.snapNext = true;
  }

  update(state, dtRaw = 0.016) {
    const dt = clamp(dtRaw, 0.001, 0.05);
    const snap = this.snapNext || !this.initialised;
    this.snapNext = false;
    this.initialised = true;
    if (this.reducedMotion) {
      this.stance = state.onLineFactor;
      this.stanceVel = 0;
    } else if (snap) {
      this.stance = state.onLineFactor;
      this.stanceVel = 0;
    } else {
      [this.stance, this.stanceVel] = springStep(this.stance, this.stanceVel, state.onLineFactor, 5.2, dt);
    }
    const stance = clamp(this.stance, 0, 1);

    const t = state.t;

    // 1. Move Confidence Marker smoothly along X
    this.markerGroup.position.set(state.markerX, 0, 0);
    this.markerGroup.rotation.y = Math.sin(t * 1.4) * 0.08;
    this.markerLight.position.set(state.markerX, 2.1, 0.3);

    // 2. Move Observer smoothly between the Vantage Point pedestal and the line,
    // driven by the smoothed stance rather than the raw target.
    const [sox, soy, soz] = state.observerPos;
    const ox = lerp(0, state.markerX, stance);
    const oz = lerp(3.75, 0.58, stance);
    const oy = lerp(0.11, 0.0, stance);
    void sox; void soy; void soz;
    this.observerGroup.position.set(ox, oy + Math.sin(t * 2.2) * 0.025, oz);

    // Turn observer gently toward active speaker in Ch 5, else face scale
    let targetYaw = 0;
    if (state.speechBubble?.speaker === "right") targetYaw = -0.35;
    else if (state.speechBubble?.speaker === "left") targetYaw = 0.35;
    this.observerGroup.rotation.y = snap ? targetYaw : dampAngle(this.observerGroup.rotation.y, targetYaw, 4.5, dt);

    // 3. Sightlines & Vision Fan (full-spectrum or tunnel)
    // Raise origin slightly higher from head so tunnel beams clear the observer body
    const origin = this._v1.set(ox, oy + 0.72, oz - 0.12);
    const leftX = pctToX(lerp(0, clamp(state.markerPctExact - 12, 0, 100), stance));
    const rightX = pctToX(lerp(100, clamp(state.markerPctExact + 12, 0, 100), stance));
    const leftTarget = this._v2.set(leftX, 0.68, 0.05);
    const rightTarget = this._viewR || (this._viewR = new THREE.Vector3());
    rightTarget.set(rightX, 0.68, 0.05);

    this._positionBeam(this.leftBeam, origin, leftTarget);
    this._positionBeam(this.rightBeam, origin, rightTarget);

    // Update fan triangle vertices
    const fanAttr = this.visionFan.geometry.attributes.position;
    fanAttr.setXYZ(0, origin.x, origin.y - 0.15, origin.z);
    fanAttr.setXYZ(1, leftTarget.x, leftTarget.y - 0.15, leftTarget.z);
    fanAttr.setXYZ(2, rightTarget.x, rightTarget.y - 0.15, rightTarget.z);
    fanAttr.needsUpdate = true;

    // Visual distinction between Outside (calm teal solid beams) and On-the-line (warm amber-coral narrow tunnel + dashed cues)
    const beamColor = this._cMix.copy(this._cTeal).lerp(this._cCoral, stance);
    this.leftBeamMat.color.copy(beamColor);
    this.rightBeamMat.color.copy(beamColor);
    this.fanMat.color.copy(beamColor);
    this.fanMat.opacity = lerp(0.18, 0.34, stance);
    // On the line, draw the narrow tunnel and its dashed cue over the observer's body
    // so the narrowed view stays readable from behind.
    const overlay = stance > 0.5;
    for (const m of [this.leftBeamMat, this.rightBeamMat, this.fanMat, this.tunnelDashMat]) {
      if (m.depthTest === overlay) { m.depthTest = !overlay; m.needsUpdate = true; }
    }
    const order = overlay ? 6 : 0;
    this.leftBeam.renderOrder = order;
    this.rightBeam.renderOrder = order;
    this.visionFan.renderOrder = order;
    this.tunnelDash.renderOrder = order + 1;

    // Dashed tunnel indicator for colour-blind secondary pattern cue
    const dashAttr = this.tunnelDash.geometry.attributes.position;
    dashAttr.setXYZ(0, origin.x, origin.y + 0.08, origin.z);
    dashAttr.setXYZ(1, leftTarget.x, leftTarget.y + 0.08, leftTarget.z);
    dashAttr.setXYZ(2, origin.x, origin.y + 0.08, origin.z);
    dashAttr.setXYZ(3, rightTarget.x, rightTarget.y + 0.08, rightTarget.z);
    dashAttr.needsUpdate = true;
    this.tunnelDash.computeLineDistances();
    this.tunnelDashMat.opacity = stance * 0.95;
    this.tunnelDash.visible = stance > 0.015;

    // 4. Evidence orbs across chapters
    for (let i = 0; i < this.evidenceOrbs.length; i++) {
      const orb = this.evidenceOrbs[i];
      orb.visible = false;
    }

    // Ch 1: gentle stream of incoming information orbs drifting toward the beam
    if (t < 14 && this.evidenceOrbs.length >= 4) {
      for (let i = 0; i < 4; i++) {
        const orb = this.evidenceOrbs[i];
        const cycle = ((t * 0.24 + i * 0.25) % 1);
        orb.visible = true;
        const startX = -3.2 + i * 2.1;
        orb.position.set(
          startX + Math.sin(t + i) * 0.25,
          2.6 - cycle * 1.45,
          -3.6 + cycle * 3.4
        );
        orb.rotation.set(t * 0.9 + i, t * 1.2, 0);
        const s = Math.sin(cycle * Math.PI) * 0.85 + 0.15;
        orb.scale.setScalar(s);
      }
    }

    // Ch 2: counter-evidence orb flies in from the left and BOUNCES OFF when On-the-line!
    this.deflectRing.material.opacity = 0;
    if (state.bouncePulse >= 0 && this.evidenceOrbs.length >= 1) {
      const orb = this.evidenceOrbs[0];
      orb.visible = true;
      const p = state.bouncePulse;
      if (state.isOnLine) {
        // Flies toward observer at markerX, hits shield at p=0.45, rebounds left!
        if (p < 0.45) {
          const u = hermiteAt([[0, 0], [1, 1]], p / 0.45);
          orb.position.set(lerp(-3.6, state.markerX - 0.75, u), 1.25 + Math.sin(u * Math.PI) * 0.3, 0.45);
        } else {
          const u = hermiteAt([[0, 0], [1, 1]], (p - 0.45) / 0.55);
          orb.position.set(lerp(state.markerX - 0.75, -3.9, u), 1.25 + Math.sin(u * Math.PI) * 0.9, lerp(0.45, -1.2, u));
          this.deflectRing.position.set(state.markerX - 0.65, 1.2, 0.48);
          this.deflectRing.material.opacity = (1 - u) * 0.85;
          this.deflectRing.scale.setScalar(0.8 + u * 0.7);
        }
      } else {
        // If user toggled "Outside", evidence glides cleanly into the scale instead of bouncing (Vantage Point toggle)
        orb.position.set(lerp(-3.6, 0.2, p), 1.65 - Math.sin(p * Math.PI) * 0.3, lerp(-2.2, 0.0, p));
      }
      orb.rotation.set(t * 2, t * 2.5, 0);
      // Fade in at the start of each pass and out at the end so the loop never pops
      const edge = Math.min(1, p / 0.12, (1 - p) / 0.12);
      const windowFade = Math.min(1, Math.max(0, (t - 20) / 0.6), Math.max(0, (29 - t) / 0.6));
      orb.scale.setScalar(Math.max(0.001, 0.95 * edge * windowFade));
    }

    // Ch 4: Three distinct evidence waves gliding into the scale
    if (state.evidenceWave >= 0 && this.evidenceOrbs.length >= 3) {
      const orb = this.evidenceOrbs[state.evidenceWave];
      orb.visible = true;
      const p = state.evidenceProgress;
      const targets = [-1.44, 1.92, 0.64]; // 32%, 74%, 58%
      const tx = targets[state.evidenceWave];
      orb.position.set(
        lerp(tx * 1.15, tx, p),
        lerp(3.2, 1.35, Math.min(p * 1.4, 1)),
        lerp(-3.0, 0.0, Math.min(p * 1.3, 1))
      );
      orb.rotation.set(t * 1.4, t * 1.8, 0);
      const fade = p < 0.85 ? 1 : 1 - (p - 0.85) / 0.15;
      orb.scale.setScalar(1.05 * clamp(fade, 0.01, 1));
    }

    // 5. Speakers & Speech Bubbles (Ch 5)
    const sa = state.speakersAlpha;
    this.speakerLeft.visible = sa > 0.01;
    this.speakerRight.visible = sa > 0.01;
    if (sa > 0.01) {
      const lift = lerp(-0.6, 0, sa);
      this.speakerLeft.position.y = lift;
      this.speakerRight.position.y = lift;
      setFade(this.speakerLeft, sa);
      setFade(this.speakerRight, sa);
      // Subtle leaning gesture when speaking, eased in and out
      const leanTargetR = state.speechBubble?.speaker === "right" ? 0.12 : 0;
      const leanTargetL = state.speechBubble?.speaker === "left" ? -0.12 : 0;
      const la = snap ? 1 : dampAlpha(5, dt);
      this.leanR += (leanTargetR - this.leanR) * la;
      this.leanL += (leanTargetL - this.leanL) * la;
      this.speakerRight.rotation.z = this.leanR;
      this.speakerLeft.rotation.z = this.leanL;
    }

    // Speech bubbles cross-fade instead of switching on and off abruptly
    const ba = snap ? 1 : dampAlpha(7, dt);
    for (const [key, sprite] of Object.entries(this.bubbles)) {
      const target = state.speechBubble?.speaker === key ? 1 : 0;
      this.bubbleOpacity[key] += (target - this.bubbleOpacity[key]) * ba;
      if (target === 0 && this.bubbleOpacity[key] < 0.01) this.bubbleOpacity[key] = 0;
      sprite.material.opacity = this.bubbleOpacity[key];
      sprite.visible = this.bubbleOpacity[key] > 0.005;
    }
    if (state.speechBubble?.speaker === "observer") {
      this.bubbles.observer.position.set(ox, oy + 2.25, oz - 0.1);
    }

    // 7. Chapter 6 Pink Lady apple + light rays (metaphor for open gaps)
    const inCh6 = state.chapter.id === 6 && state.t >= 80;
    this.appleGroup.visible = inCh6;
    this.rayIn.visible = inCh6;
    this.rayOut.visible = inCh6;
    if (inCh6) {
      this.appleGroup.rotation.y = t * 0.4;
      this.appleGroup.position.y = 1.8 + Math.sin(t * 1.2) * 0.04;
    }

    // Adapt speech bubble positions on narrow viewports to avoid left-edge clipping
    const aspect = this.camera.aspect;
    if (aspect < 1.45) {
      this.bubbles.left.position.x = -1.85;
      this.bubbles.right.position.x = 1.85;
    } else {
      this.bubbles.left.position.x = -2.5;
      this.bubbles.right.position.x = 2.5;
    }
    const targetCam = this._camT || (this._camT = new THREE.Vector3());
    const targetLook = this._lookT || (this._lookT = new THREE.Vector3());
    targetCam.set(...state.camPos);
    targetLook.set(...state.camLook);

    if (Math.abs(this.userOrbitX) > 0.001 || Math.abs(this.userOrbitY) > 0.001) {
      const offset = this._off || (this._off = new THREE.Vector3());
      offset.copy(targetCam).sub(targetLook);
      const radius = offset.length();
      const baseTheta = Math.atan2(offset.x, offset.z);
      const basePhi = Math.acos(clamp(offset.y / radius, -0.95, 0.95));
      const theta = baseTheta + this.userOrbitX;
      const phi = clamp(basePhi - this.userOrbitY, 0.35, 1.38);
      targetCam.set(
        targetLook.x + radius * Math.sin(phi) * Math.sin(theta),
        targetLook.y + radius * Math.cos(phi),
        targetLook.z + radius * Math.sin(phi) * Math.cos(theta)
      );
      if (!this.isDragging) {
        const decay = Math.exp(-0.9 * dt);
        this.userOrbitX *= decay;
        this.userOrbitY *= decay;
      }
    }

    if (snap || this.reducedMotion) {
      this.smoothCamPos.copy(targetCam);
      this.smoothCamLook.copy(targetLook);
    } else {
      const alpha = dampAlpha(4.2, dt);
      this.smoothCamPos.lerp(targetCam, alpha);
      this.smoothCamLook.lerp(targetLook, alpha);
    }
    this.camera.position.copy(this.smoothCamPos);
    this.camera.lookAt(this.smoothCamLook);

    this.renderer.render(this.scene, this.camera);
  }
}
