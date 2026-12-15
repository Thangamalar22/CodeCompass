import json
import math
import os
import sys
from pathlib import Path
from urllib.request import Request, urlopen

EMBED_MODEL = "nomic-embed-text"
EMBED_TIMEOUT = 60


def _embed_model() -> str:
    return (os.environ.get("EMBED_MODEL") or "").strip() or EMBED_MODEL


def _embed_timeout() -> float:
    raw = os.environ.get("EMBED_TIMEOUT")
    if raw is None or not raw.strip():
        return float(EMBED_TIMEOUT)
    try:
        return max(float(raw), 1.0)
    except ValueError:
        return float(EMBED_TIMEOUT)


def embed(texts):
    # keep_alive stops Ollama unloading the embedding model between questions
    body = json.dumps({"model": _embed_model(), "input": texts, "keep_alive": "30m"}).encode()
    req = Request("http://localhost:11434/api/embed", data=body,
                  headers={"Content-Type": "application/json"})
    with urlopen(req, timeout=_embed_timeout()) as res:
        return json.load(res)["embeddings"]


def similarity(a, b):
    dot = sum(x * y for x, y in zip(a, b))
    return dot / (math.hypot(*a) * math.hypot(*b))


def load_vectors(chunk_file: Path):
    chunks = json.loads(chunk_file.read_text(encoding="utf-8"))
    cache = chunk_file.with_suffix(".vectors.json")
    # rebuild if parse.py has run since the vectors were saved
    if cache.exists() and cache.stat().st_mtime >= chunk_file.stat().st_mtime:
        return chunks, json.loads(cache.read_text())
    vectors = []
    for i in range(0, len(chunks), 16):
        batch = chunks[i:i + 16]
        vectors += embed([f"search_document: {c['path']} {c['symbol']}\n{c['code'][:4000]}"
                          for c in batch])
        print(f"Embedded {len(vectors)}/{len(chunks)}")
    cache.write_text(json.dumps(vectors))
    return chunks, vectors


if __name__ == "__main__":
    chunks, vectors = load_vectors(Path(sys.argv[1]))
    query = embed([f"search_query: {sys.argv[2]}"])[0]
    ranked = sorted(zip(chunks, vectors), key=lambda cv: similarity(query, cv[1]), reverse=True)
    for chunk, vector in ranked[:5]:
        print(f"{similarity(query, vector):.2f}  {chunk['symbol']}  "
              f"{chunk['path']}:{chunk['start_line']}-{chunk['end_line']}")