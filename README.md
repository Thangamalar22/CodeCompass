# CodeCompass

An AI-powered codebase onboarding assistant and pull-request agent. Index any public or private GitHub repository, ask natural-language questions backed by cited source excerpts, draft documentation, transcribe voice prompts, and scan repositories for issues with diff previews and automated PR creation.

## Features

- **Multi-Language Repository Indexing**: Clones GitHub repositories (`backend/clone.py`) and parses functions, classes, documentation sections, and config files with Tree-sitter (`tree-sitter-language-pack`) across Python, JavaScript/JSX, TypeScript/TSX, Go, Java, Rust, Ruby, PHP, C/C++, C#, Markdown, JSON, YAML, and TOML.
- **Hybrid Semantic + Keyword Search**: Embeds code and README chunks into 768-dimensional vectors using Ollama (`nomic-embed-text`) stored in PostgreSQL with `pgvector`, combined with keyword term matching and commit/content-hash caching so unchanged files are reused.
- **Grounded Codebase Q&A**: Answers questions with numbered source citations (`[1]`, `[2]`), supports follow-up conversation history, whole-file lookups, and dependency summaries, and falls back across Gemini (`GEMINI_API_KEY`), Groq (`GROQ_API_KEY`), and local Ollama (`qwen2.5:3b`).
- **PR & Code Improvement Agent**: Scans indexed repositories asynchronously (`/pr/scan/start`) or on demand (`/pr/suggest`), ranks findings, generates diffs, and opens pull requests upon user approval (`/pr/approve`, with `PR_DRY_RUN=1` support).
- **Documentation Drafting & Voice Input**: Generates repository documentation drafts (`/draft-doc`) and transcribes audio input via Groq Whisper (`/transcribe`).
- **GitHub OAuth & Persistent Sessions**: Supports public repositories out of the box and private repositories via GitHub OAuth (`/auth/login`), encrypted session persistence (`backend/session_store.py`), SQLite-backed chat history (`backend/chats.py`), and per-endpoint rate limiting (`backend/ratelimit.py`).

## Project Structure

```text
Codebase_Agent/
├── .github/workflows/tests.yml   # CI workflow running backend pytest suite
├── backend/
│   ├── api.py                    # FastAPI app, indexing jobs, Q&A, doc drafting, transcription
│   ├── ask.py                    # RAG retrieval, prompt construction, and LLM fallback chain
│   ├── chats.py                  # SQLite-backed chat session CRUD endpoints
│   ├── clone.py                  # Git repository cloning and metadata helpers
│   ├── db.py                     # PostgreSQL + pgvector connection and schema setup
│   ├── facts.py                  # Repository fact extraction helpers
│   ├── github_auth.py            # GitHub OAuth login, callback, and repo listing
│   ├── parse.py                  # Tree-sitter AST chunking and language detection
│   ├── pr_agent.py               # Automated repository scanner and PR creation agent
│   ├── ratelimit.py              # Per-visitor/endpoint sliding-window rate limiter
│   ├── search.py                 # Ollama embedding client and vector similarity utilities
│   ├── search_db.py              # Hybrid vector + keyword chunk retrieval
│   ├── session_store.py          # Fernet-encrypted GitHub OAuth session store
│   ├── store.py                  # Chunk embedding, caching, and persistence pipeline
│   ├── requirements.txt          # Core backend dependencies
│   └── test/                     # Pytest suite
├── frontend/
│   ├── src/                      # React 19 + Vite application
│   ├── src/__tests__/            # Vitest + React Testing Library unit tests
│   ├── e2e/                      # Playwright end-to-end tests
│   └── package.json
└── requirements.txt              # Full Python environment freeze
```

## Prerequisites

- **Python** 3.12+
- **Node.js** and **npm**
- **PostgreSQL** with the [`pgvector`](https://github.com/pgvector/pgvector) extension enabled
- **Git** CLI available on `PATH`
- **Ollama** running on `http://localhost:11434` with `nomic-embed-text` pulled for embeddings (and optionally `qwen2.5:3b` for local chat fallback)

## Setup & Running Locally

### 1. Database & Ollama

Create the PostgreSQL database (default expected DSN: `postgresql://postgres:devpass@127.0.0.1:5432/codebase`) and pull the embedding model:

```bash
ollama pull nomic-embed-text
```

### 2. Backend

```bash
cd backend
python -m venv .venv
```

Activate the virtual environment:
- **Windows (PowerShell)**: `.venv\Scripts\Activate.ps1`
- **macOS / Linux**: `source .venv/bin/activate`

Install dependencies and start the API server:

```bash
pip install -r ../requirements.txt
pip install httpx cryptography openai pytest
uvicorn api:app --reload --port 8000
```

### 3. Frontend

```bash
cd frontend
npm install
npm run dev
```

The frontend runs on `http://localhost:5173` and connects to the backend at `http://localhost:8000`.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | `postgresql://postgres:devpass@127.0.0.1:5432/codebase` | PostgreSQL connection string |
| `GEMINI_API_KEY` | — | Primary hosted LLM provider key |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model name |
| `GROQ_API_KEY` | — | Secondary LLM provider & Whisper transcription key |
| `GROQ_MODEL` | `openai/gpt-oss-120b` | Groq chat model name |
| `GROQ_WHISPER_MODEL` | `whisper-large-v3` | Groq audio transcription model |
| `EMBED_MODEL` | `nomic-embed-text` | Ollama embedding model |
| `EMBED_TIMEOUT` | `60` | Embedding request timeout in seconds |
| `GITHUB_CLIENT_ID` | — | GitHub OAuth app client ID (for private repos & PR creation) |
| `GITHUB_CLIENT_SECRET` | — | GitHub OAuth app client secret |
| `FRONTEND_URL` | `http://localhost:5173` | Frontend URL for OAuth redirects |
| `BACKEND_URL` | `http://localhost:8000` | Backend callback base URL |
| `SESSION_KEY` | auto-generated in `backend/.session_key` | Fernet key for encrypting stored OAuth sessions |
| `RATE_LIMIT` | `on` | Set to `off` to disable rate limiting |
| `PR_DRY_RUN` | — | Set to `1` to preview PR actions without pushing to GitHub |

## Running Tests

**Backend (pytest):**

```bash
cd backend
python -m pytest test -q
```

**Frontend unit tests (Vitest) & linter:**

```bash
cd frontend
npm test
npm run lint
```

**Frontend E2E tests (Playwright):**

```bash
cd frontend
npm run test:e2e
```
