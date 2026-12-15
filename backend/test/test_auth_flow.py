import pathlib

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

import github_auth as g


@pytest.fixture
def client(tmp_path, monkeypatch):
    def fake(method, url, token=None, data=None):
        if url.endswith("access_token"):
            return {"access_token": "gho_secret"}
        if url.endswith("/user"):
            return {"login": "alice", "avatar_url": "x"}
        if url.endswith("/repos/alice/p"):
            return {"private": True}
        raise AssertionError(url)
    monkeypatch.setattr(g, "_call", fake)
    monkeypatch.setattr(g, "PRIVATE_FILE", pathlib.Path(tmp_path) / "priv.json")
    monkeypatch.setattr(g, "_revoke", lambda tok: None)
    monkeypatch.setattr(g.session_store, "FILE", tmp_path / "s.enc.json")
    monkeypatch.setattr(g.session_store, "KEY_FILE", tmp_path / ".session_key")
    g.SESSIONS.clear()
    g.STATES.clear()
    app = FastAPI()
    app.include_router(g.router)

    @app.get("/chk/{repo}")
    def chk(repo: str, request: Request):
        g.bind(request)
        g.check_access(repo)
        return {"ok": True}
    return TestClient(app, follow_redirects=False)


def sign_in(c):
    state = next(iter(g.STATES)) if g.STATES else None
    r = c.get("/auth/login")
    state = list(g.STATES)[-1]
    return c.get(f"/auth/callback?code=abc&state={state}")


def test_login_redirect_has_state_and_account_picker(client):
    r = client.get("/auth/login")
    assert r.status_code in (302, 307)
    loc = r.headers["location"]
    assert "state=" in loc and "select_account" in loc and "scope=repo" in loc


def test_callback_sets_http_only_cookie_and_me_works(client):
    r = sign_in(client)
    assert "httponly" in r.headers["set-cookie"].lower()
    assert client.get("/auth/me").json()["login"] == "alice"


def test_bad_state_is_rejected(client):
    r = client.get("/auth/callback?code=abc&state=forged")
    assert "auth=failed" in r.headers["location"]
    assert not g.SESSIONS


def test_private_repo_only_for_its_owner(client):
    sign_in(client)
    g.bind(type("R", (), {"cookies": client.cookies})())
    g.register_repo("https://github.com/alice/p", "p")
    assert client.get("/chk/p").status_code == 200
    anon = TestClient(client.app, follow_redirects=False)
    assert anon.get("/chk/p").status_code == 403


def test_logout_removes_session(client):
    sign_in(client)
    client.post("/auth/logout")
    assert not g.SESSIONS
    assert client.get("/auth/me").json()["logged_in"] is False
