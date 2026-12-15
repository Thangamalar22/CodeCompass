import os

import psycopg
from pgvector.psycopg import register_vector

DSN = os.environ.get("DATABASE_URL", "postgresql://postgres:devpass@127.0.0.1:5432/codebase")
DIM = 768  # nomic-embed-text


def connect():
    conn = psycopg.connect(DSN)
    conn.execute("CREATE EXTENSION IF NOT EXISTS vector")
    register_vector(conn)
    return conn


def setup():
    with connect() as conn:
        conn.execute(f"""
            CREATE TABLE IF NOT EXISTS chunks (
                id SERIAL PRIMARY KEY,
                repo TEXT NOT NULL,
                path TEXT NOT NULL,
                symbol TEXT NOT NULL,
                kind TEXT NOT NULL,
                start_line INT NOT NULL,
                end_line INT NOT NULL,
                code TEXT NOT NULL,
                content_hash TEXT,
                embed_model TEXT,
                embedding vector({DIM}) NOT NULL
            )""")
        conn.execute("ALTER TABLE chunks ADD COLUMN IF NOT EXISTS content_hash TEXT")
        conn.execute("ALTER TABLE chunks ADD COLUMN IF NOT EXISTS embed_model TEXT")
        conn.execute("CREATE INDEX IF NOT EXISTS chunks_repo ON chunks (repo)")
        conn.execute("""
            CREATE TABLE IF NOT EXISTS repos (
                repo TEXT PRIMARY KEY,
                commit_sha TEXT,
                file_count INT NOT NULL DEFAULT 0,
                embed_model TEXT,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )""")
        conn.execute("ALTER TABLE repos ADD COLUMN IF NOT EXISTS embed_model TEXT")