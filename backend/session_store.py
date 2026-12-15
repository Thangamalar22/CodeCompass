"""Keeps GitHub sign-in sessions across backend restarts.

The GitHub token is encrypted before it is written to disk. The key comes only from the terminal
environment (SESSION_KEY), never from a file or from chat. Without SESSION_KEY nothing is written
and sessions live in memory only, exactly as before.

Make a key once:  python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
Then, in the backend terminal:  $env:SESSION_KEY="<that value>"   (PowerShell)   or   export SESSION_KEY=...
"""
import json
import os
import time
from pathlib import Path

try:
    from cryptography.fernet import Fernet, InvalidToken
except ImportError:                      # cryptography not installed: behave as "no key"
    Fernet = None
    InvalidToken = Exception

FILE = Path(__file__).resolve().parent / "sessions.enc.json"
KEY_FILE = Path(__file__).resolve().parent / ".session_key"


def _load_or_create_key():
    env_key = os.environ.get("SESSION_KEY", "").strip()
    if env_key:
        return env_key
    if KEY_FILE.exists():
        try:
            return KEY_FILE.read_text(encoding="utf-8").strip()
        except OSError:
            return ""
    key = Fernet.generate_key().decode()
    try:
        KEY_FILE.write_text(key, encoding="utf-8")
        try:
            os.chmod(KEY_FILE, 0o600)
        except OSError:
            pass
    except OSError:
        return ""
    return key


def _fernet():
    if Fernet is None:
        return None
    key = _load_or_create_key()
    if not key:
        return None
    try:
        return Fernet(key.encode())
    except ValueError:                   # not a valid key: do not crash the server, just do not persist
        return None


def enabled():
    return _fernet() is not None


def load():
    """Return {session id: session} for sessions that are still valid. Anything unreadable is dropped."""
    if not FILE.exists():
        return {}
    f = _fernet()
    if not f:
        return {}
    try:
        rows = json.loads(FILE.read_text())
    except (OSError, ValueError):
        return {}
    out, now = {}, time.time()
    for sid, row in rows.items():
        try:
            s = json.loads(f.decrypt(row.encode()).decode())
        except (InvalidToken, ValueError, AttributeError):
            continue
        if s.get("expires", 0) > now:
            out[sid] = s
    return out


def save(sessions):
    """Write every live session, encrypted. Called after a sign-in or sign-out."""
    f = _fernet()
    if not f:
        return
    now = time.time()
    rows = {sid: f.encrypt(json.dumps(s).encode()).decode() for sid, s in sessions.items() if s["expires"] > now}
    tmp = FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(rows))
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    tmp.replace(FILE)
