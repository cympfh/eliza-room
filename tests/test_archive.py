"""Paged diary / notebook archive APIs. Temporary DB, dummy text, dummy hidden path."""
import os
import tempfile
from datetime import date, timedelta

os.environ["ELIZA_ROOM_DATA_DIR"] = tempfile.mkdtemp(prefix="eliza-archive-test-")
os.environ["ELIZA_ROOM_TOKEN"] = "test-token"

import pytest
from fastapi.testclient import TestClient

from app import main

DUMMY_SLUG = "dummy" + "y" * 30
AUTH = {"Authorization": "Bearer test-token"}
N = 43


def seed():
    with main.db() as con:
        con.execute("DELETE FROM diary")
        con.execute("DELETE FROM hidden_entries")
        con.execute("DELETE FROM hidden_key")
    c = TestClient(main.app)
    c.post("/api/admin/hidden-path", json={"slug": DUMMY_SLUG}, headers=AUTH)
    d0 = date(2026, 12, 10)
    for i in range(N):  # one every 3 days, newest first by insertion
        dd = str(d0 - timedelta(days=3 * i))
        c.post("/api/diary", json={"date": dd, "title": f"dummy {i}", "body": f"dummy body {i}"}, headers=AUTH)
        c.post(f"/{DUMMY_SLUG}/api/entries",
               json={"date": dd, "time": f"2{i % 4}:15", "body": f"dummy hidden {i}"}, headers=AUTH)
    # two extra on the same day as entry 1 of the public diary
    c.post("/api/diary", json={"date": "2026-12-10", "title": "dummy same day", "body": "x"}, headers=AUTH)
    return c


@pytest.fixture()
def client():
    return seed()


def test_public_pages_newest_first(client):
    r = client.get("/api/diary?limit=10").json()
    assert r["total"] == N + 1 and r["pages"] == 5 and r["offset"] == 0 and r["page"] == 1
    dates = [(e["date"], e["id"]) for e in r["entries"]]
    assert dates == sorted(dates, reverse=True)
    assert r["entries"][0]["title"] == "dummy same day"  # same date, higher id first
    assert r["has_more"] and r["next_before"] == r["entries"][-1]["id"]
    last = client.get("/api/diary?limit=10&offset=40").json()
    assert len(last["entries"]) == 4 and last["page"] == 5 and not last["has_more"] and last["next_before"] is None


def test_public_before_cursor(client):
    p1 = client.get("/api/diary?limit=10").json()
    p2 = client.get(f"/api/diary?limit=10&before={p1['next_before']}").json()
    assert p2["offset"] == 10
    assert [e["id"] for e in p2["entries"]] == [e["id"] for e in client.get("/api/diary?limit=10&offset=10").json()["entries"]]


def test_public_month_filter_and_index(client):
    months = client.get("/api/diary/months").json()["months"]
    assert months == sorted(months, key=lambda m: m["month"], reverse=True)
    assert sum(m["count"] for m in months) == N + 1
    nov = next(m for m in months if m["month"] == "2026-11")
    r = client.get("/api/diary?month=2026-11&limit=50").json()
    assert r["total"] == nov["count"] and all(e["date"].startswith("2026-11") for e in r["entries"])
    assert r["grand_total"] == N + 1
    assert client.get("/api/diary?month=2026-13").status_code == 422
    assert client.get("/api/diary?limit=0").status_code == 422
    assert client.get("/api/diary?limit=999").status_code == 422


def test_public_jump_to_entry_and_date(client):
    all_ids = [e["id"] for e in client.get("/api/diary?limit=50").json()["entries"]]
    target = all_ids[25]  # rank 25 -> page 3
    r = client.get(f"/api/diary?limit=10&id={target}").json()
    assert r["page"] == 3 and r["target"] == {"id": target, "rank": 25, "in_page": True}
    assert target in [e["id"] for e in r["entries"]]
    day = client.get("/api/diary?limit=50").json()["entries"][30]["date"]
    r = client.get(f"/api/diary?date={day}").json()
    assert r["target"]["in_page"] and r["target"]["rank"] <= 30
    r = client.get("/api/diary?id=99999").json()
    assert r["target"] == {"id": None, "rank": None, "in_page": False} and r["offset"] == 0


def test_state_diary_is_capped(client):
    s = client.get("/api/state").json()
    assert len(s["diary"]) == 10 and s["diary_total"] == N + 1


def test_hidden_unpaged_is_unchanged(client):
    r = client.get(f"/{DUMMY_SLUG}/api/entries")
    assert r.status_code == 200
    assert list(r.json().keys()) == ["entries"] and len(r.json()["entries"]) == N


def test_hidden_paged(client):
    base = f"/{DUMMY_SLUG}/api/entries"
    r = client.get(f"{base}?limit=10")
    assert "noindex" in r.headers.get("x-robots-tag", "")
    j = r.json()
    keys = [(e["date"], e["time"], e["id"]) for e in j["entries"]]
    assert keys == sorted(keys, reverse=True) and j["total"] == N and j["pages"] == 5
    p2 = client.get(f"{base}?limit=10&before={j['next_before']}").json()
    assert p2["offset"] == 10
    months = client.get(f"{base}/months").json()["months"]
    assert sum(m["count"] for m in months) == N
    m = months[-1]["month"]
    jm = client.get(f"{base}?month={m}&limit=50").json()
    assert jm["total"] == next(x["count"] for x in months if x["month"] == m)
    target = client.get(f"{base}?limit=50").json()["entries"][33]["id"]
    jt = client.get(f"{base}?limit=10&id={target}").json()
    assert jt["page"] == 4 and jt["target"]["id"] == target


def test_hidden_routes_need_slug(client):
    for p in ["/wrong/api/entries?limit=10", "/wrong/api/entries/months", "/api/entries/months"]:
        assert client.get(p).status_code == 404


def test_hidden_page_noindex_and_public_pages_have_no_slug(client):
    r = client.get(f"/{DUMMY_SLUG}/")
    assert r.status_code == 200 and "noindex" in r.headers.get("x-robots-tag", "")
    for p in ["/", "/app.js", "/style.css", "/api/state", "/api/diary", "/api/diary/months"]:
        assert DUMMY_SLUG not in client.get(p).text
