"""Simple per-visitor rate limit, plus a plain-language message when every model is out of quota.

Visitors are told apart by their sign-in cookie, or by IP address when they are not signed in.
Limits are per minute and per kind of request, so a busy scan poll never blocks a question.
"""
import os
import re
import time
from collections import defaultdict, deque

from fastapi import HTTPException, Request

LIMITS = {                      # kind -> (requests, seconds)
    "ask": (20, 60),
    "index": (5, 60),
    "scan": (6, 60),            # starting scans and one-off suggestions
    "write": (10, 60),          # approving a change, drafting docs
    "chat": (120, 60),          # saving and loading conversations
    "voice": (15, 60),          # voice transcription requests
}
_hits = defaultdict(deque)


def _enabled():
    return os.environ.get("RATE_LIMIT", "on").lower() != "off"


def who(request: Request):
    sid = request.cookies.get("cc_session")
    if sid:
        return "s:" + sid[:16]
    return "ip:" + (request.client.host if request.client else "unknown")


def check(request: Request, kind: str, now=None):
    """Raise 429 (with Retry-After) if this visitor has used up the limit for this kind of request."""
    if not _enabled():
        return
    limit, window = LIMITS[kind]
    now = time.time() if now is None else now
    q = _hits[(who(request), kind)]
    while q and q[0] <= now - window:
        q.popleft()
    if len(q) >= limit:
        wait = max(1, int(q[0] + window - now) + 1)
        raise HTTPException(429, f"You are sending requests too fast. Please wait {wait} seconds and try again.",
                            headers={"Retry-After": str(wait)})
    q.append(now)


def limiter(kind):
    """FastAPI dependency: Depends(limiter("ask"))."""
    def dep(request: Request):
        check(request, kind)
    return dep


QUOTA_WORDS = re.compile(r"quota|rate.?limit|resource_exhausted|\b429\b|too many requests|exceeded", re.I)


def is_quota_error(exc):
    return bool(QUOTA_WORDS.search(f"{type(exc).__name__} {exc}"))


def quota_message():
    return ("Every online model has reached its free usage limit right now, and the local model did not answer. "
            "Wait a minute and try again, or start Ollama so the local model can reply.")


def reset():
    _hits.clear()
