import time

import pytest

pytest.importorskip("cryptography")
from cryptography.fernet import Fernet

import session_store


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(session_store, "FILE", tmp_path / "sessions.enc.json")
    monkeypatch.setattr(session_store, "KEY_FILE", tmp_path / ".session_key")
    monkeypatch.setenv("SESSION_KEY", Fernet.generate_key().decode())
    return session_store


def sess(**kw):
    return {"token": "gho_secret_value", "login": "alice", "avatar": "", "expires": time.time() + 600, **kw}


def test_round_trip(store):
    store.save({"sid1": sess()})
    assert store.load()["sid1"]["login"] == "alice"


def test_token_is_not_readable_on_disk(store):
    store.save({"sid1": sess()})
    assert "gho_secret_value" not in store.FILE.read_text()


def test_expired_sessions_are_dropped(store):
    store.save({"old": sess(expires=time.time() - 5), "new": sess()})
    assert list(store.load()) == ["new"]


def test_wrong_key_loads_nothing(store, monkeypatch):
    store.save({"sid1": sess()})
    monkeypatch.setenv("SESSION_KEY", Fernet.generate_key().decode())
    assert store.load() == {}


def test_key_file_created_once_and_reused(tmp_path, monkeypatch):
    key_file = tmp_path / ".session_key"
    monkeypatch.setattr(session_store, "FILE", tmp_path / "s.json")
    monkeypatch.setattr(session_store, "KEY_FILE", key_file)
    monkeypatch.delenv("SESSION_KEY", raising=False)

    session_store.save({"sid1": sess()})
    assert key_file.exists()
    first_key = key_file.read_text(encoding="utf-8").strip()

    assert session_store.load()["sid1"]["login"] == "alice"

    session_store.save({"sid2": sess(login="bob")})
    assert key_file.read_text(encoding="utf-8").strip() == first_key
    assert session_store.load()["sid2"]["login"] == "bob"


def test_env_session_key_overrides_key_file(tmp_path, monkeypatch):
    key_file = tmp_path / ".session_key"
    file_key = Fernet.generate_key().decode()
    env_key = Fernet.generate_key().decode()
    key_file.write_text(file_key, encoding="utf-8")

    monkeypatch.setattr(session_store, "FILE", tmp_path / "s.json")
    monkeypatch.setattr(session_store, "KEY_FILE", key_file)
    monkeypatch.setenv("SESSION_KEY", env_key)

    session_store.save({"sid1": sess()})
    assert key_file.read_text(encoding="utf-8").strip() == file_key
    assert session_store.load()["sid1"]["login"] == "alice"

    # Switching back to the key file cannot decrypt data encrypted with SESSION_KEY
    monkeypatch.delenv("SESSION_KEY", raising=False)
    assert session_store.load() == {}


def test_bad_key_does_not_crash(tmp_path, monkeypatch):
    monkeypatch.setattr(session_store, "FILE", tmp_path / "s.json")
    monkeypatch.setattr(session_store, "KEY_FILE", tmp_path / ".session_key")
    monkeypatch.setenv("SESSION_KEY", "not-a-key")
    session_store.save({"sid1": sess()})
    assert session_store.load() == {}
