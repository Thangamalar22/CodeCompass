import re
import sys

from db import connect
from search import embed

_COLS = ("path", "symbol", "kind", "start_line", "end_line", "code")
_STOPWORDS = {
    "a", "an", "the", "and", "or", "but", "if", "in", "on", "at", "to", "for", "of",
    "with", "by", "from", "as", "is", "are", "was", "were", "be", "been", "being",
    "have", "has", "had", "do", "does", "did", "will", "would", "could", "should",
    "may", "might", "can", "what", "which", "who", "whom", "whose", "where", "when",
    "why", "how", "this", "that", "these", "those", "it", "its", "there", "here",
    "use", "used", "using", "uses", "work", "works", "working", "project", "repo",
    "repository", "code", "codebase", "file", "files", "function", "functions",
    "class", "classes", "method", "methods", "system", "app", "application",
    "show", "me", "tell", "explain", "describe", "find", "list", "get", "give",
    "all", "any", "about", "into", "between", "vs", "versus",
}


def _extract_terms(question: str) -> list[str]:
    """Pull meaningful exact-match search terms out of a natural-language question."""
    terms = []
    seen = set()
    for raw in re.findall(r"[A-Za-z0-9_./-]+", question):
        tok = raw.strip("./-").lower()
        if len(tok) < 2 or tok in _STOPWORDS:
            continue
        if tok not in seen:
            seen.add(tok)
            terms.append(tok)
        for part in re.split(r"[./-]+", tok):
            if len(part) >= 3 and part not in _STOPWORDS and part not in seen:
                seen.add(part)
                terms.append(part)
    return terms[:8]


def _keyword_score(chunk: dict, terms: list[str]) -> float:
    """Score exact word-boundary and substring matches in path, symbol, and code."""
    if not terms:
        return 0.0
    head = f"{chunk['path']} {chunk['symbol']}"
    body = chunk["code"]
    head_l = head.lower()
    body_l = body.lower()
    total = 0.0
    matched = 0
    for term in terms:
        pat = re.compile(rf"(?<![A-Za-z0-9_]){re.escape(term)}(?![A-Za-z0-9_])", re.I)
        hit = False
        if pat.search(head):
            total += 1.0
            hit = True
        elif term in head_l:
            total += 0.5
            hit = True
        if pat.search(body):
            total += 0.7
            hit = True
        elif term in body_l:
            total += 0.3
            hit = True
        if hit:
            matched += 1
    if not matched:
        return 0.0
    return total / len(terms) + 0.2 * (matched / len(terms))


def _escape_like(term: str) -> str:
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def top_chunks(repo: str, question: str, k: int = 5):
    """Hybrid search combining pgvector cosine similarity and exact-word matching."""
    query = embed([f"search_query: {question}"])[0]
    pool = max(k * 4, 20)
    terms = _extract_terms(question)

    with connect() as conn:
        vec_rows = conn.execute(
            "SELECT path, symbol, kind, start_line, end_line, code, 1 - (embedding <=> %s::vector) AS vec_score"
            " FROM chunks WHERE repo = %s AND kind <> 'files' ORDER BY embedding <=> %s::vector LIMIT %s",
            (query, repo, query, pool)).fetchall()

        kw_rows = []
        if terms:
            clauses = []
            params = [query, repo]
            for term in terms:
                like = f"%{_escape_like(term)}%"
                clauses.append("(path ILIKE %s ESCAPE '\\' OR symbol ILIKE %s ESCAPE '\\' OR code ILIKE %s ESCAPE '\\')")
                params.extend([like, like, like])
            kw_rows = conn.execute(
                "SELECT path, symbol, kind, start_line, end_line, code, 1 - (embedding <=> %s::vector) AS vec_score"
                f" FROM chunks WHERE repo = %s AND kind <> 'files' AND ({' OR '.join(clauses)}) LIMIT 80",
                params).fetchall()

    merged = {}
    for row in (*vec_rows, *kw_rows):
        chunk = dict(zip((*_COLS, "vec_score"), row))
        key = (chunk["path"], chunk["symbol"], chunk["start_line"], chunk["end_line"])
        if key not in merged:
            merged[key] = chunk

    ranked = []
    for chunk in merged.values():
        vec = max(float(chunk.pop("vec_score") or 0.0), 0.0)
        kw = _keyword_score(chunk, terms)
        penalty = 0.05 if chunk["kind"] == "imports" else 0.0
        chunk["score"] = 0.55 * vec + 0.45 * min(kw, 1.5) - penalty
        ranked.append(chunk)

    ranked.sort(key=lambda c: c["score"], reverse=True)
    return ranked[:k]




def get_file_chunks(repo: str, filename: str):
    """Fetch chunks matching a file path/name directly, bypassing vector search."""
    escaped = _escape_like(filename)
    with connect() as conn:
        rows = conn.execute(
            "SELECT path, symbol, kind, start_line, end_line, code FROM chunks "
            "WHERE repo = %s AND path ILIKE %s ESCAPE '\\' ORDER BY start_line ASC",
            (repo, f"%{escaped}%")).fetchall()
    chunks = [dict(zip(_COLS, r)) for r in rows]
    # Drop method chunks already contained inside a class chunk from the same file to avoid duplicates.
    classes = [c for c in chunks if c["kind"] == "class"]
    return [
        c for c in chunks
        if c["kind"] == "class" or not any(
            cls["path"] == c["path"] and cls["start_line"] <= c["start_line"] and cls["end_line"] >= c["end_line"]
            for cls in classes
        )
    ]


def get_repo_files(repo: str):
    """Return a chunk listing every indexed file path in the repository."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT DISTINCT path FROM chunks "
            "WHERE repo = %s AND kind NOT IN ('files', 'imports') AND left(path, 1) <> '(' "
            "ORDER BY path ASC",
            (repo,)).fetchall()
    if not rows:
        return []
    paths = [r[0] for r in rows]
    return [{
        "path": "(files)",
        "symbol": "files",
        "kind": "files",
        "start_line": 1,
        "end_line": len(paths),
        "code": "Indexed files in repository:\n" + "\n".join(f"- {p}" for p in paths),
    }]


def fixed_chunks(repo: str):
    """README, dependency files and the imports summary: used for questions that need no search."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT path, symbol, kind, start_line, end_line, code FROM chunks"
            " WHERE repo = %s AND kind IN ('doc', 'deps', 'imports')", (repo,)).fetchall()
    return [dict(zip(_COLS, r)) for r in rows]


if __name__ == "__main__":
    for c in top_chunks(sys.argv[1], sys.argv[2]):
        print(f"{c['score']:.2f}  {c['symbol']}  {c['path']}:{c['start_line']}-{c['end_line']}")