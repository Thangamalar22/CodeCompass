"""Saved conversations, kept on the server (SQLite file chats.db) and tied to a person, not to a browser.

Owner = the signed-in GitHub account, or a random visitor id kept in a cookie for guests.
Each repository has a list of conversations (like a chat app's sidebar): create, open, rename, delete.
"""
import json
import secrets
import sqlite3
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel

import github_auth
import ratelimit

DB = Path(__file__).resolve().parent / "chats.db"
VISITOR = "cc_visitor"
MAX_MESSAGES = 200
MAX_BYTES = 400_000
router = APIRouter(dependencies=[Depends(ratelimit.limiter("chat"))])


def _db():
    con = sqlite3.connect(DB, timeout=10)
    con.row_factory = sqlite3.Row
    con.execute("""CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, repo TEXT NOT NULL, title TEXT NOT NULL,
        messages TEXT NOT NULL DEFAULT '[]', updated REAL NOT NULL)""")
    con.execute("CREATE INDEX IF NOT EXISTS chats_owner ON chats(owner, repo, updated)")
    return con


def owner_of(request: Request, response: Response):
    """Signed-in account, else a guest id from a cookie (created on first use)."""
    github_auth.bind(request)
    login = github_auth.login()
    if login:
        return "gh:" + login
    vid = request.cookies.get(VISITOR)
    if not vid or len(vid) < 20:
        vid = secrets.token_urlsafe(24)
        response.set_cookie(VISITOR, vid, max_age=365 * 24 * 3600, httponly=True, samesite="lax",
                            secure=github_auth.frontend_url().startswith("https"))
    return "guest:" + vid[:40]


def _title(messages):
    for m in messages:
        q = (m.get("q") or m.get("question") or "").strip()
        if q:
            return q[:60]
    return "New chat"


class NewChat(BaseModel):
    repo: str


class SaveChat(BaseModel):
    messages: list[dict]
    title: str | None = None


def _row(con, chat_id, owner):
    row = con.execute("SELECT * FROM chats WHERE id=? AND owner=?", (chat_id, owner)).fetchone()
    if not row:
        raise HTTPException(404, "Chat not found.")
    return row


@router.get("/chats")
def list_chats(repo: str, request: Request, response: Response):
    owner = owner_of(request, response)
    with _db() as con:
        rows = con.execute("SELECT id,title,updated FROM chats WHERE owner=? AND repo=? ORDER BY updated DESC LIMIT 100",
                           (owner, repo)).fetchall()
    return [{"id": r["id"], "title": r["title"], "updated": r["updated"]} for r in rows]


@router.post("/chats")
def new_chat(req: NewChat, request: Request, response: Response):
    owner = owner_of(request, response)
    cid = uuid.uuid4().hex
    with _db() as con:
        con.execute("INSERT INTO chats VALUES (?,?,?,?,?,?)", (cid, owner, req.repo, "New chat", "[]", time.time()))
    return {"id": cid, "title": "New chat", "messages": []}


@router.get("/chats/{chat_id}")
def get_chat(chat_id: str, request: Request, response: Response):
    owner = owner_of(request, response)
    with _db() as con:
        r = _row(con, chat_id, owner)
    return {"id": r["id"], "repo": r["repo"], "title": r["title"], "messages": json.loads(r["messages"])}


@router.put("/chats/{chat_id}")
def save_chat(chat_id: str, req: SaveChat, request: Request, response: Response):
    owner = owner_of(request, response)
    messages = req.messages[-MAX_MESSAGES:]
    blob = json.dumps(messages)
    if len(blob) > MAX_BYTES:
        raise HTTPException(413, "This chat is too long to save. Start a new chat.")
    with _db() as con:
        r = _row(con, chat_id, owner)
        title = (req.title or "").strip()[:80] or (r["title"] if r["title"] != "New chat" else _title(messages))
        con.execute("UPDATE chats SET messages=?, title=?, updated=? WHERE id=?", (blob, title, time.time(), chat_id))
    return {"ok": True, "title": title}


@router.delete("/chats/{chat_id}")
def delete_chat(chat_id: str, request: Request, response: Response):
    owner = owner_of(request, response)
    with _db() as con:
        _row(con, chat_id, owner)
        con.execute("DELETE FROM chats WHERE id=?", (chat_id,))
    return {"ok": True}
