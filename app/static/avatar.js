// Eliza's bust-up "pseudo-Live2D" renderer.
// One WebGL mesh (grid) over the bust image; the vertex shader bends regions
// (head, face, cat, side hair, shoulders) with spring physics, so motion is a
// smooth warp rather than whole-layer translation. Blink and mouth are alpha
// patches sampled with the same UVs, so they follow the warp.
//
// Backend switch: createAvatar(canvas, {live2d: "path/to/model.model3.json"})
// uses pixi-live2d-display instead (real Cubism model). Without it, the mesh
// renderer below is used. Both return the same interface:
//   { setTalking(bool), destroy() }

const MESH_CONF = {
  base: "assets/eliza_base.png",
  blink: "assets/eliza_blink.png",
  mouth: "assets/eliza_mouth.png",
  cols: 36,
  rows: 52,
  // landmarks in image-normalized coords (x right, y down)
  neckY: 0.72,
  faceX: 0.5,
  faceY: 0.53,
};

const VS = `
attribute vec2 a_uv;
uniform vec2 u_scale;      // image size relative to clip space
uniform vec2 u_offset;
uniform float u_breath, u_yaw, u_pitch, u_roll, u_hair, u_catX, u_catY, u_sway, u_wingY, u_wingX;
varying vec2 v_uv;
float sstep(float a, float b, float x){ return smoothstep(a, b, x); }
void main(){
  vec2 uv = a_uv;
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

  v_uv = uv;
  vec2 clip = vec2(p.x, 1.0 - p.y) * u_scale + u_offset;
  gl_Position = vec4(clip, 0.0, 1.0);
}`;

const FS = `
precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_base, u_blink, u_mouth;
uniform float u_blinkAmt, u_mouthAmt;
void main(){
  vec4 c = texture2D(u_base, v_uv);
  vec4 b = texture2D(u_blink, v_uv);
  vec4 m = texture2D(u_mouth, v_uv);
  // textures are premultiplied (UNPACK_PREMULTIPLY_ALPHA)
  float kb = b.a * u_blinkAmt;
  c = c * (1.0 - kb) + b * kb;
  float km = m.a * u_mouthAmt;
  c = c * (1.0 - km) + m * km;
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
  const [base, blinkImg, mouthImg] = await Promise.all([MESH_CONF.base, MESH_CONF.blink, MESH_CONF.mouth].map(loadImage));
  const imgAspect = base.width / base.height;

  const sh = (type, src) => {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
  gl.linkProgram(prog);
  gl.useProgram(prog);

  // grid mesh
  const { cols, rows } = MESH_CONF;
  const uv = [];
  for (let j = 0; j <= rows; j++) for (let i = 0; i <= cols; i++) uv.push(i / cols, j / rows);
  const idx = [];
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const a = j * (cols + 1) + i, b = a + 1, c = a + cols + 1, d = c + 1;
    idx.push(a, b, c, b, d, c);
  }
  const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(uv), gl.STATIC_DRAW);
  const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, "a_uv");
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  const tex = (im, unit, name) => {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, im);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.uniform1i(gl.getUniformLocation(prog, name), unit);
  };
  tex(base, 0, "u_base"); tex(blinkImg, 1, "u_blink"); tex(mouthImg, 2, "u_mouth");
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  const U = {};
  for (const n of ["u_scale", "u_offset", "u_breath", "u_yaw", "u_pitch", "u_roll", "u_hair", "u_catX", "u_catY", "u_sway", "u_wingX", "u_wingY", "u_blinkAmt", "u_mouthAmt"])
    U[n] = gl.getUniformLocation(prog, n);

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
  let blinkAt = performance.now() + 1500, blinkStart = -1, doubleBlink = false;

  function resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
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

    // blink
    let blinkAmt = 0;
    if (blinkStart < 0 && now >= blinkAt) { blinkStart = now; }
    if (blinkStart >= 0) {
      const e = now - blinkStart; // close 70ms, hold 50ms, open 110ms
      if (e < 70) blinkAmt = e / 70; else if (e < 120) blinkAmt = 1;
      else if (e < 230) blinkAmt = 1 - (e - 120) / 110;
      else {
        blinkStart = -1;
        if (!doubleBlink && Math.random() < 0.2) { doubleBlink = true; blinkAt = now + 90; }
        else { doubleBlink = false; blinkAt = now + 2200 + Math.random() * 4300; }
      }
    }
    blinkAmt = blinkAmt > 0.4 ? 1 : 0; // pixel art: snap closed

    // mouth: flap while the caption types
    if (talking) {
      if (now > mouthT) { mouth = mouth > 0.5 ? 0 : 1; mouthT = now + 70 + Math.random() * 110; }
    } else mouth = 0;

    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(U.u_breath, breath);
    gl.uniform1f(U.u_yaw, yaw);
    gl.uniform1f(U.u_pitch, pitch);
    gl.uniform1f(U.u_roll, roll);
    gl.uniform1f(U.u_hair, hair * 1.6);
    gl.uniform1f(U.u_catX, catX * 1.8);
    gl.uniform1f(U.u_catY, catY);
    gl.uniform1f(U.u_wingX, wingX * 1.6);
    gl.uniform1f(U.u_wingY, wingY);
    gl.uniform1f(U.u_sway, Math.sin(t * 1.7) * amp);
    gl.uniform1f(U.u_blinkAmt, blinkAmt);
    gl.uniform1f(U.u_mouthAmt, mouth);
    gl.drawElements(gl.TRIANGLES, idx.length, gl.UNSIGNED_SHORT, 0);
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
    img.src = MESH_CONF.base; img.alt = "Eliza"; img.className = canvas.className;
    canvas.replaceWith(img);
    return { kind: "static", setTalking() {}, destroy() {} };
  }
}
