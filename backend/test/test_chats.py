import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import chats
import ratelimit
import github_auth as g


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(chats, "DB", tmp_path / "chats.db")
    monkeypatch.setenv("RATE_LIMIT", "off")
    g.SESSIONS.clear()
    app = FastAPI()
    app.include_router(chats.router)
    return TestClient(app)


def test_create_save_open_list_delete(client):
    c = client.post("/chats", json={"repo": "demo"}).json()
    msgs = [{"q": "How does login work?", "a": "It uses OAuth."}]
    assert client.put(f"/chats/{c['id']}", json={"messages": msgs}).json()["title"] == "How does login work?"
    assert client.get(f"/chats/{c['id']}").json()["messages"] == msgs
    assert [x["id"] for x in client.get("/chats", params={"repo": "demo"}).json()] == [c["id"]]
    assert client.delete(f"/chats/{c['id']}").status_code == 200
    assert client.get("/chats", params={"repo": "demo"}).json() == []


def test_chats_are_per_repo(client):
    client.post("/chats", json={"repo": "a"})
    assert client.get("/chats", params={"repo": "b"}).json() == []


def test_other_visitor_cannot_open_my_chat(client, tmp_path):
    c = client.post("/chats", json={"repo": "demo"}).json()
    other = TestClient(client.app)
    assert other.get(f"/chats/{c['id']}").status_code == 404
    assert other.delete(f"/chats/{c['id']}").status_code == 404


def test_signed_in_owner_sees_chats_from_any_browser(client):
    g.SESSIONS["sid"] = {"token": "t", "login": "alice", "avatar": "", "expires": 9e12}
    one = TestClient(client.app, cookies={"cc_session": "sid"})
    c = one.post("/chats", json={"repo": "demo"}).json()
    two = TestClient(client.app, cookies={"cc_session": "sid"})
    assert two.get(f"/chats/{c['id']}").status_code == 200


def test_too_long_chat_is_refused(client):
    c = client.post("/chats", json={"repo": "demo"}).json()
    big = [{"q": "x", "a": "y" * 5000} for _ in range(100)]
    assert client.put(f"/chats/{c['id']}", json={"messages": big}).status_code == 413


def test_rename(client):
    c = client.post("/chats", json={"repo": "demo"}).json()
    client.put(f"/chats/{c['id']}", json={"messages": [], "title": "Auth questions"})
    assert client.get("/chats", params={"repo": "demo"}).json()[0]["title"] == "Auth questions"
