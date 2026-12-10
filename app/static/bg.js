// Room background that follows JST time-of-day and weather.
// Self-contained: polls api/state itself, crossfades two layers on top of the
// original room.jpg (which stays as the fallback if anything fails).
const TIMES = ["morning", "day", "evening", "night"];
const KNOWN = new Set([
  "morning-clear", "morning-rain", "day-clear", "day-rain",
  "evening-clear", "evening-rain", "night-clear", "night-rain",
  "night-snow", "day-snow",
]);
const FADE_MS = 2200;

function jstNow() {
  const d = new Date();
  const j = new Date(d.getTime() + (9 * 60 + d.getTimezoneOffset()) * 60000);
  return { mo: j.getMonth() + 1, min: j.getHours() * 60 + j.getMinutes() };
}

// minutes-of-day boundaries [morningStart, dayStart, eveningStart, nightStart]
function bounds(mo) {
  if (mo === 11 || mo === 12 || mo === 1 || mo === 2) return [6 * 60, 10 * 60, 15 * 60 + 30, 17 * 60 + 15]; // winter: dark early
  if (mo === 3 || mo === 10) return [5 * 60 + 30, 10 * 60, 16 * 60, 18 * 60];
  return [5 * 60, 10 * 60, 16 * 60, 18 * 60 + 30];
}

export function timeSlot(mo, min) {
  const [m, d, e, n] = bounds(mo);
  if (min >= m && min < d) return "morning";
  if (min >= d && min < e) return "day";
  if (min >= e && min < n) return "evening";
  return "night";
}

export function weatherKind(w) {
  if (!w) return "clear";
  const text = `${w.label || ""} ${w.icon || ""}`;
  if (/雪|みぞれ|snow|sleet|❄|🌨|☃|⛄/i.test(text)) return "snow";
  if (w.raining === true || /雨|雷|rain|shower|drizzle|storm|🌧|⛈|🌦|☔/i.test(text)) return "rain";
  return "clear"; // 晴れ / くもり / unknown
}

export function pickVariant(slot, kind) {
  let v;
  if (kind === "snow") v = slot === "morning" || slot === "day" ? "day-snow" : "night-snow";
  else v = `${slot}-${kind}`;
  return KNOWN.has(v) ? v : "day-clear";
}

const params = new URLSearchParams(location.search);
const forced = params.get("bg");
const root = document.querySelector(".stream .bg");
let z = 1, layers = [], active = -1, current = null, weather = null, token = 0;

function setup() {
  if (!root || layers.length) return;
  for (let i = 0; i < 2; i++) {
    const l = document.createElement("div");
    l.style.cssText = `position:absolute;inset:0;background:center/cover no-repeat;opacity:0;transition:opacity ${FADE_MS}ms ease-in-out;will-change:opacity`;
    root.appendChild(l);
    layers.push(l);
  }
}

function show(name, instant) {
  const url = `assets/bg/${name}.webp`;
  const my = ++token;
  const img = new Image();
  img.onload = () => {
    if (my !== token) return; // superseded
    const next = (active + 1) % 2;
    const incoming = layers[next], outgoing = layers[active];
    if (instant) incoming.style.transition = "none";
    incoming.style.zIndex = String(++z);
    incoming.style.backgroundImage = `url(${url})`;
    void incoming.offsetWidth;
    incoming.style.opacity = "1";
    if (outgoing) {
      if (instant) outgoing.style.transition = "none";
      // keep outgoing fully opaque until incoming is up, then fade it out
      setTimeout(() => { if (my === token) outgoing.style.opacity = "0"; }, instant ? 0 : FADE_MS);
    }
    if (instant) requestAnimationFrame(() => layers.forEach((l) => (l.style.transition = `opacity ${FADE_MS}ms ease-in-out`)));
    active = next;
    current = name;
    root.dataset.variant = name;
  };
  img.onerror = () => console.warn("bg variant failed, keeping current", name);
  img.src = url;
}

function evaluate() {
  try {
    setup();
    let name;
    if (forced && KNOWN.has(forced)) name = forced;
    else if (forced === "original") return;
    else { const t = jstNow(); name = pickVariant(timeSlot(t.mo, t.min), weatherKind(weather)); }
    if (name !== current) show(name, current === null);
  } catch (e) { console.warn("bg evaluate failed", e); }
}

async function poll() {
  try {
    const r = await fetch("api/state", { cache: "no-store" });
    if (r.ok) { const st = await r.json(); weather = st?.sensors?.weather || null; }
  } catch (e) { /* keep last known */ }
  evaluate();
}

if (root) {
  evaluate();
  if (!forced) {
    poll();
    setInterval(poll, 5 * 60_000);
    setInterval(evaluate, 60_000); // time may cross a boundary between polls
    document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
  }
}
