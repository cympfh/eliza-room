"""Eliza's room: tiny state store + static page.

Reads are public. Every write needs `Authorization: Bearer $ELIZA_ROOM_TOKEN`.
"""
import hmac
import json
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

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


def diary_rows(con, limit=50):
    rows = con.execute("SELECT * FROM diary ORDER BY date DESC, id DESC LIMIT ?", (limit,)).fetchall()
    return [dict(r) for r in rows]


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


@app.get("/api/state")
def state():
    with db() as con:
        return {
            "now": now_iso(),
            "sensors": kv_get(con, "sensors"),
            "hitokoto": kv_get(con, "hitokoto"),
            "diary": diary_rows(con),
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


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})


app.mount("/", StaticFiles(directory=STATIC), name="static")
