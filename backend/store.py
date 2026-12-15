from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
import hashlib
import json
import os
import sys
import time
from pathlib import Path
from urllib.error import URLError

import db as db_mod
from db import connect, setup
import search as search_mod
from search import embed

try:
    from clone import IndexingCancelled
except ImportError:
    class IndexingCancelled(Exception):
        """Raised when the user cancels an indexing operation."""

COLS = ("path", "symbol", "kind", "start_line", "end_line", "code")
EMBED_BATCH = 32
EMBED_CHARS = 2000
EMBED_WORKERS = 1
_RETRY_DELAY = 0.2


def _int_setting(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return max(int(default), 1)
    try:
        return max(int(raw), 1)
    except ValueError:
        return max(int(default), 1)


def _current_embed_model() -> str:
    env_model = (os.environ.get("EMBED_MODEL") or "").strip()
    if env_model:
        return env_model
    return getattr(search_mod, "EMBED_MODEL", "nomic-embed-text")


def chunk_content_hash(c: dict) -> str:
    """Compute a stable SHA-256 content hash for a chunk from (path, symbol, kind, code)."""
    h = hashlib.sha256()
    for part in (c["path"], c["symbol"], c["kind"], c["code"]):
        h.update(part.encode("utf-8", "replace"))
        h.update(b"\0")
    return h.hexdigest()


def _upsert_repo_meta(conn, repo: str, commit_sha: str | None, file_count: int | None, embed_model: str | None = None):
    if commit_sha is None and file_count is None and embed_model is None:
        return
    conn.execute(
        """
        INSERT INTO repos (repo, commit_sha, file_count, embed_model, updated_at)
        VALUES (%s, %s, %s, %s, NOW())
        ON CONFLICT (repo) DO UPDATE SET
            commit_sha = COALESCE(EXCLUDED.commit_sha, repos.commit_sha),
            file_count = COALESCE(%s::int, repos.file_count),
            embed_model = COALESCE(EXCLUDED.embed_model, repos.embed_model),
            updated_at = NOW()
        """,
        (repo, commit_sha, file_count or 0, embed_model, file_count),
    )


def load_cached_repo(repo: str, commit_sha: str | None):
    """Return stored repo payload directly from PostgreSQL when commit_sha matches."""
    if not commit_sha:
        return None
    setup()
    with connect() as conn:
        meta = conn.execute(
            "SELECT commit_sha, file_count FROM repos WHERE repo = %s", (repo,)
        ).fetchone()
        if not meta or meta[0] != commit_sha:
            return None
        rows = conn.execute(
            "SELECT path, symbol, kind, start_line, end_line, code FROM chunks WHERE repo = %s ORDER BY id",
            (repo,),
        ).fetchall()
    if not rows:
        return None
    chunks = [dict(zip(COLS, r)) for r in rows]
    file_count = meta[1] or len({c["path"] for c in chunks if not c["path"].startswith("(")})
    print(f"Repo '{repo}' commit {commit_sha[:7]} is unchanged. Reusing {len(chunks)} stored chunks from DB.")
    return {"repo": repo, "files": file_count, "chunks": chunks, "cached": True}


def load_repo(repo: str):
    """Return stored repo payload from PostgreSQL without needing a commit_sha."""
    setup()
    with connect() as conn:
        meta = conn.execute(
            "SELECT commit_sha, file_count FROM repos WHERE repo = %s", (repo,)
        ).fetchone()
        rows = conn.execute(
            "SELECT path, symbol, kind, start_line, end_line, code FROM chunks WHERE repo = %s ORDER BY id",
            (repo,),
        ).fetchall()
    if not rows:
        return None
    chunks = [dict(zip(COLS, r)) for r in rows]
    commit_sha = meta[0] if meta else None
    file_count = (meta[1] if meta and meta[1] else None) or len({c["path"] for c in chunks if not c["path"].startswith("(")})
    return {
        "repo": repo,
        "files": file_count,
        "chunks": chunks,
        "commit": commit_sha[:7] if commit_sha else None,
        "cached": True,
    }


def list_repos():
    """List indexed repositories with file count, short commit sha, and last indexed time if available."""
    setup()
    with connect() as conn:
        rows = conn.execute(
            """
            SELECT c.repo,
                   CASE WHEN COALESCE(r.file_count, 0) > 0 THEN r.file_count ELSE c.file_count END AS file_count,
                   r.commit_sha,
                   r.updated_at
            FROM (
                SELECT repo, COUNT(DISTINCT path) FILTER (WHERE LEFT(path, 1) <> '(') AS file_count
                FROM chunks
                GROUP BY repo
            ) c
            LEFT JOIN repos r ON r.repo = c.repo
            ORDER BY r.updated_at DESC NULLS LAST, c.repo ASC
            """
        ).fetchall()
    return [
        {
            "repo": repo,
            "files": file_count,
            "commit": commit_sha[:7] if commit_sha else None,
            "updated_at": updated_at.isoformat() if updated_at else None,
        }
        for repo, file_count, commit_sha, updated_at in rows
    ]


def _embed_batch_with_retry(batch: list[dict], char_limit: int, cancelled=None):
    texts = [
        f"search_document: {c['path']} {c['symbol']}\n{c['code']}"[:char_limit]
        for c in batch
    ]
    for attempt in range(2):
        if cancelled and cancelled():
            raise IndexingCancelled()
        try:
            return embed(texts)
        except (URLError, TimeoutError, OSError):
            if attempt == 0 and not (cancelled and cancelled()):
                time.sleep(_RETRY_DELAY)
                continue
            raise


def _report_embed_progress(stage_cb, done: int, total: int):
    if stage_cb:
        stage_cb({"stage": "embed", "done": done, "total": total})


def store(
    repo: str,
    chunks: list,
    force: bool = False,
    commit_sha: str | None = None,
    file_count: int | None = None,
    cancelled=None,
    stage_cb=None,
):
    """Sync stored chunks for this repo, reusing unchanged embeddings by content_hash."""
    if cancelled and cancelled():
        raise IndexingCancelled()
    setup()

    current_model = _current_embed_model()
    expected_dim = getattr(db_mod, "DIM", None)
    hashes = [chunk_content_hash(c) for c in chunks]

    reusable = {}
    if not force:
        with connect() as conn:
            rows = conn.execute(
                "SELECT content_hash, embedding, embed_model FROM chunks WHERE repo = %s",
                (repo,),
            ).fetchall()
        for row in rows:
            if len(row) != 3 or not isinstance(row[0], str):
                continue
            c_hash, vec, row_model = row
            if vec is None or row_model != current_model:
                continue
            if expected_dim is not None and len(vec) != expected_dim:
                continue
            reusable[c_hash] = vec

    to_embed = []
    to_embed_indices = []
    final_vectors = [None] * len(chunks)
    for idx, (c, c_hash) in enumerate(zip(chunks, hashes)):
        if not force and c_hash in reusable:
            final_vectors[idx] = reusable[c_hash]
        else:
            to_embed.append(c)
            to_embed_indices.append(idx)

    reused_count = len(chunks) - len(to_embed)
    embedded_count = len(to_embed)

    if to_embed:
        print(f"Repo '{repo}': reusing {reused_count} chunks, embedding {embedded_count} changed/new chunks.")
        batch_size = _int_setting("EMBED_BATCH", EMBED_BATCH)
        char_limit = _int_setting("EMBED_CHARS", EMBED_CHARS)
        workers = _int_setting("EMBED_WORKERS", EMBED_WORKERS)

        _report_embed_progress(stage_cb, 0, embedded_count)
        batches = [to_embed[i:i + batch_size] for i in range(0, embedded_count, batch_size)]
        batch_results = [None] * len(batches)

        if workers <= 1 or len(batches) <= 1:
            done_count = 0
            for idx, batch in enumerate(batches):
                if cancelled and cancelled():
                    raise IndexingCancelled()
                batch_results[idx] = _embed_batch_with_retry(batch, char_limit, cancelled=cancelled)
                done_count += len(batch)
                _report_embed_progress(stage_cb, done_count, embedded_count)
                print(f"Embedded {done_count}/{embedded_count}")
        else:
            done_count = 0
            next_idx = 0
            max_workers = min(workers, len(batches))
            with ThreadPoolExecutor(max_workers=max_workers) as pool:
                in_flight = {}
                while next_idx < len(batches) and len(in_flight) < max_workers:
                    if cancelled and cancelled():
                        raise IndexingCancelled()
                    fut = pool.submit(_embed_batch_with_retry, batches[next_idx], char_limit, cancelled)
                    in_flight[fut] = next_idx
                    next_idx += 1

                while in_flight:
                    done_futs, _ = wait(in_flight.keys(), return_when=FIRST_COMPLETED)
                    for fut in done_futs:
                        idx = in_flight.pop(fut)
                        batch_results[idx] = fut.result()
                        done_count += len(batches[idx])
                        _report_embed_progress(stage_cb, done_count, embedded_count)
                        print(f"Embedded {done_count}/{embedded_count}")
                    if cancelled and cancelled():
                        for pending in in_flight:
                            pending.cancel()
                        raise IndexingCancelled()
                    while next_idx < len(batches) and len(in_flight) < max_workers:
                        if cancelled and cancelled():
                            for pending in in_flight:
                                pending.cancel()
                            raise IndexingCancelled()
                        fut = pool.submit(_embed_batch_with_retry, batches[next_idx], char_limit, cancelled)
                        in_flight[fut] = next_idx
                        next_idx += 1

        new_vectors = [vec for batch_vecs in batch_results for vec in batch_vecs]
        for out_idx, vec in zip(to_embed_indices, new_vectors):
            final_vectors[out_idx] = vec
    else:
        print(f"Repo '{repo}': reusing all {reused_count} chunks. Skipping embedding.")

    if cancelled and cancelled():
        raise IndexingCancelled()

    if stage_cb:
        stage_cb("save")

    with connect() as conn:  # one transaction: all or nothing
        conn.execute("DELETE FROM chunks WHERE repo = %s", (repo,))
        if chunks:
            with conn.cursor() as cur:
                cur.executemany(
                    "INSERT INTO chunks (repo, path, symbol, kind, start_line, end_line, code, content_hash, embed_model, embedding)"
                    " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
                    [
                        (repo, c["path"], c["symbol"], c["kind"], c["start_line"], c["end_line"], c["code"], h, current_model, v)
                        for c, h, v in zip(chunks, hashes, final_vectors)
                    ],
                )
        _upsert_repo_meta(conn, repo, commit_sha, file_count, embed_model=current_model)
    return {"embedded": embedded_count, "reused": reused_count}


def is_stored(repo: str) -> bool:
    setup()
    with connect() as conn:
        return conn.execute("SELECT 1 FROM chunks WHERE repo = %s LIMIT 1", (repo,)).fetchone() is not None


if __name__ == "__main__":
    file = Path(sys.argv[1])
    stored_count = store(file.stem, json.loads(file.read_text(encoding="utf-8")))
    if stored_count > 0:
        print(f"{stored_count} chunks stored")
    else:
        print("Skipped.")