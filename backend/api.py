from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
import inspect
import json
import os
import psycopg
import re
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from urllib.error import URLError

from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from openai import OpenAI
from pydantic import BaseModel

from ask import ask
from store import is_stored, list_repos, load_cached_repo, load_repo, store
import clone as clone_mod
from clone import clone, head_commit, origin_url
import parse as parse_mod
from parse import parse_file, supported_files
import github_auth
import ratelimit
import chats
import pr_agent

_ORIG_CHECK_REMOTE = getattr(clone_mod, "check_remote", None)
_ORIG_CLONE = clone
_ORIG_SUPPORTED_FILES = supported_files
check_remote = _ORIG_CHECK_REMOTE


class IndexingCancelled(Exception):
    """Raised when an indexing job is cancelled before entering save."""


def _is_cancelled_exc(exc: Exception) -> bool:
    return isinstance(exc, IndexingCancelled) or type(exc).__name__ == "IndexingCancelled"


def _call_with_supported_kwargs(fn, *args, **kwargs):
    try:
        params = inspect.signature(fn).parameters
        accepts_kwargs = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
        filtered = kwargs if accepts_kwargs else {k: v for k, v in kwargs.items() if k in params}
    except (TypeError, ValueError):
        filtered = {}
    return fn(*args, **filtered)

URL = re.compile(r"https://github\.com/[\w-]+/[\w.-]*[\w-][\w.-]*/?")
NAME = re.compile(r"[\w.-]+")
HEADING = re.compile(r"#{1,4}\s+\S")
PIECE_CHARS = 1500   # biggest README piece, keeps embeddings accurate
REPO_URLS_FILE = Path(__file__).resolve().parent / "repo_urls.json"


def _repo_urls():
    try:
        return json.loads(REPO_URLS_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _repo_url(name: str):
    url = _repo_urls().get(name)
    if url:
        return url
    url = origin_url(name)
    if url and URL.fullmatch(url):
        _save_repo_url(name, url)
        return url
    return None


def _save_repo_url(name: str, url: str):
    urls = _repo_urls()
    if urls.get(name) == url:
        return
    urls[name] = url
    try:
        REPO_URLS_FILE.write_text(json.dumps(urls, indent=1), encoding="utf-8")
    except OSError:
        pass


def third_party_imports(repo, files):
    """Top-level modules imported by the repo's Python files, minus stdlib and the repo's own modules."""
    local = {p.stem for p in repo.rglob("*.py")} | {p.name for p in repo.iterdir() if p.is_dir()}
    found = set()
    for f in files:
        text = f.read_text(encoding="utf-8", errors="replace")
        for m in re.finditer(r"^\s*(?:from\s+([\w]+)[\w.]*\s+import|import\s+([\w]+))", text, re.M):
            found.add(m.group(1) or m.group(2))
    return sorted(n for n in found if n not in sys.stdlib_module_names and n not in local and n != "__future__")


def readme_chunks(text):
    """One 'doc' chunk per README section, so 'features' or 'install' questions
    match the right section. '#' lines inside code blocks are not headings."""
    lines = text.splitlines()
    chunks = []
    state = {"title": "Overview", "start": 1}

    def emit(piece, p_start):
        code = "\n".join(piece).strip()
        if len(code) < 40:
            return
        part = "" if p_start == state["start"] else " (cont.)"
        chunks.append({"path": "README.md", "symbol": f"README: {state['title']}{part}", "kind": "doc",
                       "start_line": p_start, "end_line": p_start + len(piece) - 1, "code": code})

    def flush(section_lines):
        piece, size, p_start = [], 0, state["start"]
        for off, line in enumerate(section_lines):
            if size + len(line) > PIECE_CHARS and piece:
                emit(piece, p_start)
                piece, size, p_start = [], 0, state["start"] + off
            piece.append(line)
            size += len(line) + 1
        emit(piece, p_start)

    current, in_fence = [], False
    for i, line in enumerate(lines, 1):
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
        elif not in_fence and HEADING.match(line):
            flush(current)
            current, state["start"], state["title"] = [line], i, line.lstrip("# ").strip()
            continue
        current.append(line)
    flush(current)
    return chunks


def files_chunk(files, repo, chunks):
    """One chunk listing every indexed file and what it defines."""
    names = {}
    for c in chunks:
        if c["kind"] in ("function", "class"):
            name = c["symbol"].split(" (part")[0]
            names.setdefault(c["path"], [])
            if name not in names[c["path"]]:
                names[c["path"]].append(name)
    lines = [f"The repository has {len(files)} indexed files:"]
    for f in sorted(files):
        rel = f.relative_to(repo).as_posix()
        found = names.get(rel, [])
        if found:
            more = f" and {len(found) - 8} more" if len(found) > 8 else ""
            lines.append(f"- {rel}: {', '.join(found[:8])}{more}")
        else:
            lines.append(f"- {rel}: top-level / doc / config")
    return {"path": "(files)", "symbol": "files", "kind": "files", "start_line": 1,
            "end_line": len(lines), "code": "\n".join(lines)}


def _emit_pieces(rel: str, label: str, line_items: list[tuple[int, str]], out: list[dict]):
    """Split a list of (line_number, line_text) pairs into PIECE_CHARS-sized module chunks."""
    pieces, cur, size, start = [], [], 0, line_items[0][0]
    for ln, line in line_items:
        if size + len(line) > PIECE_CHARS and cur:
            pieces.append((start, cur))
            cur, size, start = [], 0, ln
        cur.append(line)
        size += len(line) + 1
    if cur:
        pieces.append((start, cur))
    for n, (s, part) in enumerate(pieces[:8], 1):          # at most 8 pieces per span
        name = label + (f" (part {n})" if len(pieces) > 1 else "")
        out.append({"path": rel, "symbol": name, "kind": "module", "start_line": s,
                    "end_line": s + len(part) - 1, "code": "\n".join(part)})


def module_chunks(files, repo, chunks):
    """Module chunks for script-level files and top-level imports/setup in files with functions or classes."""
    by_path = {}
    for c in chunks:
        if c["kind"] in ("function", "class"):
            by_path.setdefault(c["path"], []).append((c["start_line"], c["end_line"]))

    out = []
    for f in sorted(files):
        rel = f.relative_to(repo).as_posix()
        if rel not in by_path:
            continue
        lines = f.read_text(encoding="utf-8", errors="replace").splitlines()
        if not any(l.strip() for l in lines):
            continue

        covered = set()
        for s, e in by_path[rel]:
            covered.update(range(s, e + 1))

        spans, span = [], []
        for idx, line in enumerate(lines, 1):
            if idx not in covered:
                span.append((idx, line))
            elif span:
                spans.append(span)
                span = []
        if span:
            spans.append(span)

        part_idx = 0
        for raw in spans:
            while raw and not raw[0][1].strip():
                raw.pop(0)
            while raw and not raw[-1][1].strip():
                raw.pop()
            code_lines = [l for _, l in raw if l.strip() and not l.lstrip().startswith("#")]
            if len(code_lines) < 2 and sum(len(l.strip()) for l in code_lines) < 40:
                continue
            part_idx += 1
            suffix = " (top-level)" if part_idx == 1 else f" (top-level {part_idx})"
            _emit_pieces(rel, rel.rsplit("/", 1)[-1] + suffix, raw, out)
    return out


app = FastAPI()
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173"],
    allow_methods=["GET", "POST", "PUT", "DELETE"],
    allow_headers=["Content-Type"],
    allow_credentials=True,          # the browser sends the GitHub session cookie
)
app.include_router(github_auth.router)
app.include_router(chats.router)


class RepoRequest(BaseModel):
    url: str


class AskRequest(BaseModel):
    repo: str
    question: str
    last: list[dict] = []   
    history: list[dict] = [] # NEW: For follow-up questions


class PrSuggestRequest(BaseModel):
    repo: str
    skip: int = 0           # "Suggest another" sends 1, 2, 3...
    kind: str = "docs"      # "docs" or "fix"


class ScanStartRequest(BaseModel):
    repo: str
    kind: str = "fix"       # "fix" (bug review) or "docs" (write doc comments)


class PrApproveRequest(BaseModel):
    id: str
    url: str = ""


class DocRequest(BaseModel):
    repo: str
    question: str


INDEX_JOB_TTL = 600
INDEX_JOBS = {}
INDEX_JOBS_LOCK = threading.Lock()
INDEX_EXECUTOR = ThreadPoolExecutor(max_workers=4)


def _prune_index_jobs():
    cutoff = time.time() - INDEX_JOB_TTL
    with INDEX_JOBS_LOCK:
        stale = [jid for jid, job in INDEX_JOBS.items() if job["ended"] and job["ended"] < cutoff]
        for jid in stale:
            INDEX_JOBS.pop(jid, None)


def _index_owner(request: Request, response: Response | None = None):
    github_auth.bind(request)
    login = github_auth.login()
    if login:
        return "gh:" + login
    if response is not None:
        return chats.owner_of(request, response)
    vid = request.cookies.get(chats.VISITOR)
    if vid and len(vid) >= 20:
        return "guest:" + vid[:40]
    return None


def index_pipeline(url: str, token: str | None = None, stage_cb=None, cancelled=None):
    """Run the 5-stage repository indexing pipeline with optional progress and cancellation hooks."""
    stage_cb = stage_cb or (lambda _stage: None)
    cancelled = cancelled or (lambda: False)

    def _check_cancelled():
        if cancelled():
            raise IndexingCancelled()

    url = (url or "").strip()
    _check_cancelled()
    stage_cb("check")
    if not URL.fullmatch(url):
        raise HTTPException(400, "Enter a URL like https://github.com/owner/repo")

    check_fn = check_remote if check_remote is not _ORIG_CHECK_REMOTE else getattr(clone_mod, "check_remote", None)
    if check_fn is not None and (clone is _ORIG_CLONE or check_remote is not _ORIG_CHECK_REMOTE):
        try:
            _call_with_supported_kwargs(check_fn, url, token, cancelled=cancelled)
        except Exception as exc:
            if _is_cancelled_exc(exc):
                raise
            raise HTTPException(
                400,
                "Repository not found, or you do not have access. Check the URL (private repositories need GitHub sign-in).",
            )

    _check_cancelled()
    stage_cb("clone")
    try:
        repo = _call_with_supported_kwargs(clone, url, token, cancelled=cancelled)
    except subprocess.TimeoutExpired:
        raise HTTPException(504, "Cloning timed out after 300 seconds.")
    except subprocess.CalledProcessError:
        raise HTTPException(
            400,
            "Could not clone. Is the repository public? For a private repository, "
            "sign in with GitHub first." if not token else
            "Could not clone. Check the URL, and that your GitHub account can read this repository.",
        )
    except Exception as exc:
        if _is_cancelled_exc(exc):
            raise
        raise
    _call_with_supported_kwargs(github_auth.register_repo, url, repo.name, tok=token, owner_login=github_auth.login())

    _check_cancelled()
    stage_cb("parse")
    commit_sha = head_commit(repo)
    try:
        cached = load_cached_repo(repo.name, commit_sha)
        if cached is not None:
            _check_cancelled()
            _save_repo_url(repo.name, url)
            if isinstance(cached, dict):
                cached["commit"] = commit_sha[:7] if commit_sha else None
                cached["cached"] = True
                cached.setdefault("embedded", 0)
                cached.setdefault("reused", len(cached.get("chunks") or []))
                cached.setdefault("skipped", 0)
                cached.setdefault("skipped_examples", [])
            return cached
    except psycopg.OperationalError:
        raise HTTPException(503, "Could not reach the database. Is the Docker container running?")

    scan_fn = getattr(parse_mod, "scan_files", None)
    if supported_files is _ORIG_SUPPORTED_FILES and callable(scan_fn):
        files, skipped_count, skipped_examples = scan_fn(repo)
    else:
        files = list(supported_files(repo))
        skipped_count = 0
        skipped_examples = []
    py_files = [f for f in files if f.suffix.lower() == ".py"]
    special_root = {"README.md", "requirements.txt", "pyproject.toml", "package.json"}
    chunks = []
    for f in files:
        _check_cancelled()
        if f.relative_to(repo).as_posix() not in special_root:
            chunks.extend(parse_file(f, repo))
    chunks.append(files_chunk(files, repo, chunks))   # list of every file, for "which files" questions
    chunks.extend(module_chunks(files, repo, chunks))  # top-level imports/setup in files with functions or classes

    # README (split by section), dependency files and an imports summary
    readme = repo / "README.md"
    if readme.is_file() and not readme.is_symlink():
        chunks.extend(readme_chunks(readme.read_text(encoding="utf-8", errors="replace")[:12000]))

    for name in ("requirements.txt", "pyproject.toml", "package.json"):
        doc = repo / name
        if doc.is_file() and not doc.is_symlink():
            text = doc.read_text(encoding="utf-8", errors="replace")[:3000]
            if text.strip():
                chunks.append({"path": name, "symbol": name.rsplit(".", 1)[0], "kind": "deps",
                               "start_line": 1, "end_line": len(text.splitlines()), "code": text})

    libs = third_party_imports(repo, py_files)
    if libs:
        chunks.append({"path": "(imports)", "symbol": "imports", "kind": "imports", "start_line": 1,
                       "end_line": 1, "code": "Third-party libraries imported: " + ", ".join(libs) + "."})

    _check_cancelled()
    stage_cb("embed")
    save_started = False

    def _stage_proxy(update):
        nonlocal save_started
        name = update.get("stage", "embed") if isinstance(update, dict) else update
        if name == "save":
            save_started = True
        stage_cb(update)

    try:
        store_res = _call_with_supported_kwargs(
            store,
            repo.name,
            chunks,
            commit_sha=commit_sha,
            file_count=len(files),
            cancelled=cancelled,
            stage_cb=_stage_proxy,
        )
    except (URLError, TimeoutError):
        raise HTTPException(503, "Could not reach Ollama to create embeddings. Is it running?")
    except psycopg.OperationalError:
        raise HTTPException(503, "Could not reach the database. Is the Docker container running?")
    except Exception as exc:
        if _is_cancelled_exc(exc):
            raise
        raise
    if isinstance(store_res, dict):
        embedded = int(store_res.get("embedded", 0))
        reused = int(store_res.get("reused", 0))
    else:
        embedded = int(store_res or 0)
        reused = 0
    if not save_started:
        _stage_proxy("save")
    _save_repo_url(repo.name, url)
    return {
        "repo": repo.name,
        "files": len(files),
        "chunks": chunks,
        "embedded": embedded,
        "reused": reused,
        "skipped": skipped_count,
        "skipped_examples": skipped_examples,
        "cached": embedded == 0,
        "commit": commit_sha[:7] if commit_sha else None,
    }


@app.post("/index", dependencies=[Depends(ratelimit.limiter("index"))])
def index_repo(req: RepoRequest, request: Request):
    github_auth.bind(request)
    return index_pipeline(req.url.strip(), github_auth.token(), lambda _s: None, lambda: False)


@app.post("/index/start", dependencies=[Depends(ratelimit.limiter("index"))])
def index_start(req: RepoRequest, request: Request, response: Response):
    _prune_index_jobs()
    owner = _index_owner(request, response)
    url = req.url.strip()
    if not URL.fullmatch(url):
        raise HTTPException(400, "Enter a URL like https://github.com/owner/repo")
    tok = github_auth.token()

    with INDEX_JOBS_LOCK:
        for existing in INDEX_JOBS.values():
            if existing["url"] == url and existing["owner"] == owner and existing["status"] == "running":
                return {"job_id": existing["id"]}
        job = {
            "id": uuid.uuid4().hex[:16],
            "url": url,
            "owner": owner,
            "status": "running",
            "stage": "check",
            "embed_done": 0,
            "embed_total": 0,
            "message": "",
            "result": None,
            "cancel": False,
            "started": time.time(),
            "ended": None,
        }
        INDEX_JOBS[job["id"]] = job

    ctx = copy_context()

    def stage_cb(update):
        with INDEX_JOBS_LOCK:
            if isinstance(update, dict):
                job["stage"] = update.get("stage", "embed")
                if "done" in update:
                    job["embed_done"] = int(update["done"])
                if "total" in update:
                    job["embed_total"] = int(update["total"])
            else:
                job["stage"] = update

    def cancelled():
        with INDEX_JOBS_LOCK:
            return job["cancel"] and job["stage"] != "save"

    def run():
        try:
            result = index_pipeline(url, tok, stage_cb, cancelled)
            with INDEX_JOBS_LOCK:
                job["result"] = result
                job["status"] = "done"
        except Exception as exc:
            with INDEX_JOBS_LOCK:
                if _is_cancelled_exc(exc):
                    job["status"] = "cancelled"
                    job["message"] = "Indexing stopped. Nothing was saved."
                elif isinstance(exc, HTTPException):
                    job["status"] = "error"
                    job["message"] = str(exc.detail)
                else:
                    job["status"] = "error"
                    job["message"] = str(exc) or "Indexing failed."
        finally:
            with INDEX_JOBS_LOCK:
                job["ended"] = time.time()

    INDEX_EXECUTOR.submit(ctx.run, run)
    return {"job_id": job["id"]}


@app.get("/index/{job_id}")
def index_poll(job_id: str, request: Request):
    _prune_index_jobs()
    owner = _index_owner(request)
    with INDEX_JOBS_LOCK:
        job = INDEX_JOBS.get(job_id)
        if not job or job["owner"] != owner:
            raise HTTPException(404, "Indexing job not found.")
        return {
            "status": job["status"],
            "stage": job["stage"],
            "embed_done": job.get("embed_done", 0),
            "embed_total": job.get("embed_total", 0),
            "message": job["message"],
            "result": job["result"] if job["status"] == "done" else None,
        }


@app.post("/index/{job_id}/cancel")
def index_cancel(job_id: str, request: Request):
    _prune_index_jobs()
    owner = _index_owner(request)
    with INDEX_JOBS_LOCK:
        job = INDEX_JOBS.get(job_id)
        if not job or job["owner"] != owner:
            raise HTTPException(404, "Indexing job not found.")
        job["cancel"] = True
    return {"ok": True}


@app.get("/repos", dependencies=[Depends(ratelimit.limiter("chat"))])
def list_indexed_repos(request: Request):
    github_auth.bind(request)
    try:
        rows = list_repos()
    except psycopg.OperationalError:
        raise HTTPException(503, "Could not reach the database. Is the Docker container running?")
    visible = []
    for row in rows:
        try:
            github_auth.check_access(row["repo"])
        except HTTPException:
            continue
        url = _repo_url(row["repo"])
        if url:
            row["url"] = url
        visible.append(row)
    return visible


@app.get("/repos/{name}", dependencies=[Depends(ratelimit.limiter("chat"))])
def get_indexed_repo(name: str, request: Request):
    github_auth.bind(request)
    if not NAME.fullmatch(name):
        raise HTTPException(400, "Bad repository name.")
    github_auth.check_access(name)
    try:
        data = load_repo(name)
    except psycopg.OperationalError:
        raise HTTPException(503, "Could not reach the database. Is the Docker container running?")
    if data is None:
        raise HTTPException(404, "This repository is not indexed. Index it first.")
    url = _repo_url(name)
    if url:
        data["url"] = url
    return data


@app.post("/ask", dependencies=[Depends(ratelimit.limiter("ask"))])
def ask_question(req: AskRequest, request: Request):
    github_auth.bind(request)
    github_auth.check_access(req.repo)
    try:
        ready = NAME.fullmatch(req.repo) and is_stored(req.repo)
    except psycopg.OperationalError:
        raise HTTPException(503, "Could not reach the database. Is the Docker container running?")
    if not ready:
        raise HTTPException(404, "Index the repository first.")
    if not req.question.strip():
        raise HTTPException(400, "Type a question.")
    try:
        # Pass history to the LLM
        return ask(req.repo, req.question.strip(), req.last, req.history)
    except (URLError, TimeoutError):
        raise HTTPException(503, "Could not get a reply from any model. Check your API keys, or that Ollama is running.")
    except HTTPException:
        raise
    except Exception as e:
        if ratelimit.is_quota_error(e):
            raise HTTPException(503, ratelimit.quota_message())
        raise


@app.post("/pr/suggest", dependencies=[Depends(ratelimit.limiter("scan"))])
def pr_suggest(req: PrSuggestRequest, request: Request):
    github_auth.bind(request)
    if not NAME.fullmatch(req.repo):
        raise HTTPException(400, "Bad repository name.")
    github_auth.check_access(req.repo)
    result = pr_agent.suggest(req.repo, max(req.skip, 0), req.kind)
    if "error" in result:
        raise HTTPException(422, result["error"])
    return result


@app.post("/pr/scan/start", dependencies=[Depends(ratelimit.limiter("scan"))])
def pr_scan_start(req: ScanStartRequest, request: Request):
    github_auth.bind(request)
    if not NAME.fullmatch(req.repo):
        raise HTTPException(400, "Bad repository name.")
    github_auth.check_access(req.repo)
    result = pr_agent.start_scan(req.repo, github_auth.login(), req.kind)
    if "error" in result:
        raise HTTPException(422, result["error"])
    return result


@app.get("/pr/scan/{job_id}")
def pr_scan_poll(job_id: str, request: Request, since: int = 0):
    github_auth.bind(request)
    view = pr_agent.scan_view(job_id, max(since, 0), github_auth.login())
    if view is None:
        raise HTTPException(404, "That scan is no longer available. Start a new one.")
    return view


@app.post("/pr/scan/{job_id}/cancel")
def pr_scan_cancel(job_id: str, request: Request):
    github_auth.bind(request)
    return {"ok": pr_agent.cancel_scan(job_id, github_auth.login())}


@app.post("/pr/approve", dependencies=[Depends(ratelimit.limiter("write"))])
def pr_approve(req: PrApproveRequest, request: Request):
    github_auth.bind(request)
    repo_url = req.url.strip()
    if not repo_url:
        prop = pr_agent.PROPOSALS.get(req.id)
        if prop and prop.get("repo"):
            repo_url = _repo_url(prop["repo"]) or ""
    result = pr_agent.approve(req.id, repo_url)
    if "error" in result:
        raise HTTPException(422, result["error"])
    return result


@app.post("/draft-doc", dependencies=[Depends(ratelimit.limiter("write"))])
def draft_doc(req: DocRequest):
    question = req.question.strip()
    if not question:
        raise HTTPException(400, "Type a question.")
    api_key = os.environ.get("GEMINI_API_KEY")
    if not api_key:
        raise HTTPException(503, "GEMINI_API_KEY is not configured.")
    prompt = (
        f"You are a technical writer. The following question was asked about a codebase "
        f"but could not be found: '{question}'. Write a helpful Markdown documentation section "
        f"(using general knowledge) that answers this question so it can be added to the project's README.md."
    )
    try:
        client = OpenAI(
            api_key=api_key,
            base_url="https://generativelanguage.googleapis.com/v1beta/openai/",
            timeout=30,
            max_retries=0,
        )
        res = client.chat.completions.create(
            model=os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite"),
            messages=[{"role": "user", "content": prompt}],
            temperature=0.3,
        )
        markdown = (res.choices[0].message.content or "").strip()
        if not markdown:
            raise HTTPException(502, "Model returned an empty documentation draft.")
        return {"markdown": markdown}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(503, f"Could not generate documentation draft: {e}")


MAX_VOICE_BYTES = 10 * 1024 * 1024
SILENCE_HALLUCINATIONS = {
    "thank you",
    "thanks for watching",
    "you",
    "bye",
}


def _is_silence_hallucination(text: str) -> bool:
    normalized = re.sub(r"\s+", " ", re.sub(r"[^\w\s]", "", (text or "").lower())).strip()
    return normalized in SILENCE_HALLUCINATIONS


@app.post("/transcribe", dependencies=[Depends(ratelimit.limiter("voice"))])
def transcribe_audio(
    request: Request,
    file: UploadFile = File(...),
    language: str | None = Form(None),
):
    github_auth.bind(request)
    content_type = (file.content_type or "").strip().lower()
    if not content_type.startswith(("audio/", "video/webm")):
        raise HTTPException(400, "Unsupported file type. Upload an audio or WebM recording.")

    audio_bytes = file.file.read(MAX_VOICE_BYTES + 1)
    if not audio_bytes:
        raise HTTPException(400, "Audio file is empty.")
    if len(audio_bytes) > MAX_VOICE_BYTES:
        raise HTTPException(400, "Audio file is too large (maximum 10 MB).")

    api_key = (os.environ.get("GROQ_API_KEY") or "").strip()
    if not api_key:
        raise HTTPException(503, "Voice transcription is not configured")

    lang = (language or "").strip() or "en"
    model = (os.environ.get("GROQ_WHISPER_MODEL") or "").strip() or "whisper-large-v3"
    kwargs = {
        "model": model,
        "file": (file.filename or "recording.webm", audio_bytes, content_type),
        "language": lang,
        "temperature": 0,
    }

    try:
        client = OpenAI(
            api_key=api_key,
            base_url="https://api.groq.com/openai/v1",
            timeout=30,
            max_retries=0,
        )
        res = client.audio.transcriptions.create(**kwargs)
        raw_text = res.text if hasattr(res, "text") else (res.get("text") if isinstance(res, dict) else str(res or ""))
        cleaned = (raw_text or "").strip()
        if _is_silence_hallucination(cleaned):
            return {"text": ""}
        return {"text": cleaned}
    except HTTPException:
        raise
    except Exception as e:
        if ratelimit.is_quota_error(e):
            raise HTTPException(429, ratelimit.quota_message())
        raise HTTPException(502, "Voice transcription failed. Please try again.")
