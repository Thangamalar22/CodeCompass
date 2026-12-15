import importlib
import subprocess
import sys
import threading
import time
import types

import pytest
from fastapi.testclient import TestClient

import clone
import ratelimit


@pytest.fixture(autouse=True)
def clean_rate_limit():
    ratelimit.reset()
    yield
    ratelimit.reset()


@pytest.fixture
def store_mod(monkeypatch):
    fake_pgvector = types.ModuleType("pgvector")
    fake_pgvector_psycopg = types.ModuleType("pgvector.psycopg")
    fake_pgvector_psycopg.register_vector = lambda conn: None
    monkeypatch.setitem(sys.modules, "pgvector", fake_pgvector)
    monkeypatch.setitem(sys.modules, "pgvector.psycopg", fake_pgvector_psycopg)

    fake_search = types.ModuleType("search")
    fake_search.embed = lambda texts: [[0.1] * 4 for _ in texts]
    monkeypatch.setitem(sys.modules, "search", fake_search)

    fake_db = types.ModuleType("db")
    fake_db.connect = lambda: None
    fake_db.setup = lambda: None
    monkeypatch.setitem(sys.modules, "db", fake_db)

    had_store = "store" in sys.modules
    mod = importlib.import_module("store")
    importlib.reload(mod)
    yield mod
    if not had_store:
        sys.modules.pop("store", None)


@pytest.fixture
def api_mod(tmp_path, monkeypatch, store_mod):
    monkeypatch.setitem(sys.modules, "ask", types.SimpleNamespace(ask=lambda *a, **k: None, complete=lambda *a, **k: ""))
    monkeypatch.setitem(sys.modules, "parse", types.SimpleNamespace(parse_file=lambda *a, **k: [], supported_files=lambda *a, **k: []))

    had_api = "api" in sys.modules
    mod = importlib.import_module("api")
    importlib.reload(mod)
    monkeypatch.setattr(mod, "REPO_URLS_FILE", tmp_path / "repo_urls.json")
    monkeypatch.setattr(mod.github_auth, "PRIVATE_FILE", tmp_path / "private_repos.json")
    monkeypatch.setattr(mod.chats, "DB", tmp_path / "chats.db")
    with mod.INDEX_JOBS_LOCK:
        mod.INDEX_JOBS.clear()
    yield mod
    with mod.INDEX_JOBS_LOCK:
        mod.INDEX_JOBS.clear()
    if not had_api:
        sys.modules.pop("api", None)


def _wait_for_job(client, job_id, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        res = client.get(f"/index/{job_id}")
        assert res.status_code == 200
        body = res.json()
        if body["status"] != "running":
            return body
        time.sleep(0.03)
    raise AssertionError("Timed out waiting for indexing job")


def test_clone_cancel_terminates_process_and_removes_partial_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(clone, "REPOS_DIR", tmp_path)
    monkeypatch.setattr(clone, "POLL_INTERVAL", 0.01)

    state = {"terminated": False, "polled": 0}

    class FakeProc:
        def __init__(self, cmd, **kwargs):
            dest = tmp_path / "demo"
            dest.mkdir(parents=True, exist_ok=True)
            (dest / "partial.txt").write_text("incomplete", encoding="utf-8")

        def poll(self):
            state["polled"] += 1
            return 0 if state["terminated"] else None

        def terminate(self):
            state["terminated"] = True

        def kill(self):
            state["terminated"] = True

        def wait(self, timeout=None):
            return 0

    monkeypatch.setattr(clone.subprocess, "Popen", FakeProc)

    checks = {"n": 0}

    def cancelled():
        checks["n"] += 1
        return checks["n"] >= 3

    with pytest.raises(clone.IndexingCancelled):
        clone.clone("https://github.com/octocat/demo", cancelled=cancelled)

    assert state["terminated"] is True
    assert not (tmp_path / "demo").exists()


def test_clone_cancel_preserves_existing_repo_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(clone, "REPOS_DIR", tmp_path)
    monkeypatch.setattr(clone, "POLL_INTERVAL", 0.01)

    existing = tmp_path / "demo"
    (existing / ".git").mkdir(parents=True)
    (existing / "keep.txt").write_text("important", encoding="utf-8")

    class FakeProc:
        def __init__(self, cmd, **kwargs):
            self.stopped = False

        def poll(self):
            return 0 if self.stopped else None

        def terminate(self):
            self.stopped = True

        def kill(self):
            self.stopped = True

        def wait(self, timeout=None):
            return 0

    monkeypatch.setattr(clone.subprocess, "Popen", FakeProc)

    calls = {"n": 0}

    def cancelled():
        calls["n"] += 1
        return calls["n"] >= 3

    with pytest.raises(clone.IndexingCancelled):
        clone.clone("https://github.com/octocat/demo", cancelled=cancelled)

    assert existing.exists()
    assert (existing / "keep.txt").read_text(encoding="utf-8") == "important"


def test_cancel_during_embed_leaves_database_untouched(monkeypatch, store_mod):
    saved_rows = [
        (1, "old.py", "old_fn", "function", 1, 2, "def old_fn():\n    return 1\n"),
    ]
    executed = []

    class FakeCursor:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def executemany(self, sql, params):
            executed.append(("executemany", sql, list(params)))

    class FakeConn:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def execute(self, sql, params=None):
            executed.append(("execute", sql, params))
            return types.SimpleNamespace(fetchall=lambda: list(saved_rows))

        def cursor(self):
            return FakeCursor()

    monkeypatch.setattr(store_mod, "setup", lambda: None)
    monkeypatch.setattr(store_mod, "connect", lambda: FakeConn())

    batches_seen = {"count": 0}

    def fake_embed(texts):
        batches_seen["count"] += 1
        return [[0.5] * 4 for _ in texts]

    monkeypatch.setattr(store_mod, "embed", fake_embed)

    new_chunks = [
        {"path": f"f{i}.py", "symbol": f"fn{i}", "kind": "function", "start_line": 1, "end_line": 2, "code": f"def fn{i}(): pass"}
        for i in range(20)  # 2 batches of 16 + 4
    ]
    stages = []

    with pytest.raises(store_mod.IndexingCancelled):
        store_mod.store(
            "demo",
            new_chunks,
            commit_sha="abc1234",
            file_count=20,
            cancelled=lambda: batches_seen["count"] >= 1,
            stage_cb=stages.append,
        )

    assert batches_seen["count"] == 1
    assert "save" not in stages
    # Only the read-only SELECT ran; no DELETE, INSERT, or repo metadata update occurred.
    assert all(op == "execute" and sql.lstrip().startswith("SELECT") for op, sql, _ in executed)


def test_cancel_during_clone_job_endpoint(tmp_path, monkeypatch, api_mod):
    repo_dir = tmp_path / "demo"
    repo_dir.mkdir()
    started_clone = threading.Event()

    monkeypatch.setattr(api_mod, "check_remote", lambda url, tok, cancelled=None: None)

    def slow_clone(url, tok, cancelled=None):
        started_clone.set()
        for _ in range(100):
            if cancelled and cancelled():
                raise api_mod.IndexingCancelled()
            time.sleep(0.01)
        return repo_dir

    monkeypatch.setattr(api_mod, "clone", slow_clone)

    client = TestClient(api_mod.app)
    res = client.post("/index/start", json={"url": "https://github.com/octocat/demo"})
    assert res.status_code == 200
    job_id = res.json()["job_id"]

    # Calling start again for the same url & owner returns the running job_id
    dup = client.post("/index/start", json={"url": "https://github.com/octocat/demo"})
    assert dup.status_code == 200
    assert dup.json()["job_id"] == job_id

    assert started_clone.wait(timeout=2.0)
    cancel_res = client.post(f"/index/{job_id}/cancel")
    assert cancel_res.status_code == 200
    assert cancel_res.json() == {"ok": True}

    final = _wait_for_job(client, job_id)
    assert final["status"] == "cancelled"
    assert final["result"] is None
    assert "Nothing was saved" in final["message"]


def test_cancel_after_save_started_is_ignored(tmp_path, monkeypatch, api_mod):
    repo_dir = tmp_path / "demo"
    repo_dir.mkdir()
    (repo_dir / "app.py").write_text("def hello():\n    return 1\n", encoding="utf-8")

    save_started = threading.Event()
    allow_save_finish = threading.Event()

    monkeypatch.setattr(api_mod, "check_remote", lambda url, tok, cancelled=None: None)
    monkeypatch.setattr(api_mod, "clone", lambda url, tok, cancelled=None: repo_dir)
    monkeypatch.setattr(api_mod, "head_commit", lambda repo: "abcdef1234567")
    monkeypatch.setattr(api_mod, "load_cached_repo", lambda name, sha: None)
    monkeypatch.setattr(api_mod, "supported_files", lambda repo: [repo / "app.py"])
    monkeypatch.setattr(api_mod, "parse_file", lambda f, repo: [])

    def fake_store(name, chunks, commit_sha=None, file_count=None, cancelled=None, stage_cb=None):
        if stage_cb:
            stage_cb("save")
        save_started.set()
        assert allow_save_finish.wait(timeout=2.0)
        return 1

    monkeypatch.setattr(api_mod, "store", fake_store)

    client = TestClient(api_mod.app)
    job_id = client.post("/index/start", json={"url": "https://github.com/octocat/demo"}).json()["job_id"]
    assert save_started.wait(timeout=2.0)

    cancel_res = client.post(f"/index/{job_id}/cancel")
    assert cancel_res.status_code == 200
    assert cancel_res.json() == {"ok": True}

    allow_save_finish.set()
    final = _wait_for_job(client, job_id)
    assert final["status"] == "done"
    assert final["stage"] == "save"
    assert final["result"]["repo"] == "demo"
    assert final["result"]["commit"] == "abcdef1"

    # Cancelling an already finished job is harmless
    late_cancel = client.post(f"/index/{job_id}/cancel")
    assert late_cancel.status_code == 200
    assert late_cancel.json() == {"ok": True}


def test_wrong_url_fails_fast_in_check_stage(monkeypatch, api_mod):
    def fail_check(url, tok, cancelled=None):
        raise subprocess.CalledProcessError(128, ["git", "ls-remote"])

    monkeypatch.setattr(api_mod, "check_remote", fail_check)
    monkeypatch.setattr(api_mod, "clone", lambda *a, **k: pytest.fail("clone should not run when check fails"))

    client = TestClient(api_mod.app)

    # Sync /index returns 400 with the clear message
    sync_res = client.post("/index", json={"url": "https://github.com/octocat/does-not-exist"})
    assert sync_res.status_code == 400
    assert "Repository not found, or you do not have access" in sync_res.json()["detail"]

    # Async /index/start fails in the "check" stage with the same message
    job_id = client.post("/index/start", json={"url": "https://github.com/octocat/does-not-exist"}).json()["job_id"]
    final = _wait_for_job(client, job_id)
    assert final["status"] == "error"
    assert final["stage"] == "check"
    assert "Repository not found, or you do not have access" in final["message"]


def test_index_job_owner_check_returns_404_for_other_user(tmp_path, monkeypatch, api_mod):
    repo_dir = tmp_path / "demo"
    repo_dir.mkdir()
    hold = threading.Event()

    monkeypatch.setattr(api_mod, "check_remote", lambda url, tok, cancelled=None: None)
    monkeypatch.setattr(api_mod, "clone", lambda url, tok, cancelled=None: (hold.wait(2.0), repo_dir)[1])
    monkeypatch.setattr(api_mod, "head_commit", lambda repo: None)
    monkeypatch.setattr(api_mod, "load_cached_repo", lambda name, sha: None)
    monkeypatch.setattr(api_mod, "supported_files", lambda repo: [])
    monkeypatch.setattr(api_mod, "store", lambda *a, **k: 0)

    alice_client = TestClient(api_mod.app)
    bob_client = TestClient(api_mod.app)

    alice_client.cookies.set(api_mod.chats.VISITOR, "a" * 24)
    bob_client.cookies.set(api_mod.chats.VISITOR, "b" * 24)

    job_id = alice_client.post("/index/start", json={"url": "https://github.com/octocat/demo"}).json()["job_id"]

    assert bob_client.get(f"/index/{job_id}").status_code == 404
    assert bob_client.post(f"/index/{job_id}/cancel").status_code == 404
    assert alice_client.get(f"/index/{job_id}").status_code == 200

    hold.set()
    _wait_for_job(alice_client, job_id)


def test_sync_post_index_still_works(tmp_path, monkeypatch, api_mod):
    repo_dir = tmp_path / "demo"
    repo_dir.mkdir()
    (repo_dir / "app.py").write_text("def x():\n    return 1\n", encoding="utf-8")

    monkeypatch.setattr(api_mod, "check_remote", lambda url, tok, cancelled=None: None)
    monkeypatch.setattr(api_mod, "clone", lambda url, tok, cancelled=None: repo_dir)
    monkeypatch.setattr(api_mod, "head_commit", lambda repo: "1122334455")
    monkeypatch.setattr(api_mod, "load_cached_repo", lambda name, sha: None)
    monkeypatch.setattr(api_mod, "supported_files", lambda repo: [repo / "app.py"])
    monkeypatch.setattr(api_mod, "parse_file", lambda f, repo: [])
    monkeypatch.setattr(api_mod, "store", lambda name, chunks, commit_sha=None, file_count=None, cancelled=None, stage_cb=None: 1)

    client = TestClient(api_mod.app)
    res = client.post("/index", json={"url": "https://github.com/octocat/demo"})
    assert res.status_code == 200
    body = res.json()
    assert body["repo"] == "demo"
    assert body["commit"] == "1122334"
    assert body["cached"] is False
