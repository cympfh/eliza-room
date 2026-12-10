import { createAvatar } from "./avatar.js";

const $ = (id) => document.getElementById(id);
const WEEK = ["日", "月", "火", "水", "木", "金", "土"];
const params = new URLSearchParams(location.search);

// JST regardless of viewer's zone
function jstParts(d = new Date()) {
  const j = new Date(d.getTime() + (9 * 60 + d.getTimezoneOffset()) * 60000);
  return { y: j.getFullYear(), m: j.getMonth() + 1, d: j.getDate(), w: j.getDay(), H: j.getHours(), M: j.getMinutes() };
}
const pad = (n) => String(n).padStart(2, "0");
const startedAt = Date.now();

function tickClock() {
  const p = jstParts();
  $("clock").innerHTML = `${pad(p.H)}<span class="colon">:</span>${pad(p.M)}`;
  $("date").textContent = `${p.y}年${p.m}月${p.d}日（${WEEK[p.w]}） JST`;
  const s = Math.floor((Date.now() - startedAt) / 1000);
  $("uptime").textContent = `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}
setInterval(tickClock, 1000); tickClock();

let avatar = { setTalking() {} };
createAvatar($("eliza"), { live2d: params.get("live2d") || window.ELIZA_LIVE2D || null }).then((a) => (avatar = a));

// caption typewriter
let shownText = null, typeTimer = 0;
function typeCaption(text) {
  if (text === shownText) return;
  shownText = text;
  clearInterval(typeTimer);
  const el = $("captionText"); const chars = [...text]; let i = 0;
  el.textContent = "";
  avatar.setTalking(true);
  typeTimer = setInterval(() => {
    el.textContent = chars.slice(0, ++i).join("");
    if (i >= chars.length) { clearInterval(typeTimer); setTimeout(() => avatar.setTalking(false), 200); }
  }, 75);
}

const fmt = (v) => (v == null || Number.isNaN(v) ? "--" : Number(v).toFixed(1).replace(/\.0$/, ""));
const fmtH = (v) => (v == null ? "--" : Math.round(v));

function spark(svg, rows, key) {
  const pts = rows.map((r) => r[key]).filter((v) => v != null);
  if (pts.length < 2) { svg.innerHTML = ""; return; }
  const lo = Math.min(...pts), hi = Math.max(...pts), span = Math.max(hi - lo, 1);
  const xy = pts.map((v, i) => [(i / (pts.length - 1)) * 100, 26 - ((v - lo) / span) * 22]);
  const d = xy.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
  svg.innerHTML = `<path class="a" d="${d}L100,28L0,28Z"/><path class="l" d="${d}"/>`;
  svg.setAttribute("aria-label", `24時間: 最低${fmt(lo)}℃ 最高${fmt(hi)}℃`);
}

function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

function hm(iso) { if (!iso) return "--"; const p = jstParts(new Date(iso)); return `${p.m}/${p.d} ${pad(p.H)}:${pad(p.M)}`; }

let openIds = new Set(), firstRender = true;
function render(st) {
  const s = st.sensors || {};
  $("roomT").textContent = fmt(s.room?.temperature);
  $("roomH").textContent = fmtH(s.room?.humidity);
  $("outT").textContent = fmt(s.outdoor?.temperature);
  $("outH").textContent = fmtH(s.outdoor?.humidity);
  $("updated").textContent = `センサー: ${hm(s.at)} JST`;
  spark($("sparkRoom"), st.history || [], "room_t");
  spark($("sparkOut"), st.history || [], "out_t");

  const w = s.weather;
  if (w) {
    const hl = w.high != null ? ` <span class="hi">${fmt(w.high)}°</span>/<span class="lo">${fmt(w.low)}°</span>` : "";
    const now = s.outdoor?.temperature != null ? ` ${fmt(s.outdoor.temperature)}℃` : "";
    $("wx").innerHTML = `<span class="wx-i">${esc(w.icon || "")}</span><span class="wx-l">${esc(w.label || "")}${now}${hl}</span>`;
    $("wx").title = w.note || "";
  }

  const h = st.hitokoto;
  $("status").textContent = h?.status || "おへやでのんびり中";
  $("activity").textContent = h?.activity || "";
  typeCaption(h?.text || "……");

  const ol = $("entries");
  ol.querySelectorAll("details[open]").forEach((d) => openIds.add(d.dataset.id));
  const list = st.diary || [];
  $("diaryCount").textContent = list.length ? `${list.length}件` : "";
  ol.innerHTML = list.length
    ? list.map((e, i) => `<li><details data-id="${e.id}" ${openIds.has(String(e.id)) || (i === 0 && firstRender) ? "open" : ""}>
        <summary><span class="d">${esc(e.date.replaceAll("-", "."))}</span><span class="t">${esc(e.title)}</span><span class="chev">›</span></summary>
        <div class="body">${esc(e.body)}</div></details></li>`).join("")
    : `<li class="empty">まだ日記はありません</li>`;
  firstRender = false;
  ol.querySelectorAll("details").forEach((d) => d.addEventListener("toggle", () => {
    if (d.open) openIds.add(d.dataset.id); else openIds.delete(d.dataset.id);
  }));
}

// Diary open/close taps. A quick burst (10 toggles, within 5 s, no gap over
// 1.2 s) asks the server whether it leads anywhere; the answer, if any, is a
// relative path. Counted from clicks/taps on a <summary> (mouse, touch,
// keyboard), not from <details> "toggle" events, because re-rendering the list
// can fire "toggle" by itself.
let taps = [], knockPending = false;
const TAP_N = 10, TAP_WINDOW = 5000, TAP_GAP = 1200;
$("entries").addEventListener("click", (e) => {
  const sum = e.target.closest && e.target.closest("summary");
  if (!sum || !$("entries").contains(sum)) return;
  const now = performance.now();
  if (taps.length && now - taps[taps.length - 1] > TAP_GAP) taps = [];
  taps.push(now);
  if (taps.length > TAP_N) taps.shift();
  if (taps.length === TAP_N && now - taps[0] <= TAP_WINDOW && !knockPending) {
    const rel = taps.map((t) => Math.round(t - taps[0]));
    taps = [];
    knock(rel);
  }
});

async function knock(rel) {
  knockPending = true;
  try {
    const r = await fetch("api/knock", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taps: rel }), cache: "no-store", referrerPolicy: "no-referrer",
    });
    if (!r.ok) return;
    const j = await r.json();
    if (typeof j.next === "string" && /^[A-Za-z0-9_-]{32,128}\/$/.test(j.next)) {
      location.assign(new URL(j.next, new URL("./", location.href)).href);
    }
  } catch (e) { /* ignore */ } finally { knockPending = false; }
}

async function refresh() {
  try {
    const r = await fetch("api/state", { cache: "no-store" });
    if (r.ok) render(await r.json());
  } catch (e) { console.warn(e); }
}
refresh();
setInterval(refresh, 60_000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
