import builtins
import importlib
import io
import os
import pathlib
import sys
import tempfile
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


def _install_fake_openai(monkeypatch, api_mod, handler):
    calls = []

    class FakeTranscriptions:
        def create(self, **kwargs):
            calls.append(kwargs)
            return handler(kwargs)

    class FakeAudio:
        def __init__(self):
            self.transcriptions = FakeTranscriptions()

    class FakeOpenAI:
        def __init__(self, **init_kwargs):
            calls.append({"_init": init_kwargs})
            self.audio = FakeAudio()

    monkeypatch.setattr(api_mod, "OpenAI", FakeOpenAI)
    return calls


def test_transcribe_defaults_and_language_override(monkeypatch, api_mod):
    monkeypatch.setenv("GROQ_API_KEY", "test-groq-key")
    monkeypatch.delenv("GROQ_WHISPER_MODEL", raising=False)
    calls = _install_fake_openai(
        monkeypatch,
        api_mod,
        lambda kw: types.SimpleNamespace(text="  show me client/attention.py  "),
    )
    client = TestClient(api_mod.app)

    res = client.post(
        "/transcribe",
        files={"file": ("clip.webm", b"webm-audio-bytes", "audio/webm")},
    )
    assert res.status_code == 200
    assert res.json() == {"text": "show me client/attention.py"}

    assert calls[0]["_init"]["base_url"] == "https://api.groq.com/openai/v1"
    assert calls[0]["_init"]["api_key"] == "test-groq-key"
    assert calls[0]["_init"]["timeout"] == 30
    assert calls[0]["_init"]["max_retries"] == 0
    assert calls[1]["model"] == "whisper-large-v3"
    assert calls[1]["language"] == "en"
    assert calls[1]["temperature"] == 0
    assert "prompt" not in calls[1]
    assert calls[1]["file"][1] == b"webm-audio-bytes"

    calls.clear()
    monkeypatch.setenv("GROQ_WHISPER_MODEL", "whisper-large-v3-turbo")
    res2 = client.post(
        "/transcribe",
        files={"file": ("clip.webm", b"more-audio", "video/webm")},
        data={"language": "fr"},
    )
    assert res2.status_code == 200
    assert calls[1]["model"] == "whisper-large-v3-turbo"
    assert calls[1]["language"] == "fr"
    assert calls[1]["temperature"] == 0
    assert "prompt" not in calls[1]


@pytest.mark.parametrize(
    "hallucination",
    ["Thank you.", "thanks for watching!", "You.", "  Bye...  "],
)
def test_transcribe_filters_silence_hallucinations(monkeypatch, api_mod, hallucination):
    monkeypatch.setenv("GROQ_API_KEY", "test-groq-key")
    _install_fake_openai(
        monkeypatch,
        api_mod,
        lambda _kw: types.SimpleNamespace(text=hallucination),
    )
    client = TestClient(api_mod.app)

    res = client.post(
        "/transcribe",
        files={"file": ("clip.webm", b"audio-bytes", "audio/webm")},
    )
    assert res.status_code == 200
    assert res.json() == {"text": ""}


def test_transcribe_keeps_real_sentences_with_thank_you(monkeypatch, api_mod):
    monkeypatch.setenv("GROQ_API_KEY", "test-groq-key")
    _install_fake_openai(
        monkeypatch,
        api_mod,
        lambda _kw: types.SimpleNamespace(text="Thank you, explain client.py"),
    )
    client = TestClient(api_mod.app)

    res = client.post(
        "/transcribe",
        files={"file": ("clip.webm", b"audio-bytes", "audio/webm")},
    )
    assert res.status_code == 200
    assert res.json() == {"text": "Thank you, explain client.py"}


def test_transcribe_missing_key_returns_503(monkeypatch, api_mod):
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    client = TestClient(api_mod.app)

    res = client.post(
        "/transcribe",
        files={"file": ("clip.webm", b"audio-bytes", "audio/webm")},
    )
    assert res.status_code == 503
    assert res.json() == {"detail": "Voice transcription is not configured"}


def test_transcribe_empty_file_returns_400(monkeypatch, api_mod):
    monkeypatch.setenv("GROQ_API_KEY", "test-groq-key")
    client = TestClient(api_mod.app)

    res = client.post(
        "/transcribe",
        files={"file": ("empty.webm", b"", "audio/webm")},
    )
    assert res.status_code == 400
    assert "empty" in res.json()["detail"].lower()


def test_transcribe_oversized_file_returns_400(monkeypatch, api_mod):
    monkeypatch.setenv("GROQ_API_KEY", "test-groq-key")
    client = TestClient(api_mod.app)
    too_big = b"a" * (10 * 1024 * 1024 + 1)

    res = client.post(
        "/transcribe",
        files={"file": ("big.webm", too_big, "audio/webm")},
    )
    assert res.status_code == 400
    assert "10 mb" in res.json()["detail"].lower() or "large" in res.json()["detail"].lower()


def test_transcribe_wrong_content_type_returns_400(monkeypatch, api_mod):
    monkeypatch.setenv("GROQ_API_KEY", "test-groq-key")
    client = TestClient(api_mod.app)

    res = client.post(
        "/transcribe",
        files={"file": ("notes.txt", b"hello world", "text/plain")},
    )
    assert res.status_code == 400
    assert "audio" in res.json()["detail"].lower()


def test_transcribe_quota_error_returns_429_and_other_error_returns_502(monkeypatch, api_mod):
    monkeypatch.setenv("GROQ_API_KEY", "test-groq-key")
    client = TestClient(api_mod.app)

    def raise_quota(_kw):
        raise RuntimeError("429 Rate limit exceeded for whisper")

    _install_fake_openai(monkeypatch, api_mod, raise_quota)
    res = client.post(
        "/transcribe",
        files={"file": ("clip.webm", b"audio-bytes", "audio/webm")},
    )
    assert res.status_code == 429
    assert res.json()["detail"] == ratelimit.quota_message()

    def raise_other(_kw):
        raise RuntimeError("secret upstream stack trace details")

    _install_fake_openai(monkeypatch, api_mod, raise_other)
    res2 = client.post(
        "/transcribe",
        files={"file": ("clip.webm", b"audio-bytes", "audio/webm")},
    )
    assert res2.status_code == 502
    assert "secret upstream" not in res2.json()["detail"]


def test_transcribe_rate_limit_enforced_and_switchable_off(monkeypatch, api_mod):
    monkeypatch.setenv("GROQ_API_KEY", "test-groq-key")
    _install_fake_openai(monkeypatch, api_mod, lambda _kw: types.SimpleNamespace(text="ok"))
    client = TestClient(api_mod.app)

    assert ratelimit.LIMITS["voice"] == (15, 60)
    for _ in range(15):
        r = client.post("/transcribe", files={"file": ("clip.webm", b"audio", "audio/webm")})
        assert r.status_code == 200

    blocked = client.post("/transcribe", files={"file": ("clip.webm", b"audio", "audio/webm")})
    assert blocked.status_code == 429
    assert int(blocked.headers["Retry-After"]) >= 1

    monkeypatch.setenv("RATE_LIMIT", "off")
    allowed = client.post("/transcribe", files={"file": ("clip.webm", b"audio", "audio/webm")})
    assert allowed.status_code == 200


def test_transcribe_never_writes_audio_to_disk(monkeypatch, api_mod, tmp_path):
    monkeypatch.setenv("GROQ_API_KEY", "test-groq-key")
    _install_fake_openai(monkeypatch, api_mod, lambda _kw: types.SimpleNamespace(text="hello"))

    writes = []
    real_open = builtins.open

    def spy_open(file, mode="r", *args, **kwargs):
        if any(flag in mode for flag in ("w", "a", "x", "+")):
            writes.append(str(file))
        return real_open(file, mode, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", spy_open)
    monkeypatch.setattr(
        pathlib.Path,
        "write_bytes",
        lambda self, data: writes.append(str(self)),
    )
    monkeypatch.setattr(
        tempfile,
        "NamedTemporaryFile",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("NamedTemporaryFile should not be called")),
    )

    before_tmp = set(os.listdir(tempfile.gettempdir()))
    client = TestClient(api_mod.app)
    res = client.post(
        "/transcribe",
        files={"file": ("clip.webm", io.BytesIO(b"x" * 2048), "audio/webm")},
    )
    after_tmp = set(os.listdir(tempfile.gettempdir()))

    assert res.status_code == 200
    assert writes == []
    assert after_tmp == before_tmp
