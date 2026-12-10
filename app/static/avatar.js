// Eliza's bust-up "pseudo-Live2D" renderer.
// One WebGL mesh (grid) over the bust image; the vertex shader bends regions
// (head, face, cat, side hair, shoulders) with spring physics, so motion is a
// smooth warp rather than whole-layer translation. Eyes are real layers (eye white,
// iris, upper/lower lash, eyelid skin) driven by an eye-open parameter 0..1 with
// open/half/closed keyforms; the iris is clipped to the eye white. All eye layers
// go through the same head warp. The mouth is an alpha patch.
//
// Backend switch: createAvatar(canvas, {live2d: "path/to/model.model3.json"})
// uses pixi-live2d-display instead (real Cubism model). Without it, the mesh
// renderer below is used. Both return the same interface:
//   { setTalking(bool), destroy() }

const SPRITE = { w: 363, h: 438 };
const MESH_CONF = {
  face: "assets/eye/face_base.png",
  mouth: "assets/eliza_mouth.png",
  white: "assets/eye/eye_white.png",
  iris: "assets/eye/eye_iris.png",
  lid: "assets/eye/eye_lid_skin.png",
  lashU: "assets/eye/eye_lash_upper.png",
  lashL: "assets/eye/eye_lash_lower.png",
  cols: 36,
  rows: 52,
};

// Eye geometry in sprite pixels (same numbers as eliza-room-work/eyes/eyedef.py).
// Each curve is a quadratic through the values at (left corner, middle, right corner).
const EYES = [
  { xA: 125.3, xB: 161.8, top: [221, 211.5, 216], bot: [229, 239.8, 232], rim: [213.5, 205.2, 210], closed: [231, 234.5, 230] },
  { xA: 203.3, xB: 239.6, top: [219, 211.5, 215], bot: [233, 239.8, 234], rim: [212, 205.2, 209.5], closed: [229.5, 234, 231] },
];

const VS = `
attribute vec2 a_aux;          // body: sprite uv.  eye meshes: (t, v) grid parameters
uniform vec2 u_scale;      // image size relative to clip space
uniform vec2 u_offset;
uniform float u_breath, u_yaw, u_pitch, u_roll, u_hair, u_catX, u_catY, u_sway, u_wingY, u_wingX;
uniform int u_kind;        // 0 body, 1 white, 2 iris, 3 lid skin, 4 upper lash, 5 lower lash
uniform float u_open;      // eye-open parameter, 0 closed .. 1 open
uniform vec2 u_size;       // sprite size in px
uniform vec2 u_xr;         // eye x range (xA, xB)
uniform vec3 u_top, u_bot, u_rim, u_closed;
varying vec2 v_uv;
varying vec2 v_rest;
float sstep(float a, float b, float x){ return smoothstep(a, b, x); }
float qd(vec3 c, float t){ return c.x*2.0*(t-0.5)*(t-1.0) - c.y*4.0*t*(t-1.0) + c.z*2.0*t*(t-0.5); }

vec2 warp(vec2 uv){
  float x = uv.x, y = uv.y;
  float headW = 1.0 - sstep(0.60, 0.76, y);
  float bodyW = 1.0 - headW;
  float faceW = exp(-((x-0.5)*(x-0.5)/0.022 + (y-0.51)*(y-0.51)/0.03));
  float catW  = (1.0 - sstep(0.12, 0.26, y)) * exp(-(x-0.5)*(x-0.5)/0.04);
  float wingW = exp(-(y-0.40)*(y-0.40)/0.006) * ((1.0 - sstep(0.19, 0.24, x)) + sstep(0.76, 0.81, x));
  float wingSide = x < 0.5 ? -1.0 : 1.0;
  float side  = (1.0 - sstep(0.12, 0.32, x)) + sstep(0.68, 0.88, x);
  float sideW = side * sstep(0.38, 0.68, y) * (1.0 - sstep(0.68, 0.74, y)) * (1.0 - wingW);
  vec2 p = uv;

  // breathing: shoulders rise and widen a little, head rides along
  float lift = u_breath * (0.007 * bodyW * (1.0 - sstep(0.72, 1.0, y)) + 0.006 * headW);
  p.y -= lift;
  p.x += (x - 0.5) * u_breath * 0.010 * bodyW;

  // head roll around the neck pivot
  vec2 piv = vec2(0.5, 0.72);
  float a = u_roll * headW;
  vec2 d = p - piv;
  d.y *= 0.68; // aspect fix (image is taller than wide)
  d = vec2(d.x*cos(a) - d.y*sin(a), d.x*sin(a) + d.y*cos(a));
  d.y /= 0.68;
  p = piv + d;

  // yaw / pitch: front features move more than the back of the head
  float front = 0.016 * headW + 0.030 * faceW;
  float back  = 0.006 * headW * (1.0 - faceW);
  p.x += u_yaw * (front - back) + u_yaw * 0.004 * bodyW;
  p.y += u_pitch * (0.010 * headW + 0.018 * faceW);

  // wings: float + flutter, lag behind the head, a bit of parallax opposite to the face
  p.y += u_wingY * wingW * 0.018;
  p.x += (u_wingX * 0.020 - u_yaw * 0.010) * wingW + u_wingY * wingW * wingSide * 0.006;

  // hair physics (lagging spring) - strength grows toward the tips
  float tip = sstep(0.38, 0.70, y);
  p.x += u_hair * sideW * (0.6 + tip) * 0.030;
  p.x += u_sway * 0.004 * sideW * tip;

  // cat on head: own spring, pivot at its base
  p.x += u_catX * catW * 0.035 * (1.0 + (0.28 - y) * 3.0);
  p.y += u_catY * catW * 0.020;
  return p;
}

// Eyelid keyforms. progress(open, t): 0 = rest (open), 1 = lash on the closed curve.
// Three keyforms (open=1, half=.5, closed=0), quadratic interpolation; the corners
// lag behind the middle at the half keyform so the lid bends instead of sliding.
float lidProgress(float o, float t){
  float half_ = 0.34 + 0.22 * sin(3.14159 * t);
  return 1.0 * 2.0*(o-0.5)*(o-1.0) - half_ * 4.0*o*(o-1.0);   // value 0 at o=1
}

void main(){
  vec2 uv;                 // rest position, sprite uv
  vec2 texUv;              // where the layer texture is sampled
  if (u_kind == 0) {
    uv = a_aux; texUv = uv;
  } else {
    float xw = u_xr.y - u_xr.x;
    float px = (u_xr.x - 1.0) + a_aux.x * (xw + 2.0);
    float tt = clamp((px - u_xr.x) / xw, 0.0, 1.0);
    float top = qd(u_top, tt), bot = qd(u_bot, tt), rim = qd(u_rim, tt), clo = qd(u_closed, tt);
    float D = clo - top;
    float pr = lidProgress(u_open, tt);
    float py = 0.0;
    if (u_kind == 1 || u_kind == 2) {          // white / iris: static quad over the eye
      py = mix(rim - 3.0, bot + 4.0, a_aux.y);
      texUv = vec2(px, py) / u_size; uv = texUv;
    } else if (u_kind == 4) {                   // upper lash: bend down to the closed arc
      float yRest = mix(rim - 1.5, top + 0.6, a_aux.y);
      float thick = mix(0.72, 1.0, u_open);
      py = top + pr * D + (yRest - top) * thick;
      texUv = vec2(px, yRest) / u_size;
      uv = vec2(px, py) / u_size;
    } else if (u_kind == 3) {                   // eyelid skin: covers from the open lash edge to the moving lid edge
      float extra = pow(max(1.0 - u_open, 0.0), 3.0) * max(bot + 1.2 - clo, 0.0);
      float edge = max(top, top + pr * D - 0.7 * smoothstep(0.0, 0.15, pr)) + extra;   // lid edge hides under the lash
      float ext = 2.5 * min(1.0, (1.0 - u_open) * 8.0);   // tuck the lid under the lash so no seam shows
      py = (top - ext) + a_aux.y * (edge - top + ext);
      texUv = vec2(px, py) / u_size; uv = texUv;
    } else {                                    // lower lash: rises a hair, fades while shut
      float yRest = mix(bot - 0.2, bot + 3.4, a_aux.y);
      py = yRest - (1.0 - u_open) * 1.2;
      texUv = vec2(px, yRest) / u_size;
      uv = vec2(px, py) / u_size;
    }
  }
  vec2 p = warp(uv);
  v_uv = texUv;
  v_rest = uv;
  vec2 clip = vec2(p.x, 1.0 - p.y) * u_scale + u_offset;
  gl_Position = vec4(clip, 0.0, 1.0);
}`;

const FS = `
precision mediump float;
precision highp int;
varying vec2 v_uv;
varying vec2 v_rest;
uniform sampler2D u_tex, u_mouth, u_white;
uniform float u_mouthAmt, u_alpha;
uniform vec2 u_gaze;       // iris offset in sprite uv
uniform int u_kind;
void main(){
  vec4 c;
  if (u_kind == 0) {
    c = texture2D(u_tex, v_uv);
    vec4 m = texture2D(u_mouth, v_uv);
    float km = m.a * u_mouthAmt;
    c = c * (1.0 - km) + m * km;           // premultiplied textures
  } else if (u_kind == 2) {
    // iris slides with the gaze but is clipped to the eye white
    c = texture2D(u_tex, v_uv - u_gaze) * texture2D(u_white, v_uv).a;
  } else {
    c = texture2D(u_tex, v_uv) * u_alpha;
  }
  gl_FragColor = c;
}`;

function loadImage(src) {
  return new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = rej;
    im.src = src;
  });
}

// critically-damped-ish spring
function spring(k, damp) {
  return { x: 0, v: 0, k, damp, step(target, dt) {
    const a = (target - this.x) * this.k - this.v * this.damp;
    this.v += a * dt; this.x += this.v * dt; return this.x;
  }};
}

async function createMeshAvatar(canvas) {
  const gl = canvas.getContext("webgl", { premultipliedAlpha: true, alpha: true, antialias: false });
  if (!gl) throw new Error("no webgl");
  const names = ["face", "mouth", "white", "iris", "lid", "lashU", "lashL"];
  const imgs = await Promise.all(names.map((n) => loadImage(MESH_CONF[n])));
  const imgAspect = imgs[0].width / imgs[0].height;
  const dbg = new URLSearchParams(location.search);

  const sh = (type, src) => {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  gl.useProgram(prog);

  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  names.forEach((n, i) => {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, imgs[i]);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  });
  const UNIT = { face: 0, mouth: 1, white: 2, iris: 3, lid: 4, lashU: 5, lashL: 6 };
  gl.uniform1i(gl.getUniformLocation(prog, "u_mouth"), UNIT.mouth);
  gl.uniform1i(gl.getUniformLocation(prog, "u_white"), UNIT.white);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  // meshes: body grid + one finer grid per eye layer (shared by both eyes, driven by uniforms)
  const meshes = {};
  function makeGrid(cols, rows, mapFn) {
    const v = [];
    for (let j = 0; j <= rows; j++) for (let i = 0; i <= cols; i++) v.push(...mapFn(i / cols, j / rows));
    const idx = [];
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
      const a = j * (cols + 1) + i, b = a + 1, c = a + cols + 1, d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
    const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.STATIC_DRAW);
    const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);
    return { vb, ib, n: idx.length };
  }
  meshes.body = makeGrid(MESH_CONF.cols, MESH_CONF.rows, (u, v) => [u, v]);
  meshes.quad = makeGrid(10, 6, (u, v) => [u, v]);
  meshes.lash = makeGrid(36, 8, (u, v) => [u, v]);
  meshes.lid = makeGrid(36, 10, (u, v) => [u, v]);
  const aux = gl.getAttribLocation(prog, "a_aux");
  gl.enableVertexAttribArray(aux);
  const bindMesh = (m) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, m.vb); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, m.ib);
    gl.vertexAttribPointer(aux, 2, gl.FLOAT, false, 0, 0);
  };

  const U = {};
  for (const n of ["u_scale", "u_offset", "u_breath", "u_yaw", "u_pitch", "u_roll", "u_hair", "u_catX", "u_catY", "u_sway", "u_wingX", "u_wingY",
    "u_mouthAmt", "u_alpha", "u_gaze", "u_kind", "u_open", "u_size", "u_xr", "u_top", "u_bot", "u_rim", "u_closed", "u_tex"])
    U[n] = gl.getUniformLocation(prog, n);
  gl.uniform2f(U.u_size, SPRITE.w, SPRITE.h);

  function drawLayer(kind, mesh, unit, alpha = 1) {
    gl.uniform1i(U.u_kind, kind); gl.uniform1i(U.u_tex, unit); gl.uniform1f(U.u_alpha, alpha);
    bindMesh(mesh);
    gl.drawElements(gl.TRIANGLES, mesh.n, gl.UNSIGNED_SHORT, 0);
  }

  // ---- input: pointer / device orientation / idle drift
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let look = { x: 0, y: 0 }, lastInput = -1e9;
  const onPointer = (e) => {
    const r = canvas.getBoundingClientRect();
    const cx = r.left + r.width * 0.5, cy = r.top + r.height * 0.4;
    look.x = Math.max(-1, Math.min(1, (e.clientX - cx) / (innerWidth * 0.45)));
    look.y = Math.max(-1, Math.min(1, (e.clientY - cy) / (innerHeight * 0.45)));
    lastInput = performance.now();
  };
  const onOrient = (e) => {
    if (e.gamma == null) return;
    look.x = Math.max(-1, Math.min(1, e.gamma / 30));
    look.y = Math.max(-1, Math.min(1, (e.beta - 45) / 30));
    lastInput = performance.now();
  };
  addEventListener("pointermove", onPointer, { passive: true });
  addEventListener("deviceorientation", onOrient, { passive: true });

  const yawS = spring(28, 9), pitchS = spring(28, 9), rollS = spring(20, 7);
  const hairS = spring(30, 3.2), catXS = spring(22, 2.6), catYS = spring(40, 5), wingXS = spring(14, 2.0);
  let talking = false, mouth = 0, mouthT = 0;
  // blink state machine: openness 1 -> 0 -> 1, natural timing
  let blinkAt = performance.now() + 1500, blinkStart = -1, doubleBlink = false, blinkDur = [70, 45, 130];
  const forceOpen = dbg.has("eyeopen") ? Math.max(0, Math.min(1, parseFloat(dbg.get("eyeopen")))) : null;
  const freeze = dbg.has("freeze");
  const dprCap = dbg.has("dpr") ? parseFloat(dbg.get("dpr")) : 2;
  let gaze = { x: 0, y: 0 };

  function resize() {
    const dpr = Math.min(devicePixelRatio || 1, dprCap);
    const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h);
    // fit image height to canvas height (with headroom for sway), anchor bottom-center
    const canvasAspect = w / h;
    const sy = 2 * 0.94, sx = sy * imgAspect / canvasAspect;
    gl.uniform2f(U.u_scale, sx, sy);
    gl.uniform2f(U.u_offset, -sx / 2, -1);
  }

  let visible = true, raf = 0, last = performance.now();
  const io = new IntersectionObserver((es) => { visible = es[0].isIntersecting; if (visible) loop(); });
  io.observe(canvas);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) loop(); });

  function frame(now) {
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    const t = now / 1000;
    const amp = reduced ? 0.35 : 1;
    resize();

    // target head pose
    let tx, ty;
    const idle = now - lastInput > 4000;
    if (idle) {
      tx = 0.45 * Math.sin(t * 0.37) + 0.2 * Math.sin(t * 0.91 + 1.3);
      ty = 0.25 * Math.sin(t * 0.29 + 0.7) + 0.1 * Math.sin(t * 1.13);
    } else { tx = look.x; ty = look.y; }
    const yaw = yawS.step(tx * amp, dt);
    const pitch = pitchS.step(ty * amp, dt);
    const roll = rollS.step((-tx * 0.06 + 0.025 * Math.sin(t * 0.53)) * amp, dt);

    // hair/cat lag: springs chase the head, display the difference
    const hair = hairS.step(yaw, dt) - yaw;
    const catX = catXS.step(yaw + roll * 6, dt) - (yaw + roll * 6);
    const breath = (Math.sin(t * 2 * Math.PI / 3.6) * 0.5 + 0.5) * amp;
    const catY = catYS.step(-breath, dt) + breath + Math.max(0, Math.sin(t * 0.8)) * 0.15;

    const wingX = wingXS.step(yaw, dt) - yaw;
    const wingY = Math.sin(t * 1.9) * 0.7 + Math.sin(t * 0.7 + 1) * 0.4 + breath * 0.5;

    // blink -> eye-open parameter. close ~70ms (ease-in), hold ~45ms, open ~130ms (ease-out);
    // 20% of blinks are doubles; 2-6s between blinks.
    let eyeOpen = 1;
    if (blinkStart < 0 && now >= blinkAt) { blinkStart = now; blinkDur = [60 + Math.random() * 20, 35 + Math.random() * 30, 100 + Math.random() * 50]; }
    if (blinkStart >= 0) {
      const e = now - blinkStart, [c, h, o] = blinkDur;
      if (e < c) { const k = e / c; eyeOpen = 1 - k * k; }
      else if (e < c + h) eyeOpen = 0;
      else if (e < c + h + o) { const k = (e - c - h) / o; eyeOpen = 1 - Math.sin(k * Math.PI / 2); }
      else {
        blinkStart = -1;
        if (!doubleBlink && Math.random() < 0.2) { doubleBlink = true; blinkAt = now + 110; }
        else { doubleBlink = false; blinkAt = now + 2000 + Math.random() * 4000; }
      }
    }
    if (forceOpen !== null) eyeOpen = forceOpen;
    window.__elizaEyeOpen = eyeOpen;   // for tests/debug

    // mouth: flap while the caption types
    if (talking) {
      if (now > mouthT) { mouth = mouth > 0.5 ? 0 : 1; mouthT = now + 70 + Math.random() * 110; }
    } else mouth = 0;
    if (freeze) mouth = 0;

    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    const F = freeze ? 0 : 1;
    gl.uniform1f(U.u_breath, breath * F);
    gl.uniform1f(U.u_yaw, yaw * F);
    gl.uniform1f(U.u_pitch, pitch * F);
    gl.uniform1f(U.u_roll, roll * F);
    gl.uniform1f(U.u_hair, hair * 1.6 * F);
    gl.uniform1f(U.u_catX, catX * 1.8 * F);
    gl.uniform1f(U.u_catY, catY * F);
    gl.uniform1f(U.u_wingX, wingX * 1.6 * F);
    gl.uniform1f(U.u_wingY, wingY * F);
    gl.uniform1f(U.u_sway, Math.sin(t * 1.7) * amp * F);
    gl.uniform1f(U.u_mouthAmt, mouth);
    gl.uniform1f(U.u_open, eyeOpen);

    // body (face with the eye sockets filled with skin) + mouth patch
    gl.uniform2f(U.u_gaze, 0, 0);
    drawLayer(0, meshes.body, UNIT.face);

    // eyes: iris follows the head turn a little (sprite px -> uv)
    const gx = Math.max(-1, Math.min(1, yaw * 1.1)) * 1.4 / SPRITE.w;
    const gy = Math.max(-1, Math.min(1, pitch * 1.1)) * 0.9 / SPRITE.h;
    for (const e of EYES) {
      gl.uniform2f(U.u_xr, e.xA, e.xB);
      gl.uniform3fv(U.u_top, e.top); gl.uniform3fv(U.u_bot, e.bot);
      gl.uniform3fv(U.u_rim, e.rim); gl.uniform3fv(U.u_closed, e.closed);
      drawLayer(1, meshes.quad, UNIT.white);
      gl.uniform2f(U.u_gaze, gx, gy);
      drawLayer(2, meshes.quad, UNIT.iris);
      gl.uniform2f(U.u_gaze, 0, 0);
      drawLayer(3, meshes.lid, UNIT.lid);
      drawLayer(4, meshes.lash, UNIT.lashU);
      drawLayer(5, meshes.lash, UNIT.lashL, Math.min(1, Math.max(0, (eyeOpen - 0.3) / 0.5)));
    }
  }
  function loop() {
    cancelAnimationFrame(raf);
    const tick = (now) => {
      if (!visible || document.hidden) return;
      frame(now);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  }
  loop();

  return {
    kind: "mesh",
    setTalking(v) { talking = v; },
    destroy() { cancelAnimationFrame(raf); io.disconnect(); removeEventListener("pointermove", onPointer); removeEventListener("deviceorientation", onOrient); },
  };
}

// --- real Live2D Cubism model (optional, behind a flag) ---------------------
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = rej;
    document.head.appendChild(s);
  });
}

async function createLive2DAvatar(canvas, modelUrl) {
  await loadScript("https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js");
  await loadScript("https://cdn.jsdelivr.net/npm/pixi.js@6.5.10/dist/browser/pixi.min.js");
  await loadScript("https://cdn.jsdelivr.net/npm/pixi-live2d-display@0.4.0/dist/cubism4.min.js");
  const PIXI = window.PIXI;
  const app = new PIXI.Application({ view: canvas, backgroundAlpha: 0, resizeTo: canvas, autoDensity: true, resolution: Math.min(devicePixelRatio, 2) });
  const model = await PIXI.live2d.Live2DModel.from(modelUrl);
  app.stage.addChild(model);
  const fit = () => {
    const s = (canvas.clientHeight * 1.0) / model.height * model.scale.y;
    model.scale.set(s); model.anchor?.set?.(0.5, 1);
    model.x = canvas.clientWidth / 2; model.y = canvas.clientHeight;
  };
  fit(); addEventListener("resize", fit);
  let talking = false;
  app.ticker.add(() => {
    const core = model.internalModel?.coreModel;
    if (core && talking) core.setParameterValueById("ParamMouthOpenY", 0.5 + 0.5 * Math.sin(performance.now() / 60));
  });
  return { kind: "live2d", setTalking(v) { talking = v; }, destroy() { app.destroy(false); } };
}

export async function createAvatar(canvas, opts = {}) {
  if (opts.live2d) {
    try { return await createLive2DAvatar(canvas, opts.live2d); }
    catch (e) { console.warn("live2d failed, falling back to mesh", e); }
  }
  try { return await createMeshAvatar(canvas); }
  catch (e) {
    console.warn("webgl avatar failed, static fallback", e);
    const img = document.createElement("img");
    img.src = "assets/eliza_base.png"; img.alt = "Eliza"; img.className = canvas.className;
    canvas.replaceWith(img);
    return { kind: "static", setTalking() {}, destroy() {} };
  }
}
