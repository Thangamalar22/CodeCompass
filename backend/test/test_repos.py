import importlib
import json
import sys
import types

import pytest
from fastapi.testclient import TestClient

import ratelimit


@pytest.fixture
def api_mod(tmp_path, monkeypatch):
    stubs = {
        "psycopg": types.SimpleNamespace(OperationalError=type("OperationalError", (Exception,), {})),
        "openai": types.SimpleNamespace(OpenAI=object),
        "ask": types.SimpleNamespace(ask=lambda *a, **k: None, complete=lambda *a, **k: ""),
        "store": types.SimpleNamespace(
            is_stored=lambda *a, **k: False,
            load_cached_repo=lambda *a, **k: None,
            load_repo=lambda *a, **k: None,
            list_repos=lambda *a, **k: [],
            store=lambda *a, **k: 0,
        ),
        "clone": types.SimpleNamespace(
            clone=lambda *a, **k: None,
            head_commit=lambda *a, **k: None,
            origin_url=lambda *a, **k: None,
        ),
        "parse": types.SimpleNamespace(parse_file=lambda *a, **k: [], supported_files=lambda *a, **k: []),
    }
    for name, mod in stubs.items():
        if name == "ask" or name not in sys.modules:
            monkeypatch.setitem(sys.modules, name, mod)
    had_api = "api" in sys.modules
    mod = importlib.import_module("api")
    monkeypatch.setattr(mod, "REPO_URLS_FILE", tmp_path / "repo_urls.json")
    monkeypatch.setattr(mod.github_auth, "PRIVATE_FILE", tmp_path / "private_repos.json")
    yield mod
    if not had_api:
        sys.modules.pop("api", None)


@pytest.fixture(autouse=True)
def clean_rate_limit():
    ratelimit.reset()
    yield
    ratelimit.reset()


def test_list_repos_excludes_other_users_private_repos(tmp_path, monkeypatch, api_mod):
    (tmp_path / "private_repos.json").write_text(json.dumps({"secret": "alice"}), encoding="utf-8")
    (tmp_path / "repo_urls.json").write_text(
        json.dumps({"demo": "https://github.com/octocat/demo", "secret": "https://github.com/alice/secret"}),
        encoding="utf-8",
    )
    monkeypatch.setattr(
        api_mod,
        "list_repos",
        lambda: [
            {"repo": "demo", "files": 5, "commit": "abc1234", "updated_at": "2026-12-10T00:00:00+00:00"},
            {"repo": "secret", "files": 2, "commit": "def5678", "updated_at": "2026-12-10T00:00:00+00:00"},
        ],
    )

    # Anonymous user only sees public repo
    monkeypatch.setattr(api_mod.github_auth, "bind", lambda req: None)
    monkeypatch.setattr(api_mod.github_auth, "login", lambda: None)
    client = TestClient(api_mod.app)
    res = client.get("/repos")
    assert res.status_code == 200
    assert [r["repo"] for r in res.json()] == ["demo"]
    assert res.json()[0]["url"] == "https://github.com/octocat/demo"

    # Owner Alice sees both
    monkeypatch.setattr(api_mod.github_auth, "login", lambda: "alice")
    res_alice = client.get("/repos")
    assert res_alice.status_code == 200
    assert [r["repo"] for r in res_alice.json()] == ["demo", "secret"]


def test_get_repo_found(tmp_path, monkeypatch, api_mod):
    (tmp_path / "repo_urls.json").write_text(
        json.dumps({"demo": "https://github.com/octocat/demo"}),
        encoding="utf-8",
    )
    monkeypatch.setattr(api_mod.github_auth, "bind", lambda req: None)
    monkeypatch.setattr(api_mod.github_auth, "login", lambda: None)
    monkeypatch.setattr(
        api_mod,
        "load_repo",
        lambda name: {
            "repo": name,
            "files": 4,
            "chunks": [{"path": "app.py", "symbol": "f", "kind": "function", "start_line": 1, "end_line": 2, "code": "def f(): pass"}],
            "commit": "abc1234",
            "cached": True,
        },
    )

    client = TestClient(api_mod.app)
    res = client.get("/repos/demo")
    assert res.status_code == 200
    body = res.json()
    assert body["repo"] == "demo"
    assert body["files"] == 4
    assert body["commit"] == "abc1234"
    assert body["cached"] is True
    assert body["url"] == "https://github.com/octocat/demo"
    assert len(body["chunks"]) == 1


def test_get_repo_not_found_returns_404(monkeypatch, api_mod):
    monkeypatch.setattr(api_mod.github_auth, "bind", lambda req: None)
    monkeypatch.setattr(api_mod.github_auth, "login", lambda: None)
    monkeypatch.setattr(api_mod, "load_repo", lambda name: None)

    client = TestClient(api_mod.app)
    res = client.get("/repos/missing")
    assert res.status_code == 404
    assert res.json()["detail"] == "This repository is not indexed. Index it first."


def test_get_repo_bad_name_returns_400(monkeypatch, api_mod):
    monkeypatch.setattr(api_mod.github_auth, "bind", lambda req: None)
    monkeypatch.setattr(api_mod.github_auth, "login", lambda: None)

    client = TestClient(api_mod.app)
    res = client.get("/repos/bad$name")
    assert res.status_code == 400


def test_get_repo_private_other_user_returns_403(tmp_path, monkeypatch, api_mod):
    (tmp_path / "private_repos.json").write_text(json.dumps({"secret": "alice"}), encoding="utf-8")
    monkeypatch.setattr(api_mod.github_auth, "bind", lambda req: None)
    monkeypatch.setattr(api_mod.github_auth, "login", lambda: "bob")

    client = TestClient(api_mod.app)
    res = client.get("/repos/secret")
    assert res.status_code == 403


def test_get_repo_falls_back_to_git_origin_url_and_pr_approve_uses_it(tmp_path, monkeypatch, api_mod):
    monkeypatch.setattr(api_mod.github_auth, "bind", lambda req: None)
    monkeypatch.setattr(api_mod.github_auth, "login", lambda: None)
    monkeypatch.setattr(api_mod, "origin_url", lambda name: f"https://github.com/octocat/{name}")
    monkeypatch.setattr(
        api_mod,
        "load_repo",
        lambda name: {"repo": name, "files": 2, "chunks": [], "commit": "abc1234", "cached": True},
    )

    client = TestClient(api_mod.app)
    res = client.get("/repos/legacy-repo")
    assert res.status_code == 200
    assert res.json()["url"] == "https://github.com/octocat/legacy-repo"

    seen = {}
    monkeypatch.setitem(api_mod.pr_agent.PROPOSALS, "prop-1", {"repo": "legacy-repo"})

    def fake_approve(pid, url):
        seen["pid"] = pid
        seen["url"] = url
        return {"dry_run": False, "pr_url": "https://github.com/octocat/legacy-repo/pull/1"}

    monkeypatch.setattr(api_mod.pr_agent, "approve", fake_approve)
    pr_res = client.post("/pr/approve", json={"id": "prop-1", "url": ""})
    assert pr_res.status_code == 200
    assert seen == {"pid": "prop-1", "url": "https://github.com/octocat/legacy-repo"}
