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
  if (!chars.length) { avatar.setTalking(false); return; }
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

  // the diary list is loaded separately from the paged archive API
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
  if (e.target.closest("a.link")) return;  // the permalink icon is not an open/close tap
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

// ---------------------------------------------------------------------------
// Diary archive: newest first, 10 per page, month jump, permalinks.
//   ?id=<n>          opens that entry (on its page)
//   #<YYYY-MM-DD>    opens the newest entry of that day
//   ?page=<n>&month=<YYYY-MM>
// Every entry is still a <details><summary> row, so taps on the summary keep
// working as the open/close toggle.
// ---------------------------------------------------------------------------
const PAGE = 10;
const ol = $("entries");
const diary = { page: 1, month: "", targetId: null, scroll: false, months: null, seq: 0 };
const openIds = new Set(), userSet = new Set();

function readLocation() {
  const q = new URLSearchParams(location.search);
  const h = decodeURIComponent(location.hash.replace(/^#/, ""));
  let targetId = null, targetDate = null;
  if (/^\d+$/.test(q.get("id") || "")) targetId = Number(q.get("id"));
  let m = h.match(/^(?:id=|e-?)(\d+)$/);
  if (m) targetId = Number(m[1]);
  m = h.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (m) targetDate = m[1];
  diary.month = /^\d{4}-(0[1-9]|1[0-2])$/.test(q.get("month") || "") ? q.get("month") : "";
  diary.page = Math.max(1, parseInt(q.get("page") || "1", 10) || 1);
  return { targetId, targetDate, jump: targetId != null || targetDate != null };
}

function clearEntryLink() {
  const q = new URLSearchParams(location.search);
  q.delete("id");
  const qs = q.toString();
  history.replaceState(null, "", location.pathname + (qs ? `?${qs}` : ""));
}
function clearHash() {
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
}

function writeLocation() {
  const q = new URLSearchParams(location.search);
  q.delete("page"); q.delete("month");
  if (diary.month) q.set("month", diary.month);
  if (diary.page > 1) q.set("page", String(diary.page));
  const qs = q.toString();
  history.replaceState(null, "", location.pathname + (qs ? `?${qs}` : "") + location.hash);
}

function permalink(e) {
  const u = new URL(location.href);
  u.search = ""; u.hash = "";
  u.searchParams.set("id", String(e.id));
  return u.pathname + u.search;
}

function pagerHTML(page, pages) {
  if (pages <= 1) return "";
  const nums = new Set([1, pages, page - 1, page, page + 1]);
  const list = [...nums].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
  let out = `<button type="button" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""} aria-label="新しいページ">‹ 新しい</button>`;
  let prev = 0;
  for (const n of list) {
    if (n - prev > 1) out += `<span class="gap">…</span>`;
    out += `<button type="button" data-page="${n}" class="${n === page ? "cur" : ""}" ${n === page ? 'aria-current="page"' : ""}>${n}</button>`;
    prev = n;
  }
  out += `<button type="button" data-page="${page + 1}" ${page >= pages ? "disabled" : ""} aria-label="古いページ">古い ›</button>`;
  return out;
}

function renderMonths(months) {
  const sel = $("diaryMonth");
  const cur = diary.month;
  sel.innerHTML = `<option value="">すべて</option>` + months.map((m) => {
    const [y, mo] = m.month.split("-");
    return `<option value="${esc(m.month)}">${y}年${Number(mo)}月（${m.count}）</option>`;
  }).join("");
  sel.value = cur;
  $("diaryTools").hidden = months.length === 0;
}

async function loadMonths() {
  try {
    const r = await fetch("api/diary/months", { cache: "no-store" });
    if (r.ok) { diary.months = (await r.json()).months || []; renderMonths(diary.months); }
  } catch (e) { /* ignore */ }
}

async function loadDiary(jump) {
  const seq = ++diary.seq;
  const q = new URLSearchParams({ limit: String(PAGE) });
  if (diary.month) q.set("month", diary.month);
  if (jump && jump.targetId != null) q.set("id", String(jump.targetId));
  else if (jump && jump.targetDate) q.set("date", jump.targetDate);
  else q.set("offset", String((diary.page - 1) * PAGE));
  let data;
  try {
    const r = await fetch(`api/diary?${q}`, { cache: "no-store" });
    if (!r.ok) return;
    data = await r.json();
  } catch (e) { console.warn(e); return; }
  if (seq !== diary.seq) return;
  diary.page = data.page || 1;
  if (jump && jump.jump) {
    diary.targetId = data.target && data.target.in_page ? data.target.id : null;
    diary.scroll = diary.targetId != null;
  }
  renderDiary(data);
  writeLocation();
}

function renderDiary(data) {
  const list = data.entries || [];
  const grand = data.grand_total ?? data.total ?? list.length;
  $("diaryCount").textContent = grand
    ? (diary.month ? `${data.total}件 / 全${grand}件` : `${grand}件`)
    : "";
  ol.innerHTML = list.length
    ? list.map((e, i) => {
        const id = String(e.id);
        const newest = data.offset === 0 && i === 0;
        let open;
        if (userSet.has(id)) open = openIds.has(id);
        else if (diary.targetId != null) open = e.id === diary.targetId;
        else open = newest;
        const hl = diary.targetId != null && e.id === diary.targetId;
        return `<li class="${hl ? "hl" : ""}" id="e-${e.id}"><details data-id="${e.id}" ${open ? "open" : ""}>
        <summary><span class="d">${esc(e.date.replaceAll("-", "."))}</span><span class="t">${esc(e.title)}</span><a class="link" href="${esc(permalink(e))}" title="この日記へのリンク" aria-label="この日記へのリンク">🔗</a><span class="chev">›</span></summary>
        <div class="body">${esc(e.body)}</div></details></li>`;
      }).join("")
    : `<li class="empty">まだ日記はありません</li>`;
  ol.querySelectorAll("details").forEach((d) => d.addEventListener("toggle", (ev) => {
    if (!ev.isTrusted) return;  // ignore toggles caused by re-rendering the list
    const id = d.dataset.id;
    userSet.add(id);
    if (d.open) openIds.add(id); else openIds.delete(id);
  }));
  const pg = $("diaryPager");
  pg.innerHTML = pagerHTML(diary.page, data.pages || 1);
  pg.hidden = !pg.innerHTML;
  if (diary.scroll && diary.targetId != null) {
    diary.scroll = false;
    const el = document.getElementById(`e-${diary.targetId}`);
    if (el) requestAnimationFrame(() => el.scrollIntoView({ block: "start", behavior: "smooth" }));
  }
}

$("diaryPager").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-page]");
  if (!b || b.disabled) return;
  diary.page = Number(b.dataset.page);
  diary.targetId = null;
  clearEntryLink(); clearHash();
  loadDiary(null).then(() => $("entries").scrollIntoView({ block: "start", behavior: "smooth" }));
});
$("diaryMonth").addEventListener("change", (e) => {
  diary.month = e.target.value;
  diary.page = 1;
  diary.targetId = null;
  clearEntryLink(); clearHash();
  loadDiary(null);
});
// permalink clicks inside the list: open in place instead of reloading
ol.addEventListener("click", (e) => {
  const a = e.target.closest && e.target.closest("a.link");
  if (!a) return;
  e.preventDefault();
  e.stopPropagation();
  const id = Number(new URL(a.href).searchParams.get("id"));
  history.replaceState(null, "", a.getAttribute("href"));
  diary.targetId = id;
  const d = ol.querySelector(`details[data-id="${id}"]`);
  if (d) { d.open = true; userSet.delete(String(id)); ol.querySelectorAll("li").forEach((li) => li.classList.toggle("hl", li.id === `e-${id}`)); }
});
window.addEventListener("hashchange", () => { const j = readLocation(); if (j.jump) loadDiary(j); });

async function refresh() {
  try {
    const r = await fetch("api/state", { cache: "no-store" });
    if (r.ok) render(await r.json());
  } catch (e) { console.warn(e); }
}
refresh();
loadMonths();
loadDiary(readLocation());
setInterval(refresh, 60_000);
setInterval(loadDiary.bind(null, null), 60_000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
