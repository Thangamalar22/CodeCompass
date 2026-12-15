import importlib
import sys
import threading
import time
import types
from urllib.error import URLError

import pytest
from fastapi.testclient import TestClient

import ratelimit


@pytest.fixture
def parse_mod(monkeypatch):
    fake_ts = types.ModuleType("tree_sitter_language_pack")
    fake_ts.get_parser = lambda lang: None
    monkeypatch.setitem(sys.modules, "tree_sitter_language_pack", fake_ts)

    had_parse = "parse" in sys.modules
    mod = importlib.import_module("parse")
    importlib.reload(mod)
    yield mod
    if not had_parse:
        sys.modules.pop("parse", None)


@pytest.fixture
def store_env(monkeypatch):
    fake_pgvector = types.ModuleType("pgvector")
    fake_pgvector_psycopg = types.ModuleType("pgvector.psycopg")
    fake_pgvector_psycopg.register_vector = lambda conn: None
    monkeypatch.setitem(sys.modules, "pgvector", fake_pgvector)
    monkeypatch.setitem(sys.modules, "pgvector.psycopg", fake_pgvector_psycopg)

    fake_psycopg = types.ModuleType("psycopg")
    fake_psycopg.OperationalError = type("OperationalError", (Exception,), {})
    monkeypatch.setitem(sys.modules, "psycopg", fake_psycopg)

    had_search = "search" in sys.modules
    search_mod = importlib.import_module("search")
    importlib.reload(search_mod)

    had_db = "db" in sys.modules
    db_mod = importlib.import_module("db")
    importlib.reload(db_mod)

    had_store = "store" in sys.modules
    store_mod = importlib.import_module("store")
    importlib.reload(store_mod)
    monkeypatch.setattr(store_mod, "_RETRY_DELAY", 0.0)

    yield types.SimpleNamespace(store=store_mod, db=db_mod, search=search_mod)

    if not had_store:
        sys.modules.pop("store", None)
    if not had_db:
        sys.modules.pop("db", None)
    if not had_search:
        sys.modules.pop("search", None)


def _make_fake_db(monkeypatch, store_mod, dim=4):
    storage = {"rows": [], "repos": {}, "sql": [], "transactions": 0}

    class FakeCursor:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def executemany(self, sql, params):
            params_list = list(params)
            storage["sql"].append(("executemany", sql, len(params_list)))
            if "INSERT INTO chunks" in sql:
                for repo, path, symbol, kind, start_line, end_line, code, content_hash, embed_model, vec in params_list:
                    storage["rows"].append((repo, path, symbol, kind, start_line, end_line, code, content_hash, embed_model, vec))

    class FakeConn:
        def __enter__(self):
            storage["transactions"] += 1
            return self

        def __exit__(self, *args):
            return False

        def execute(self, sql, params=None):
            storage["sql"].append(("execute", sql, params))
            stripped = sql.lstrip()
            if stripped.startswith("SELECT content_hash, embedding, embed_model FROM chunks"):
                repo = params[0]
                matched = [(r[7], r[9], r[8]) for r in storage["rows"] if r[0] == repo]
                return types.SimpleNamespace(fetchall=lambda: matched)
            if stripped.startswith("DELETE FROM chunks WHERE repo"):
                repo = params[0]
                storage["rows"] = [r for r in storage["rows"] if r[0] != repo]
            elif stripped.startswith("INSERT INTO repos"):
                storage["repos"][params[0]] = {"commit": params[1], "files": params[2], "model": params[3]}
            return types.SimpleNamespace(fetchall=lambda: [])

        def cursor(self):
            return FakeCursor()

    monkeypatch.setattr(store_mod, "setup", lambda: None)
    monkeypatch.setattr(store_mod, "connect", lambda: FakeConn())
    monkeypatch.setattr(store_mod.db_mod, "DIM", dim)
    return storage


def test_junk_folders_and_files_are_skipped_and_counted(tmp_path, parse_mod):
    # Kept files
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "app.py").write_text("def ok():\n    return 1\n", encoding="utf-8")
    (tmp_path / "package.json").write_text('{"name": "demo"}', encoding="utf-8")
    (tmp_path / "requirements.txt").write_text("fastapi\n", encoding="utf-8")
    (tmp_path / "pyproject.toml").write_text("[project]\nname='demo'\n", encoding="utf-8")
    (tmp_path / "README.md").write_text("# Demo\n@generated readme should stay\n", encoding="utf-8")

    # Skipped folders (.git ignored internally; others counted)
    (tmp_path / ".git").mkdir()
    (tmp_path / ".git" / "config").write_text("[core]\n", encoding="utf-8")
    for folder in ("node_modules", "dist", "build", ".next", ".cache", "site-packages"):
        d = tmp_path / folder
        d.mkdir()
        (d / "lib.js").write_text("export const x = 1;\n", encoding="utf-8")

    # Skipped lockfiles and minified/bundled/map/snap files
    for fname in (
        "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock",
        "Pipfile.lock", "composer.lock", "Cargo.lock", "go.sum",
        "app.min.js", "theme.min.css", "app.js.map", "vendor.bundle.js", "ui.test.snap",
    ):
        (tmp_path / fname).write_text("content\n", encoding="utf-8")

    # Generated/oversized files
    (tmp_path / "big.json").write_text("{" + (" " * (101 * 1024)) + "}", encoding="utf-8")
    (tmp_path / "huge.py").write_text("x = 1\n" * 60_000, encoding="utf-8")
    (tmp_path / "gen_at.py").write_text("# @Generated by tool\nx = 1\n", encoding="utf-8")
    (tmp_path / "gen_edit.ts").write_text("// do not edit this file\nexport const a = 1;\n", encoding="utf-8")

    files, skipped, examples = parse_mod.scan_files(tmp_path)
    rels = {f.relative_to(tmp_path).as_posix() for f in files}

    assert rels == {"src/app.py", "package.json", "pyproject.toml", "README.md"}
    # 6 junk folders + 13 junk files + 4 oversized/generated files = 23
    assert skipped == 23
    assert len(examples) == 5


def test_reuse_unchanged_reembed_one_and_model_mismatch(monkeypatch, store_env):
    store_mod = store_env.store
    storage = _make_fake_db(monkeypatch, store_mod, dim=4)

    calls = []

    def fake_embed(texts):
        calls.append(list(texts))
        return [[float(len(t))] * 4 for t in texts]

    monkeypatch.setattr(store_mod, "embed", fake_embed)

    chunks = [
        {"path": "a.py", "symbol": "f1", "kind": "function", "start_line": 1, "end_line": 2, "code": "def f1(): return 1"},
        {"path": "a.py", "symbol": "f2", "kind": "function", "start_line": 4, "end_line": 5, "code": "def f2(): return 2"},
        {"path": "b.py", "symbol": "f3", "kind": "function", "start_line": 1, "end_line": 2, "code": "def f3(): return 3"},
    ]

    first = store_mod.store("demo", chunks, commit_sha="aaa", file_count=2)
    assert first == {"embedded": 3, "reused": 0}
    assert len(calls) == 1
    assert len(calls[0]) == 3

    # Second store with identical chunks (even with shifted line numbers) embeds 0
    calls.clear()
    shifted = [dict(chunks[0]), {**chunks[1], "start_line": 10, "end_line": 11}, dict(chunks[2])]
    second = store_mod.store("demo", shifted, commit_sha="bbb", file_count=2)
    assert second == {"embedded": 0, "reused": 3}
    assert calls == []

    # Changing one chunk embeds exactly 1 and reuses 2
    changed = [dict(shifted[0]), {**shifted[1], "code": "def f2(): return 99"}, dict(shifted[2])]
    third = store_mod.store("demo", changed, commit_sha="ccc", file_count=2)
    assert third == {"embedded": 1, "reused": 2}
    assert len(calls) == 1
    assert len(calls[0]) == 1

    # Different embedding model does not reuse
    calls.clear()
    monkeypatch.setenv("EMBED_MODEL", "other-embed-model")
    fourth = store_mod.store("demo", changed, commit_sha="ddd", file_count=2)
    assert fourth == {"embedded": 3, "reused": 0}
    assert len(calls) == 1
    assert len(calls[0]) == 3
    assert all(r[8] == "other-embed-model" for r in storage["rows"])


def test_stored_code_not_truncated_when_embed_input_is(monkeypatch, store_env):
    store_mod = store_env.store
    storage = _make_fake_db(monkeypatch, store_mod, dim=4)

    seen_texts = []

    def fake_embed(texts):
        seen_texts.extend(texts)
        return [[0.25] * 4 for _ in texts]

    monkeypatch.setattr(store_mod, "embed", fake_embed)
    monkeypatch.setenv("EMBED_CHARS", "120")

    long_code = "def big():\n    return '" + ("a" * 3000) + "'\n"
    chunk = {"path": "big.py", "symbol": "big", "kind": "function", "start_line": 1, "end_line": 2, "code": long_code}

    res = store_mod.store("demo", [chunk])
    assert res == {"embedded": 1, "reused": 0}
    assert len(seen_texts) == 1
    assert len(seen_texts[0]) == 120
    assert storage["rows"][0][6] == long_code


def test_batch_size_and_workers_env_overrides_and_retry(monkeypatch, store_env):
    store_mod = store_env.store
    storage = _make_fake_db(monkeypatch, store_mod, dim=4)

    batch_sizes = []
    attempts = {"n": 0}
    lock = threading.Lock()

    def fake_embed(texts):
        with lock:
            attempts["n"] += 1
            batch_sizes.append(len(texts))
            if attempts["n"] == 1:
                raise URLError("temporary hiccup")
        return [[float(int(t.rsplit("#", 1)[1]))] * 4 for t in texts]

    monkeypatch.setattr(store_mod, "embed", fake_embed)
    monkeypatch.setenv("EMBED_BATCH", "3")
    monkeypatch.setenv("EMBED_WORKERS", "2")

    chunks = [
        {"path": "m.py", "symbol": f"s{i}", "kind": "function", "start_line": 1, "end_line": 2, "code": f"code #{i}"}
        for i in range(7)
    ]
    progress = []
    res = store_mod.store("demo", chunks, stage_cb=progress.append)

    assert res == {"embedded": 7, "reused": 0}
    # 7 items with batch=3 => batches of 3, 3, 1 (plus 1 retry of batch size 3)
    assert sorted(batch_sizes) == [1, 3, 3, 3]
    # Order preserved despite parallel workers
    assert [row[9][0] for row in storage["rows"]] == [float(i) for i in range(7)]
    assert progress[0] == {"stage": "embed", "done": 0, "total": 7}
    assert progress[-1] == "save"


def test_db_setup_migration_is_idempotent(monkeypatch, store_env):
    db_mod = store_env.db
    executed = []

    class FakeConn:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def execute(self, sql, params=None):
            executed.append(sql.strip())

    monkeypatch.setattr(db_mod, "connect", lambda: FakeConn())
    db_mod.setup()
    db_mod.setup()

    alters = [s for s in executed if "ALTER TABLE" in s]
    assert any("ADD COLUMN IF NOT EXISTS content_hash TEXT" in s for s in alters)
    assert len(alters) == 6  # 3 alters x 2 runs, no error


def test_index_job_reports_progress_skipped_and_reused(tmp_path, monkeypatch, store_env, parse_mod):
    ratelimit.reset()
    repo_dir = tmp_path / "demo"
    repo_dir.mkdir()
    (repo_dir / "a.py").write_text("def a():\n    return 1\n", encoding="utf-8")
    (repo_dir / "package-lock.json").write_text("{}", encoding="utf-8")

    monkeypatch.setitem(sys.modules, "ask", types.SimpleNamespace(ask=lambda *a, **k: None, complete=lambda *a, **k: ""))
    had_api = "api" in sys.modules
    api_mod = importlib.import_module("api")
    importlib.reload(api_mod)
    try:
        monkeypatch.setattr(api_mod, "REPO_URLS_FILE", tmp_path / "repo_urls.json")
        monkeypatch.setattr(api_mod.github_auth, "PRIVATE_FILE", tmp_path / "private_repos.json")
        monkeypatch.setattr(api_mod.chats, "DB", tmp_path / "chats.db")
        monkeypatch.setattr(api_mod, "check_remote", lambda url, tok, cancelled=None: None)
        monkeypatch.setattr(api_mod, "clone", lambda url, tok, cancelled=None: repo_dir)
        monkeypatch.setattr(api_mod, "head_commit", lambda repo: "abc123456")
        monkeypatch.setattr(api_mod, "load_cached_repo", lambda name, sha: None)
        monkeypatch.setattr(
            api_mod,
            "parse_file",
            lambda f, repo: [{"path": f.relative_to(repo).as_posix(), "symbol": "a", "kind": "function", "start_line": 1, "end_line": 2, "code": "def a():\n    return 1\n"}],
        )

        store_mod = store_env.store
        _make_fake_db(monkeypatch, store_mod, dim=4)
        monkeypatch.setattr(store_mod, "embed", lambda texts: [[0.1] * 4 for _ in texts])

        client = TestClient(api_mod.app)
        job_id = client.post("/index/start", json={"url": "https://github.com/octocat/demo"}).json()["job_id"]
        deadline = time.monotonic() + 5.0
        final = None
        while time.monotonic() < deadline:
            body = client.get(f"/index/{job_id}").json()
            if body["status"] != "running":
                final = body
                break
            time.sleep(0.02)

        assert final is not None and final["status"] == "done", final
        assert final["result"]["skipped"] == 1
        assert final["result"]["skipped_examples"] == ["package-lock.json"]
        assert final["result"]["embedded"] >= 1
        assert final["result"]["reused"] == 0
        assert final["embed_total"] == final["result"]["embedded"]
        assert final["embed_done"] == final["result"]["embedded"]
    finally:
        ratelimit.reset()
        if not had_api:
            sys.modules.pop("api", None)
