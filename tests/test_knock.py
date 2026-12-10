"""Tests for POST /api/knock. Uses a temporary DB and a dummy hidden path."""
import os
import tempfile

os.environ["ELIZA_ROOM_DATA_DIR"] = tempfile.mkdtemp(prefix="eliza-knock-test-")
os.environ["ELIZA_ROOM_TOKEN"] = "test-token"

import pytest
from fastapi.testclient import TestClient

from app import main

DUMMY = "dummy" + "x" * 28 + "_-09"  # 36 chars, matches the slug format
AUTH = {"Authorization": "Bearer test-token"}
FAST = [i * 300 for i in range(10)]  # 10 taps, 2.7 s total


@pytest.fixture()
def client():
    main._knock_hits.clear()
    with main.db() as con:
        con.execute("DELETE FROM hidden_key")
    return TestClient(main.app)


def set_slug(c):
    r = c.post("/api/admin/hidden-path", json={"slug": DUMMY}, headers=AUTH)
    assert r.status_code == 200


def test_valid_knock_returns_relative_path(client):
    set_slug(client)
    r = client.post("/api/knock", json={"taps": FAST})
    assert r.status_code == 200
    assert r.json() == {"next": DUMMY + "/"}
    assert "no-store" in r.headers.get("cache-control", "")


def test_android_like_pace_ok(client):
    set_slug(client)
    # 10 taps spread over just under 5 s, gaps under 1.2 s
    taps = [0, 500, 1000, 1500, 2100, 2600, 3200, 3800, 4400, 4900]
    assert client.post("/api/knock", json={"taps": taps}).status_code == 200


def test_too_few_taps_404(client):
    set_slug(client)
    assert client.post("/api/knock", json={"taps": FAST[:9]}).status_code == 404


def test_too_slow_total_404(client):
    set_slug(client)
    taps = [i * 600 for i in range(10)]  # gaps ok (0.6 s) but 5.4 s total
    assert client.post("/api/knock", json={"taps": taps}).status_code == 404


def test_gap_too_long_404(client):
    set_slug(client)
    taps = [0, 200, 400, 600, 800, 2500, 2700, 2900, 3100, 3300]  # 1.7 s pause
    assert client.post("/api/knock", json={"taps": taps}).status_code == 404


@pytest.mark.parametrize("body", [
    {}, {"taps": []}, {"taps": "xxxxxxxxxx"}, {"taps": [None] * 10},
    {"taps": [0, 1, 2, 3, 4, 5, 6, 7, 8, -1]},
    {"taps": list(range(9, -1, -1))},  # decreasing
    {"taps": [0] * 100},  # too long
])
def test_bad_bodies_404(client, body):
    set_slug(client)
    assert client.post("/api/knock", json=body).status_code == 404
    assert client.post("/api/knock", content=b"not json").status_code == 404


def test_no_slug_configured_404(client):
    r = client.post("/api/knock", json={"taps": FAST})
    assert r.status_code == 404
    assert DUMMY not in r.text


def test_rate_limit_404(client):
    set_slug(client)
    codes = [client.post("/api/knock", json={"taps": FAST}).status_code for _ in range(main.KNOCK_RATE_LIMIT + 1)]
    assert codes[: main.KNOCK_RATE_LIMIT] == [200] * main.KNOCK_RATE_LIMIT
    assert codes[-1] == 404


def test_state_and_static_do_not_leak_slug(client):
    set_slug(client)
    assert DUMMY not in client.get("/api/state").text
    assert DUMMY not in client.get("/").text
    assert DUMMY not in client.get("/app.js").text
