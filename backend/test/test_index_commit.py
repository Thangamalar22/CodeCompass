import importlib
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
    yield mod
    if not had_api:
        sys.modules.pop("api", None)


@pytest.fixture(autouse=True)
def clean_rate_limit():
    ratelimit.reset()
    yield
    ratelimit.reset()


def test_index_returns_short_commit_on_fresh_index(tmp_path, monkeypatch, api_mod):
    repo_dir = tmp_path / "demo"
    repo_dir.mkdir()
    (repo_dir / "app.py").write_text("def hello():\n    return 1\n", encoding="utf-8")

    monkeypatch.setattr(api_mod.github_auth, "bind", lambda req: None)
    monkeypatch.setattr(api_mod.github_auth, "token", lambda: None)
    monkeypatch.setattr(api_mod.github_auth, "register_repo", lambda url, name: None)
    monkeypatch.setattr(api_mod, "clone", lambda url, tok: repo_dir)
    monkeypatch.setattr(api_mod, "head_commit", lambda repo: "abcdef1234567890")
    monkeypatch.setattr(api_mod, "load_cached_repo", lambda name, sha: None)
    monkeypatch.setattr(api_mod, "supported_files", lambda repo: [repo / "app.py"])
    monkeypatch.setattr(api_mod, "parse_file", lambda f, repo: [])
    monkeypatch.setattr(api_mod, "store", lambda name, chunks, commit_sha=None, file_count=None: 1)

    client = TestClient(api_mod.app)
    res = client.post("/index", json={"url": "https://github.com/octocat/demo"})
    assert res.status_code == 200
    body = res.json()
    assert body["commit"] == "abcdef1"
    assert body["cached"] is False
    assert body["files"] == 1


def test_index_returns_short_commit_and_cached_on_cache_hit(tmp_path, monkeypatch, api_mod):
    repo_dir = tmp_path / "demo"
    repo_dir.mkdir()

    monkeypatch.setattr(api_mod.github_auth, "bind", lambda req: None)
    monkeypatch.setattr(api_mod.github_auth, "token", lambda: None)
    monkeypatch.setattr(api_mod.github_auth, "register_repo", lambda url, name: None)
    monkeypatch.setattr(api_mod, "clone", lambda url, tok: repo_dir)
    monkeypatch.setattr(api_mod, "head_commit", lambda repo: "1234567890abcdef")
    monkeypatch.setattr(
        api_mod,
        "load_cached_repo",
        lambda name, sha: {"repo": name, "files": 3, "chunks": []},
    )

    client = TestClient(api_mod.app)
    res = client.post("/index", json={"url": "https://github.com/octocat/demo"})
    assert res.status_code == 200
    body = res.json()
    assert body["commit"] == "1234567"
    assert body["cached"] is True


def test_index_handles_missing_commit_sha(tmp_path, monkeypatch, api_mod):
    repo_dir = tmp_path / "demo"
    repo_dir.mkdir()
    (repo_dir / "app.py").write_text("x = 1\n", encoding="utf-8")

    monkeypatch.setattr(api_mod.github_auth, "bind", lambda req: None)
    monkeypatch.setattr(api_mod.github_auth, "token", lambda: None)
    monkeypatch.setattr(api_mod.github_auth, "register_repo", lambda url, name: None)
    monkeypatch.setattr(api_mod, "clone", lambda url, tok: repo_dir)
    monkeypatch.setattr(api_mod, "head_commit", lambda repo: None)
    monkeypatch.setattr(api_mod, "load_cached_repo", lambda name, sha: None)
    monkeypatch.setattr(api_mod, "supported_files", lambda repo: [repo / "app.py"])
    monkeypatch.setattr(api_mod, "parse_file", lambda f, repo: [])
    monkeypatch.setattr(api_mod, "store", lambda name, chunks, commit_sha=None, file_count=None: 0)

    client = TestClient(api_mod.app)
    res = client.post("/index", json={"url": "https://github.com/octocat/demo"})
    assert res.status_code == 200
    body = res.json()
    assert body["commit"] is None
    assert body["cached"] is True
