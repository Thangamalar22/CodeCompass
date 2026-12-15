import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

import ratelimit


@pytest.fixture(autouse=True)
def clean():
    ratelimit.reset()
    yield
    ratelimit.reset()


def make_app():
    app = FastAPI()

    @app.post("/ask", dependencies=[Depends(ratelimit.limiter("ask"))])
    def ask():
        return {"ok": True}

    @app.post("/index", dependencies=[Depends(ratelimit.limiter("index"))])
    def index():
        return {"ok": True}
    return TestClient(app)


def test_blocks_after_limit_and_sends_retry_after():
    c = make_app()
    limit = ratelimit.LIMITS["ask"][0]
    for _ in range(limit):
        assert c.post("/ask").status_code == 200
    r = c.post("/ask")
    assert r.status_code == 429
    assert int(r.headers["Retry-After"]) >= 1
    assert "too fast" in r.json()["detail"]


def test_kinds_are_counted_separately():
    c = make_app()
    for _ in range(ratelimit.LIMITS["ask"][0]):
        c.post("/ask")
    assert c.post("/index").status_code == 200


def test_visitors_are_counted_separately():
    c = make_app()
    c.cookies.set("cc_session", "a" * 20)
    for _ in range(ratelimit.LIMITS["ask"][0]):
        c.post("/ask")
    c.cookies.set("cc_session", "b" * 20)
    assert c.post("/ask").status_code == 200


def test_can_be_switched_off(monkeypatch):
    monkeypatch.setenv("RATE_LIMIT", "off")
    c = make_app()
    for _ in range(ratelimit.LIMITS["ask"][0] + 5):
        assert c.post("/ask").status_code == 200


def test_quota_errors_are_recognised():
    assert ratelimit.is_quota_error(Exception("429 RESOURCE_EXHAUSTED: quota exceeded"))
    assert ratelimit.is_quota_error(Exception("Rate limit reached for model"))
    assert not ratelimit.is_quota_error(Exception("connection refused"))
