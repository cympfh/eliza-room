"""Eliza's room: tiny state store + static page.

Reads are public. Every write needs `Authorization: Bearer $ELIZA_ROOM_TOKEN`.
"""
import hmac
import re
import secrets
import json
import time
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError

JST = timezone(timedelta(hours=9))
DATA_DIR = Path(os.environ.get("ELIZA_ROOM_DATA_DIR", "/data"))
DB_PATH = DATA_DIR / "eliza-room.sqlite3"
TOKEN = os.environ.get("ELIZA_ROOM_TOKEN", "")
STATIC = Path(__file__).parent / "static"

app = FastAPI(title="Eliza's room", docs_url=None, redoc_url=None, openapi_url=None)


def now_iso() -> str:
    return datetime.now(JST).isoformat(timespec="seconds")


@contextmanager
def db():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB_PATH)
    con.row_factory = sqlite3.Row
    try:
        yield con
        con.commit()
    finally:
        con.close()


with db() as con:
    con.executescript(
        """
        CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS diary (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          date TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS hidden_key (id INTEGER PRIMARY KEY CHECK (id = 1), slug TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS hidden_entries (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          date TEXT NOT NULL, time TEXT NOT NULL, body TEXT NOT NULL,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS readings (
          at TEXT NOT NULL, room_t REAL, room_h REAL, out_t REAL, out_h REAL);
        CREATE INDEX IF NOT EXISTS readings_at ON readings(at);
        """
    )


def kv_get(con, k):
    r = con.execute("SELECT v FROM kv WHERE k=?", (k,)).fetchone()
    return json.loads(r["v"]) if r else None


def kv_set(con, k, v):
    con.execute("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (k, json.dumps(v, ensure_ascii=False)))


def require_token(authorization: Optional[str] = Header(default=None)):
    if not TOKEN:
        raise HTTPException(503, "writes disabled (no token configured)")
    given = (authorization or "").removeprefix("Bearer ").strip()
    if not given or not hmac.compare_digest(given.encode(), TOKEN.encode()):
        raise HTTPException(401, "unauthorized")


class Reading(BaseModel):
    temperature: Optional[float] = None
    humidity: Optional[float] = None


class Weather(BaseModel):
    icon: Optional[str] = Field(default=None, max_length=16)
    note: Optional[str] = Field(default=None, max_length=200)
    raining: Optional[bool] = None
    label: Optional[str] = Field(default=None, max_length=40)
    high: Optional[float] = None
    low: Optional[float] = None
    place: Optional[str] = Field(default=None, max_length=60)


class Sensors(BaseModel):
    room: Optional[Reading] = None
    outdoor: Optional[Reading] = None
    weather: Optional[Weather] = None


class Hitokoto(BaseModel):
    text: str = Field(min_length=1, max_length=280)
    status: Optional[str] = Field(default=None, max_length=40)
    activity: Optional[str] = Field(default=None, max_length=80)


class DiaryIn(BaseModel):
    date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    title: str = Field(min_length=1, max_length=100)
    body: str = Field(min_length=1, max_length=10000)


class DiaryPatch(BaseModel):
    date: Optional[str] = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")
    title: Optional[str] = Field(default=None, min_length=1, max_length=100)
    body: Optional[str] = Field(default=None, min_length=1, max_length=10000)


def diary_rows(con, limit=10):
    rows = con.execute("SELECT * FROM diary ORDER BY date DESC, id DESC LIMIT ?", (limit,)).fetchall()
    return [dict(r) for r in rows]


# ---------------------------------------------------------------------------
# Paged diary / notebook archive (newest first).
# Ordering key ("rank"): newest = 0. Both tables are ordered by date DESC,
# then (hidden only) time DESC, then id DESC.
# ---------------------------------------------------------------------------
PAGE_SIZE = 10
MAX_PAGE_SIZE = 50
_DATE_RE = r"^\d{4}-\d{2}-\d{2}$"
_MONTH_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")


class Archive:
    def __init__(self, table: str, cols: str, timed: bool):
        self.table = table
        self.cols = cols
        self.order = "date DESC, time DESC, id DESC" if timed else "date DESC, id DESC"
        # rows strictly newer than a row with key (d, t, i)
        if timed:
            self.newer = ("(date > :d OR (date = :d AND time > :t) OR "
                          "(date = :d AND time = :t AND id > :i))")
        else:
            self.newer = "(date > :d OR (date = :d AND id > :i))"


PUBLIC_ARCHIVE = Archive("diary", "id, date, title, body, created_at, updated_at", timed=False)
HIDDEN_ARCHIVE = Archive("hidden_entries", "id, date, time, body, created_at, updated_at", timed=True)


def _key(row) -> dict:
    k = {"d": row["date"], "i": row["id"]}
    if "time" in row.keys():
        k["t"] = row["time"]
    return k


def _rank(con, a: Archive, row) -> int:
    return con.execute(f"SELECT COUNT(*) FROM {a.table} WHERE {a.newer}", _key(row)).fetchone()[0]


def archive_page(con, a: Archive, limit: int, offset: int, before: Optional[int], month: Optional[str],
                 target_id: Optional[int] = None, target_date: Optional[str] = None) -> dict:
    where, args = "", []
    if month:
        where = " WHERE substr(date, 1, 7) = ?"
        args = [month]
    total = con.execute(f"SELECT COUNT(*) FROM {a.table}{where}", args).fetchone()[0]
    grand_total = con.execute(f"SELECT COUNT(*) FROM {a.table}").fetchone()[0]

    target = None
    if before is not None:
        b = con.execute(f"SELECT * FROM {a.table} WHERE id=?", (before,)).fetchone()
        if b is not None:
            offset = _newer_in_month(con, a, b, month) if month else _rank(con, a, b) + 1
    t = None
    if target_id is not None:
        t = con.execute(f"SELECT * FROM {a.table} WHERE id=?", (target_id,)).fetchone()
    elif target_date is not None:  # newest entry on that day
        t = con.execute(f"SELECT * FROM {a.table} WHERE date=? ORDER BY {a.order} LIMIT 1", (target_date,)).fetchone()
    if t is not None:
        target = {"id": t["id"], "rank": _rank(con, a, t)}
        if not month or t["date"][:7] == month:
            pos = _newer_in_month(con, a, t, month) if month else target["rank"]
            offset = (pos // limit) * limit
            target["in_page"] = True
        else:
            target["in_page"] = False
    elif target_id is not None or target_date is not None:
        target = {"id": None, "rank": None, "in_page": False}
    offset = max(0, offset)
    rows = con.execute(
        f"SELECT {a.cols} FROM {a.table}{where} ORDER BY {a.order} LIMIT ? OFFSET ?",
        [*args, limit, offset],
    ).fetchall()
    entries = [dict(r) for r in rows]
    return {
        "entries": entries,
        "total": total,
        "grand_total": grand_total,
        "limit": limit,
        "offset": offset,
        "page": offset // limit + 1,
        "pages": max(1, -(-total // limit)),
        "has_more": offset + len(entries) < total,
        "next_before": entries[-1]["id"] if entries and offset + len(entries) < total else None,
        "month": month,
        "target": target,
    }


def _newer_in_month(con, a: Archive, row, month: str) -> int:
    return con.execute(
        f"SELECT COUNT(*) FROM {a.table} WHERE ({a.newer}) AND substr(date, 1, 7) = :m",
        {**_key(row), "m": month},
    ).fetchone()[0]


def archive_months(con, a: Archive) -> list[dict]:
    rows = con.execute(
        f"SELECT substr(date, 1, 7) AS month, COUNT(*) AS count FROM {a.table} GROUP BY month ORDER BY month DESC"
    ).fetchall()
    return [{"month": r["month"], "count": r["count"]} for r in rows]


def check_month(month: Optional[str]) -> Optional[str]:
    if month is not None and not _MONTH_RE.fullmatch(month):
        raise HTTPException(422, "invalid month (YYYY-MM)")
    return month


def history(con, hours=24):
    cutoff = (datetime.now(JST) - timedelta(hours=hours)).isoformat(timespec="seconds")
    rows = con.execute("SELECT * FROM readings WHERE at >= ? ORDER BY at", (cutoff,)).fetchall()
    # thin to ~every 15 min
    out, last = [], None
    for r in rows:
        t = datetime.fromisoformat(r["at"])
        if last is None or (t - last) >= timedelta(minutes=14):
            out.append(dict(r)); last = t
    return out


@app.middleware("http")
async def noindex_404(request, call_next):
    # /<slug> (no trailing slash) -> /<slug>/ so the page's relative API path resolves
    seg = request.url.path.strip("/")
    if request.method in ("GET", "HEAD") and seg and "/" not in seg and request.url.path == "/" + seg:
        with db() as con:
            known = current_slug(con)
        if known and hmac.compare_digest(seg.encode(), known.encode()):
            return Response(status_code=307, headers={**NOINDEX, "Location": seg + "/"})
    resp = await call_next(request)
    if resp.status_code == 404:
        resp.headers["X-Robots-Tag"] = "noindex, nofollow"
    return resp


@app.get("/api/state")
def state():
    with db() as con:
        return {
            "now": now_iso(),
            "sensors": kv_get(con, "sensors"),
            "hitokoto": kv_get(con, "hitokoto"),
            "diary": diary_rows(con),
            "diary_total": con.execute("SELECT COUNT(*) FROM diary").fetchone()[0],
            "history": history(con),
        }


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.post("/api/sensors", dependencies=[Depends(require_token)])
def post_sensors(s: Sensors):
    v = s.model_dump()
    v["at"] = now_iso()
    with db() as con:
        old = kv_get(con, "sensors") or {}
        if v.get("weather") is None and old.get("weather"):
            v["weather"] = old["weather"]
        kv_set(con, "sensors", v)
        r, o = v.get("room") or {}, v.get("outdoor") or {}
        con.execute(
            "INSERT INTO readings VALUES(?,?,?,?,?)",
            (v["at"], r.get("temperature"), r.get("humidity"), o.get("temperature"), o.get("humidity")),
        )
        cutoff = (datetime.now(JST) - timedelta(days=7)).isoformat(timespec="seconds")
        con.execute("DELETE FROM readings WHERE at < ?", (cutoff,))
    return v


@app.post("/api/hitokoto", dependencies=[Depends(require_token)])
def post_hitokoto(h: Hitokoto):
    v = h.model_dump()
    v["at"] = now_iso()
    with db() as con:
        kv_set(con, "hitokoto", v)
    return v


@app.post("/api/diary", dependencies=[Depends(require_token)])
def post_diary(d: DiaryIn):
    t = now_iso()
    with db() as con:
        cur = con.execute(
            "INSERT INTO diary(date,title,body,created_at,updated_at) VALUES(?,?,?,?,?)",
            (d.date, d.title, d.body, t, t),
        )
        return dict(con.execute("SELECT * FROM diary WHERE id=?", (cur.lastrowid,)).fetchone())


@app.put("/api/diary/{entry_id}", dependencies=[Depends(require_token)])
def put_diary(entry_id: int, d: DiaryPatch):
    with db() as con:
        r = con.execute("SELECT * FROM diary WHERE id=?", (entry_id,)).fetchone()
        if not r:
            raise HTTPException(404, "not found")
        cur = dict(r)
        cur.update({k: v for k, v in d.model_dump().items() if v is not None})
        cur["updated_at"] = now_iso()
        con.execute(
            "UPDATE diary SET date=?, title=?, body=?, updated_at=? WHERE id=?",
            (cur["date"], cur["title"], cur["body"], cur["updated_at"], entry_id),
        )
        return cur


@app.delete("/api/diary/{entry_id}", dependencies=[Depends(require_token)])
def delete_diary(entry_id: int):
    with db() as con:
        n = con.execute("DELETE FROM diary WHERE id=?", (entry_id,)).rowcount
    if not n:
        raise HTTPException(404, "not found")
    return {"deleted": entry_id}


@app.get("/api/diary")
def list_diary(
    limit: int = Query(default=PAGE_SIZE, ge=1, le=MAX_PAGE_SIZE),
    offset: int = Query(default=0, ge=0),
    before: Optional[int] = Query(default=None, ge=1),
    month: Optional[str] = None,
    id: Optional[int] = Query(default=None, ge=1),
    date: Optional[str] = Query(default=None, pattern=_DATE_RE),
):
    """One page of the public diary, newest first. `id` / `date` jump to the page
    holding that entry (newest entry of that day for `date`)."""
    check_month(month)
    with db() as con:
        return archive_page(con, PUBLIC_ARCHIVE, limit, offset, before, month, id, date)


@app.get("/api/diary/months")
def diary_months():
    with db() as con:
        return {"months": archive_months(con, PUBLIC_ARCHIVE)}


# ---------------------------------------------------------------------------
# Hidden notebook. The path segment is random, generated here on request and
# kept in the DB (data volume). It is never written into the repo.
# A wrong path segment gets the same 404 as anything else.
# ---------------------------------------------------------------------------
URA = Path(__file__).parent / "ura"
NOINDEX = {"X-Robots-Tag": "noindex, nofollow", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
_SLUG_RE = re.compile(r"^[A-Za-z0-9_-]{32,128}$")
_TIME_RE = r"^([01]\d|2[0-3]):[0-5]\d$"


def current_slug(con):
    r = con.execute("SELECT slug FROM hidden_key WHERE id = 1").fetchone()
    return r["slug"] if r else None


def check_slug(slug: str):
    with db() as con:
        known = current_slug(con)
    if not known or not hmac.compare_digest(slug.encode(), known.encode()):
        raise HTTPException(404, "Not Found")


class SlugIn(BaseModel):
    slug: Optional[str] = Field(default=None, min_length=32, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")


class HiddenIn(BaseModel):
    body: str = Field(min_length=1, max_length=20000)
    date: Optional[str] = None
    time: Optional[str] = None

    def validated(self):
        for v, pat in ((self.date, _DATE_RE), (self.time, _TIME_RE)):
            if v is not None and not re.fullmatch(pat, v):
                raise HTTPException(422, "invalid date or time")
        return self


class HiddenPatch(BaseModel):
    body: Optional[str] = Field(default=None, min_length=1, max_length=20000)
    date: Optional[str] = None
    time: Optional[str] = None

    def validated(self):
        for v, pat in ((self.date, _DATE_RE), (self.time, _TIME_RE)):
            if v is not None and not re.fullmatch(pat, v):
                raise HTTPException(422, "invalid date or time")
        return self


@app.get("/api/admin/hidden-path", dependencies=[Depends(require_token)])
def admin_get_hidden_path():
    with db() as con:
        return JSONResponse({"slug": current_slug(con)}, headers=NOINDEX)


@app.post("/api/admin/hidden-path", dependencies=[Depends(require_token)])
def admin_set_hidden_path(s: SlugIn = SlugIn()):
    """Set the hidden path segment to the given one, or generate a new random one
    (also what happens on rotation). Returns it; nothing else reveals it."""
    slug = s.slug or secrets.token_urlsafe(32)
    with db() as con:
        con.execute(
            "INSERT INTO hidden_key(id, slug, created_at) VALUES(1, ?, ?) "
            "ON CONFLICT(id) DO UPDATE SET slug = excluded.slug, created_at = excluded.created_at",
            (slug, now_iso()),
        )
    return JSONResponse({"slug": slug}, headers=NOINDEX)


def parse_body(raw: bytes, model):
    try:
        return model.model_validate_json(raw or b"{}")
    except ValidationError:
        raise HTTPException(422, "invalid body")


def hidden_rows(con):
    rows = con.execute(
        "SELECT id, date, time, body, created_at, updated_at FROM hidden_entries ORDER BY date DESC, time DESC, id DESC"
    ).fetchall()
    return [dict(r) for r in rows]


@app.get("/{slug}/", include_in_schema=False)
def hidden_page(slug: str):
    check_slug(slug)
    return HTMLResponse((URA / "index.html").read_text(encoding="utf-8"), headers=NOINDEX)


@app.get("/{slug}/api/entries/months", include_in_schema=False)
def hidden_months(slug: str):
    check_slug(slug)
    with db() as con:
        return JSONResponse({"months": archive_months(con, HIDDEN_ARCHIVE)}, headers=NOINDEX)


@app.get("/{slug}/api/entries", include_in_schema=False)
def hidden_list(
    slug: str,
    limit: Optional[int] = Query(default=None, ge=1, le=MAX_PAGE_SIZE),
    offset: int = Query(default=0, ge=0),
    before: Optional[int] = Query(default=None, ge=1),
    month: Optional[str] = None,
    id: Optional[int] = Query(default=None, ge=1),
    date: Optional[str] = Query(default=None, pattern=_DATE_RE),
):
    """Without any paging parameter the whole notebook is returned, as before.
    With limit/offset/before/month/id/date it returns one page (default 10)."""
    check_slug(slug)
    check_month(month)
    paged = any(v is not None for v in (limit, before, month, id, date)) or offset
    with db() as con:
        if not paged:
            return JSONResponse({"entries": hidden_rows(con)}, headers=NOINDEX)
        return JSONResponse(
            archive_page(con, HIDDEN_ARCHIVE, limit or PAGE_SIZE, offset, before, month, id, date), headers=NOINDEX
        )


@app.post("/{slug}/api/entries", include_in_schema=False)
async def hidden_create(slug: str, request: Request, authorization: Optional[str] = Header(default=None)):
    check_slug(slug)
    require_token(authorization)
    e = parse_body(await request.body(), HiddenIn).validated()
    n = datetime.now(JST)
    t = now_iso()
    with db() as con:
        cur = con.execute(
            "INSERT INTO hidden_entries(date, time, body, created_at, updated_at) VALUES(?,?,?,?,?)",
            (e.date or n.strftime("%Y-%m-%d"), e.time or n.strftime("%H:%M"), e.body, t, t),
        )
        r = con.execute("SELECT * FROM hidden_entries WHERE id=?", (cur.lastrowid,)).fetchone()
    return JSONResponse(dict(r), headers=NOINDEX)


@app.put("/{slug}/api/entries/{entry_id}", include_in_schema=False)
async def hidden_update(slug: str, entry_id: int, request: Request, authorization: Optional[str] = Header(default=None)):
    check_slug(slug)
    require_token(authorization)
    e = parse_body(await request.body(), HiddenPatch).validated()
    with db() as con:
        r = con.execute("SELECT * FROM hidden_entries WHERE id=?", (entry_id,)).fetchone()
        if not r:
            raise HTTPException(404, "Not Found")
        cur = dict(r)
        cur.update({k: v for k, v in e.model_dump().items() if v is not None})
        cur["updated_at"] = now_iso()
        con.execute(
            "UPDATE hidden_entries SET date=?, time=?, body=?, updated_at=? WHERE id=?",
            (cur["date"], cur["time"], cur["body"], cur["updated_at"], entry_id),
        )
    return JSONResponse(cur, headers=NOINDEX)


@app.delete("/{slug}/api/entries/{entry_id}", include_in_schema=False)
def hidden_delete(slug: str, entry_id: int, authorization: Optional[str] = Header(default=None)):
    check_slug(slug)
    require_token(authorization)
    with db() as con:
        n = con.execute("DELETE FROM hidden_entries WHERE id=?", (entry_id,)).rowcount
    if not n:
        raise HTTPException(404, "Not Found")
    return JSONResponse({"deleted": entry_id}, headers=NOINDEX)


# ---------------------------------------------------------------------------
# Knock: a bland public endpoint used by a hidden gesture on the diary list.
# The client reports the timing of recent open/close toggles; if the pattern is
# a quick burst (>= KNOCK_TAPS toggles, total span <= KNOCK_WINDOW_MS, no gap
# between consecutive toggles > KNOCK_MAX_GAP_MS) and a hidden path is
# configured, the relative path to it is returned. Otherwise a plain 404, the
# same as any unknown URL. The hidden path itself is only in the DB.
# ---------------------------------------------------------------------------
KNOCK_TAPS = 10
KNOCK_WINDOW_MS = 5000
KNOCK_MAX_GAP_MS = 1200
KNOCK_RATE_LIMIT = 30          # requests
KNOCK_RATE_PERIOD = 60.0       # seconds, per client IP
_knock_hits: dict[str, list[float]] = {}


class KnockIn(BaseModel):
    taps: list[float] = Field(default_factory=list, max_length=64)


def knock_pattern_ok(taps: list[float]) -> bool:
    if len(taps) < KNOCK_TAPS:
        return False
    recent = taps[-KNOCK_TAPS:]
    for t in recent:
        if not (0 <= t <= 3_600_000) or t != t:  # sane, finite, non-negative
            return False
    for a, b in zip(recent, recent[1:]):
        if b < a or b - a > KNOCK_MAX_GAP_MS:
            return False
    return recent[-1] - recent[0] <= KNOCK_WINDOW_MS


def knock_rate_ok(ip: str) -> bool:
    now = time.monotonic()
    hits = [t for t in _knock_hits.get(ip, []) if now - t < KNOCK_RATE_PERIOD]
    if len(hits) >= KNOCK_RATE_LIMIT:
        return False
    hits.append(now)
    _knock_hits[ip] = hits
    if len(_knock_hits) > 10000:  # bound memory: drop clients with no recent hits
        for k in [k for k, v in _knock_hits.items() if not v or now - v[-1] >= KNOCK_RATE_PERIOD]:
            del _knock_hits[k]
    return True


def client_ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for", "")
    if fwd:
        return fwd.split(",")[0].strip()
    return request.client.host if request.client else "?"


@app.post("/api/knock", include_in_schema=False)
async def knock(request: Request):
    not_found = JSONResponse({"detail": "Not Found"}, status_code=404, headers=NOINDEX)
    if not knock_rate_ok(client_ip(request)):
        return not_found
    try:
        k = KnockIn.model_validate_json(await request.body() or b"{}")
    except ValidationError:
        return not_found
    if not knock_pattern_ok(k.taps):
        return not_found
    with db() as con:
        slug = current_slug(con)
    if not slug or not _SLUG_RE.fullmatch(slug):
        return not_found
    # relative to the page directory (the public page is always served with a trailing slash)
    return JSONResponse({"next": f"{slug}/"}, headers=NOINDEX)


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})


app.mount("/", StaticFiles(directory=STATIC), name="static")
