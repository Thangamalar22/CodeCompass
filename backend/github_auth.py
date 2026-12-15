"""Sign in with GitHub (OAuth). The user's token stays on the server, in memory, and is never sent to the
browser: the browser only holds an HttpOnly session cookie. Needs GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET
in the backend terminal (never in a file)."""
import base64
import json
import os
import re
import secrets
import time
import urllib.parse
from contextvars import ContextVar
from pathlib import Path
from urllib.request import Request as UrlRequest, urlopen

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse

import session_store

COOKIE = "cc_session"
SESSION_SECONDS = 30 * 24 * 3600
PRIVATE_FILE = Path(__file__).resolve().parent / "private_repos.json"
router = APIRouter()
SESSIONS = session_store.load()   # session id -> {token, login, avatar, expires}; survives restarts when SESSION_KEY is set
STATES = {}            # oauth state -> expiry
_current = ContextVar("gh_session", default=None)


def frontend_url():
    return os.environ.get("FRONTEND_URL", "http://localhost:5173")


def backend_url():
    return os.environ.get("BACKEND_URL", "http://localhost:8000")


def configured():
    return bool(os.environ.get("GITHUB_CLIENT_ID") and os.environ.get("GITHUB_CLIENT_SECRET"))


def _call(method, url, token=None, data=None):
    """One HTTP call, JSON in and out. Tests replace this function."""
    headers = {"Accept": "application/json", "User-Agent": "codecompass", "Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = UrlRequest(url, method=method, headers=headers, data=json.dumps(data).encode() if data is not None else None)
    with urlopen(req, timeout=20) as res:
        return json.load(res)


# ---- who is asking ---------------------------------------------------------------------------------

def bind(request: Request):
    """Call at the start of an endpoint: remembers this request's GitHub session for token() and login()."""
    s = SESSIONS.get(request.cookies.get(COOKIE, ""))
    if s and s["expires"] < time.time():
        s = None
    _current.set(s)
    return s


def token():
    s = _current.get()
    return s["token"] if s else None


def login():
    s = _current.get()
    return s["login"] if s else None


# ---- private repositories belong to the person who indexed them ---------------------------------------

def _private():
    try:
        return json.loads(PRIVATE_FILE.read_text())
    except (OSError, ValueError):
        return {}


def register_repo(url, name, tok=None, owner_login=None):
    """After a clone with a token: if the repository is private, remember who may use it."""
    tok = tok if tok is not None else token()
    owner_login = owner_login if owner_login is not None else login()
    m = re.match(r"https://github\.com/([\w-]+)/([\w.-]+?)(?:\.git)?/?$", url.strip())
    if not tok or not m:
        return
    try:
        info = _call("GET", f"https://api.github.com/repos/{m.group(1)}/{m.group(2)}", tok)
    except Exception:
        return
    if info.get("private"):
        owners = _private()
        owners[name] = owner_login
        PRIVATE_FILE.write_text(json.dumps(owners, indent=1))


def check_access(repo):
    owner = _private().get(repo)
    if owner and owner != login():
        raise HTTPException(403, "This is a private repository. Sign in with the GitHub account that has access to it.")


# ---- routes -----------------------------------------------------------------------------------------

@router.get("/auth/login")
def auth_login():
    if not configured():
        raise HTTPException(503, "GitHub sign-in is not set up. Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET.")
    state = secrets.token_urlsafe(24)
    STATES[state] = time.time() + 600
    q = urllib.parse.urlencode({"client_id": os.environ["GITHUB_CLIENT_ID"], "scope": "repo", "state": state,
                                "prompt": "select_account",        # always let the person choose the GitHub account
                                "redirect_uri": backend_url() + "/auth/callback"})
    return RedirectResponse("https://github.com/login/oauth/authorize?" + q)


@router.get("/auth/callback")
def auth_callback(code: str = "", state: str = ""):
    fail = RedirectResponse(frontend_url() + "?auth=failed")
    for k, v in list(STATES.items()):
        if v < time.time():
            STATES.pop(k, None)
    if not code or STATES.pop(state, 0) < time.time():
        return fail
    try:
        tok = _call("POST", "https://github.com/login/oauth/access_token", data={
            "client_id": os.environ["GITHUB_CLIENT_ID"], "client_secret": os.environ["GITHUB_CLIENT_SECRET"],
            "code": code, "redirect_uri": backend_url() + "/auth/callback"}).get("access_token")
        if not tok:
            return fail
        user = _call("GET", "https://api.github.com/user", tok)
    except Exception:
        return fail
    sid = secrets.token_urlsafe(32)
    SESSIONS[sid] = {"token": tok, "login": user["login"], "avatar": user.get("avatar_url", ""),
                     "expires": time.time() + SESSION_SECONDS}
    session_store.save(SESSIONS)
    res = RedirectResponse(frontend_url())
    res.set_cookie(COOKIE, sid, max_age=SESSION_SECONDS, httponly=True, samesite="lax",
                   secure=frontend_url().startswith("https"))
    return res


@router.get("/auth/me")
def auth_me(request: Request):
    s = bind(request)
    return {"configured": configured(), "logged_in": bool(s), "login": s["login"] if s else None,
            "avatar": s["avatar"] if s else None}


def _revoke(tok):
    """Best effort: tell GitHub this token is no longer wanted, so it stops working at once."""
    try:
        cid, secret = os.environ["GITHUB_CLIENT_ID"], os.environ["GITHUB_CLIENT_SECRET"]
        basic = base64.b64encode(f"{cid}:{secret}".encode()).decode()
        req = UrlRequest(f"https://api.github.com/applications/{cid}/token", method="DELETE",
                         data=json.dumps({"access_token": tok}).encode(),
                         headers={"Authorization": f"Basic {basic}", "Accept": "application/vnd.github+json",
                                  "User-Agent": "codecompass", "Content-Type": "application/json"})
        urlopen(req, timeout=10).close()
    except Exception:
        pass


@router.post("/auth/logout")
def auth_logout(request: Request):
    s = SESSIONS.pop(request.cookies.get(COOKIE, ""), None)
    if s:
        _revoke(s["token"])
        session_store.save(SESSIONS)
    res = JSONResponse({"ok": True})
    res.delete_cookie(COOKIE, samesite="lax")
    return res


@router.get("/auth/repos")
def auth_repos(request: Request):
    if not bind(request):
        raise HTTPException(401, "Sign in with GitHub first.")
    try:
        rows = _call("GET", "https://api.github.com/user/repos?per_page=40&sort=pushed&affiliation=owner,collaborator", token())
    except Exception as e:
        raise HTTPException(502, f"GitHub did not answer: {e}")
    return [{"full_name": r["full_name"], "private": r["private"], "url": r["html_url"]} for r in rows]
