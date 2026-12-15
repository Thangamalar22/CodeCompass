import { useEffect, useRef, useState } from "react";
import "./App.css";
import "./pr.css";
import "./auth.css";

const API = "http://localhost:8000";
const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function extractErrorDetail(data) {
  if (typeof data?.detail === "string" && data.detail.trim()) return data.detail;
  if (Array.isArray(data?.detail) && data.detail.length > 0 && typeof data.detail[0]?.msg === "string") {
    return data.detail[0].msg;
  }
  if (typeof data?.detail?.message === "string") return data.detail.message;
  return "Something went wrong";
}

async function request(method, path, body, signal) {
  const init = {
    method,
    credentials: "include",
    signal,
  };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(API + path, init).catch((err) => {
    if (err?.name === "AbortError") throw err;
    throw new Error("Cannot reach the backend. Is uvicorn running?");
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(extractErrorDetail(data));
  return data;
}

const get = (path, signal) => request("GET", path, undefined, signal);
const post = (path, body, signal) => request("POST", path, body, signal);
const put = (path, body, signal) => request("PUT", path, body, signal);
const del = (path, signal) => request("DELETE", path, undefined, signal);

const RISK_RANK = { High: 0, Medium: 1, Low: 2 };

function fmtEta(sec) {
  if (sec == null) return "";
  if (sec < 5) return "almost done";
  if (sec < 60) return `about ${Math.round(sec / 5) * 5} s left`;
  return `about ${Math.ceil(sec / 60)} min left`;
}

function diffFirstLine(diff) {
  const m = (diff || "").match(/@@ -(\d+)/);
  return m ? Number(m[1]) : null;
}

function diffDisplayLines(diff) {
  const raw = (diff || "").trimEnd().split("\n");
  const body = raw.filter((l) => !l.startsWith("--- ") && !l.startsWith("+++ "));
  const hunks = body.filter((l) => l.startsWith("@@")).length;
  return hunks <= 1 ? body.filter((l) => !l.startsWith("@@")) : body;
}

const keyOf = (c) => `${c.path}:${c.start_line}:${c.symbol}`;

const LANG_META = {
  ".py": { label: "Python", color: "#15803D" },
  ".js": { label: "JavaScript", color: "#D97706" },
  ".mjs": { label: "JavaScript", color: "#D97706" },
  ".cjs": { label: "JavaScript", color: "#D97706" },
  ".jsx": { label: "JSX", color: "#5E50EE" },
  ".ts": { label: "TypeScript", color: "#2563EB" },
  ".tsx": { label: "TSX", color: "#4F46E5" },
  ".go": { label: "Go", color: "#0891B2" },
  ".rs": { label: "Rust", color: "#B45309" },
  ".java": { label: "Java", color: "#DC2626" },
  ".rb": { label: "Ruby", color: "#E11D48" },
  ".php": { label: "PHP", color: "#7C3AED" },
  ".c": { label: "C / C++", color: "#475569" },
  ".h": { label: "C / C++", color: "#475569" },
  ".cpp": { label: "C / C++", color: "#475569" },
  ".hpp": { label: "C / C++", color: "#475569" },
  ".cs": { label: "C#", color: "#6D28D9" },
  ".md": { label: "Markdown", color: "#0D9488" },
  ".json": { label: "JSON", color: "#8B5CF6" },
  ".yaml": { label: "YAML / TOML", color: "#6C6785" },
  ".yml": { label: "YAML / TOML", color: "#6C6785" },
  ".toml": { label: "YAML / TOML", color: "#6C6785" },
  ".css": { label: "CSS", color: "#DB2777" },
  ".html": { label: "HTML", color: "#EA580C" },
  ".sql": { label: "SQL", color: "#0284C7" },
};

function indexedFilePaths(chunks) {
  const filesChunk = chunks.find((c) => c.kind === "files" || c.path === "(files)");
  if (filesChunk?.code) {
    const parsed = filesChunk.code
      .split(/\r?\n/)
      .map((line) => line.match(/^- (.+?)(?:: (?:top-level \/ doc \/ config|.*))?$/)?.[1]?.trim())
      .filter((p) => p && !p.startsWith("("));
    if (parsed.length > 0) return [...new Set(parsed)];
  }
  return [...new Set(chunks.map((c) => c.path).filter((p) => p && !p.startsWith("(")))];
}

function summarizeLanguages(chunks) {
  const paths = indexedFilePaths(chunks);
  const counts = new Map();
  for (const p of paths) {
    const base = p.split("/").pop() || p;
    const dot = base.lastIndexOf(".");
    const ext = dot > 0 ? base.slice(dot).toLowerCase() : "";
    const meta = LANG_META[ext] || { label: ext ? ext.slice(1).toUpperCase() : "Other", color: "#9E98BE" };
    const entry = counts.get(meta.label) || { label: meta.label, color: meta.color, count: 0, samplePath: p };
    entry.count += 1;
    counts.set(meta.label, entry);
  }
  return {
    totalFiles: paths.length,
    languages: [...counts.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
  };
}

function extractStack(chunks) {
  const found = new Set();
  for (const c of chunks) {
    if (c.kind === "deps") {
      if (c.path.endsWith("package.json")) {
        try {
          const pkg = JSON.parse(c.code);
          for (const k of Object.keys(pkg.dependencies || {})) found.add(k);
          for (const k of Object.keys(pkg.devDependencies || {})) found.add(k);
        } catch { /* ignore truncated or invalid json */ }
      } else if (c.path.endsWith(".txt")) {
        for (const raw of c.code.split(/\r?\n/)) {
          const line = raw.split("#")[0].trim();
          if (line && !line.startsWith("-")) {
            const name = line.split(/[<>=!~;[\s]/)[0].trim();
            if (name) found.add(name);
          }
        }
      }
    } else if (c.kind === "imports" && c.code) {
      const cleaned = c.code.replace(/^Third-party libraries imported:\s*/i, "").replace(/\.$/, "");
      for (const lib of cleaned.split(",")) {
        const name = lib.trim();
        if (name) found.add(name);
      }
    }
  }
  return [...found].slice(0, 14);
}

function load(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
}

const VALID_TABS = new Set(["ask", "home", "code", "arch", "prs"]);

function parseHash(hash) {
  const raw = (hash || "").replace(/^#/, "");
  if (!raw.startsWith("/r/")) return null;
  const [pathPart, queryPart = ""] = raw.split("?");
  const parts = pathPart.slice(3).split("/").filter(Boolean);
  if (parts.length === 0) return null;
  let repo;
  try {
    repo = decodeURIComponent(parts[0]);
  } catch {
    return null;
  }
  if (!repo) return null;
  const tab = VALID_TABS.has(parts[1]) ? parts[1] : "ask";
  const params = new URLSearchParams(queryPart);
  const file = params.get("file") || "";
  const lineRaw = params.get("line");
  const line = lineRaw && /^\d+$/.test(lineRaw) ? Number(lineRaw) : null;
  const chat = params.get("chat") || null;
  return { repo, tab, file, line, chat };
}

function buildHash(repo, tab, file = "", line = null, chat = null) {
  const base = `#/r/${encodeURIComponent(repo)}/${tab}`;
  const params = new URLSearchParams();
  if (file) {
    params.set("file", file);
    if (line) params.set("line", String(line));
  }
  if (chat) params.set("chat", chat);
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

function findChunkForFile(chunks, file, line) {
  if (!file || !chunks?.length) return null;
  return (
    (line ? chunks.find((c) => c.path === file && c.start_line === line) : null) ||
    chunks.find((c) => c.path === file) ||
    null
  );
}

function autoResizeTextarea(el) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 260)}px`;
}

/* ---------- icons ---------- */

const ICONS = {
  compass: "M12 2a10 10 0 100 20 10 10 0 000-20zM15.5 8.5l-2 5-5 2 2-5 5-2z",
  chevronLeft: "M15 18l-6-6 6-6",
  chevronDown: "M6 9l6 6 6-6",
  rocket: "M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 00-2.91-.09zM12 15l-3-3a22 22 0 012-3.95A12.88 12.88 0 0122 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 01-4 2zM9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5",
  home: "M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10",
  stats: "M4 20V10M10 20V4M16 20v-7M21 20H3",
  arch: "M12 3v6M5 15v-3a2 2 0 012-2h10a2 2 0 012 2v3M3 15h4v4H3zM10 15h4v4h-4zM17 15h4v4h-4z",
  spark: "M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z",
  folder: "M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z",
  search: "M11 4a7 7 0 100 14 7 7 0 000-14zM21 21l-5-5",
  sun: "M12 8a4 4 0 100 8 4 4 0 000-8zM12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5L19 19M19 5l-1.5 1.5M6.5 17.5L5 19",
  moon: "M20 14.5A8 8 0 019.5 4 8 8 0 1020 14.5z",
  plus: "M12 5v14M5 12h14",
  close: "M6 6l12 12M18 6L6 18",
  arrow: "M5 12h14M13 6l6 6-6 6",
  up: "M12 19V5M5 12l7-7 7 7",
  down: "M12 5v14M5 12l7 7 7-7",
  mic: "M12 2a3 3 0 00-3 3v7a3 3 0 006 0V5a3 3 0 00-3-3zM19 10v2a7 7 0 01-14 0v-2M12 19v3M8 22h8",
  branch: "M6 3v12M6 15a3 3 0 100 6 3 3 0 000-6zM18 9a3 3 0 100-6 3 3 0 000 6zM18 9c0 6-12 3-12 6",
  file: "M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8zM14 2v6h6",
  copy: "M9 9h11v11H9zM5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1",
  code: "M16 18l6-6-6-6M8 6l-6 6 6 6",
  lock: "M5 11h14v10H5zM8 11V7a4 4 0 018 0v4",
  download: "M12 3v12M7 10l5 5 5-5M5 21h14",
  check: "M20 6L9 17l-5-5",
  wand: "M15 4V2M15 16v-2M8 9h2M20 9h2M17.8 11.8L19 13M17.8 6.2L19 5M3 21l9-9M12.2 6.2L11 5",
  user: "M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2M12 11a4 4 0 100-8 4 4 0 000 8z",
  logout: "M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9",
  external: "M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6M15 3h6v6M10 14L21 3",
  edit: "M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z",
  trash: "M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6",
  clock: "M12 2a10 10 0 100 20 10 10 0 000-20zM12 6v6l4 2",
  refresh: "M23 4v6h-6M20.49 15a9 9 0 11-2.12-9.36L23 10",
  speaker: "M11 5L6 9H2v6h4l5 4V5zM15.54 8.46a5 5 0 010 7.07M19.07 4.93a10 10 0 010 14.14",
};

function Icon({ name, size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

/* ---------- theme illustrations & visual helpers ---------- */

function ChatHeroArt() {
  return (
    <svg className="hero-art" viewBox="0 0 220 132" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="screenGrad" x1="36" y1="20" x2="152" y2="96" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#322878" />
          <stop offset="100%" stopColor="#6D5DF6" />
        </linearGradient>
        <linearGradient id="bubbleGrad" x1="140" y1="12" x2="196" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#8174FA" />
          <stop offset="100%" stopColor="#5E50EE" />
        </linearGradient>
      </defs>
      <ellipse cx="106" cy="116" rx="74" ry="9" fill="#5E50EE" fillOpacity="0.12" />
      <rect x="44" y="24" width="112" height="72" rx="10" fill="url(#screenGrad)" />
      <rect x="50" y="30" width="100" height="58" rx="6" fill="#201A4A" fillOpacity="0.45" />
      <path d="M84 52L73 59L84 66" stroke="#FFFFFF" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M116 52L127 59L116 66" stroke="#FFFFFF" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M104 49L96 69" stroke="#B7AEFF" strokeWidth="3" strokeLinecap="round" />
      <path d="M28 96H172L182 108C183.5 110 182 113 179.5 113H20.5C18 113 16.5 110 18 108L28 96Z" fill="#D9D3FA" />
      <rect x="86" y="102" width="28" height="4" rx="2" fill="#9E94E8" />
      <rect x="136" y="14" width="56" height="40" rx="10" fill="url(#bubbleGrad)" />
      <path d="M148 54L142 63L157 54H148Z" fill="#5E50EE" />
      <rect x="148" y="27" width="32" height="4" rx="2" fill="#FFFFFF" fillOpacity="0.9" />
      <rect x="148" y="36" width="22" height="4" rx="2" fill="#FFFFFF" fillOpacity="0.6" />
      <circle cx="28" cy="40" r="4" fill="#7C6FF6" fillOpacity="0.45" />
      <path d="M196 74L198 68L200 74L206 76L200 78L198 84L196 78L190 76L196 74Z" fill="#7C6FF6" fillOpacity="0.65" />
    </svg>
  );
}

function BookArt() {
  return (
    <svg className="book-art" viewBox="0 0 156 116" fill="none" aria-hidden="true">
      <ellipse cx="78" cy="102" rx="54" ry="8" fill="#5E50EE" fillOpacity="0.12" />
      <path d="M22 30C42 26 64 30 78 40V96C64 88 42 84 22 88V30Z" fill="#F3F0FF" stroke="#7C6FF6" strokeWidth="2.4" strokeLinejoin="round" />
      <path d="M134 30C114 26 92 30 78 40V96C92 88 114 84 134 88V30Z" fill="#FFFFFF" stroke="#5E50EE" strokeWidth="2.4" strokeLinejoin="round" />
      <path d="M35 44C47 42 58 44 67 49M35 56C47 54 58 56 67 61M35 68C47 66 58 68 67 73" stroke="#9B90F5" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M121 44C109 42 98 44 89 49M121 56C109 54 98 56 89 61M121 68C109 66 98 68 89 73" stroke="#C2BAFA" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M118 12L120 7L122 12L127 14L122 16L120 21L118 16L113 14L118 12Z" fill="#7C6FF6" />
    </svg>
  );
}

function SparklineSvg({ seed = 0 }) {
  const paths = [
    "M2 24 C 14 22, 20 12, 32 15 C 44 18, 52 7, 68 10 C 76 11, 82 6, 90 4",
    "M2 20 C 16 25, 26 10, 40 12 C 52 14, 62 22, 74 11 C 80 6, 85 7, 90 5",
    "M2 22 C 18 14, 28 24, 42 16 C 55 8, 66 18, 78 9 C 83 5, 86 6, 90 4",
    "M2 25 C 16 18, 28 19, 40 11 C 52 4, 64 16, 76 12 C 82 10, 86 7, 90 6",
  ];
  const d = paths[seed % paths.length];
  return (
    <svg className="kpi-wave" viewBox="0 0 92 28" fill="none" aria-hidden="true">
      <path d={`${d} L 90 28 L 2 28 Z`} fill="url(#kpiFill)" />
      <path d={d} stroke="#6D5DF6" strokeWidth="2" strokeLinecap="round" />
      <defs>
        <linearGradient id="kpiFill" x1="0" y1="0" x2="0" y2="28" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#6D5DF6" stopOpacity="0.24" />
          <stop offset="100%" stopColor="#6D5DF6" stopOpacity="0" />
        </linearGradient>
      </defs>
    </svg>
  );
}

/* ---------- lightweight syntax highlighting ---------- */

const KEYWORDS = new Set([
  "def", "class", "return", "import", "from", "as", "if", "elif", "else",
  "for", "while", "in", "not", "and", "or", "is", "try", "except", "finally",
  "with", "raise", "pass", "break", "continue", "yield", "lambda", "async",
  "await", "const", "let", "var", "function", "export", "default", "new",
  "throw", "catch", "switch", "case", "typeof", "SELECT", "FROM", "WHERE",
  "ORDER", "BY", "ASC", "DESC", "INSERT", "INTO", "VALUES", "CREATE", "TABLE",
]);
const LITERALS = new Set(["True", "False", "None", "null", "undefined", "true", "false", "self", "cls"]);
const TOKEN_RE = /("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#.*$|\/\/.*$|\b[A-Za-z_]\w*(?=\s*\()|\b[A-Za-z_]\w*\b|\b\d+(?:\.\d+)?\b)/g;

function highlightLine(line) {
  if (!line) return " ";
  const parts = [];
  let last = 0;
  let match;
  TOKEN_RE.lastIndex = 0;
  while ((match = TOKEN_RE.exec(line)) !== null) {
    if (match.index > last) {
      parts.push(line.slice(last, match.index));
    }
    const tok = match[0];
    let cls = null;
    if (tok.startsWith("#") || tok.startsWith("//")) cls = "tok-cmt";
    else if (tok.startsWith('"') || tok.startsWith("'")) cls = "tok-str";
    else if (KEYWORDS.has(tok)) cls = "tok-kw";
    else if (LITERALS.has(tok) || /^\d/.test(tok)) cls = "tok-num";
    else if (line.slice(TOKEN_RE.lastIndex).match(/^\s*\(/)) cls = "tok-fn";

    parts.push(cls ? <span key={match.index} className={cls}>{tok}</span> : tok);
    last = TOKEN_RE.lastIndex;
  }
  if (last < line.length) parts.push(line.slice(last));
  return parts;
}

/* ---------- markdown & inline citation rendering ---------- */

function renderProseSegment(text, citationMap, onCite) {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[\d+(?:\s*,\s*\d+)*\])/g).map((part, i) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return <code key={i} className="inline-code">{part.slice(1, -1)}</code>;
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={i}>{part.slice(2, -2)}</strong>;
    }
    if (/^\[\d+(?:\s*,\s*\d+)*\]$/.test(part) && citationMap && onCite) {
      const nums = part.slice(1, -1).split(",").map((n) => Number(n.trim()));
      const matched = nums.map((n) => citationMap.get(n)).filter(Boolean);
      if (matched.length > 0) {
        return (
          <span key={i} className="inline-cite-group">
            {matched.map((c) => (
              <button
                key={c.number}
                type="button"
                className="cite-pill inline"
                onClick={() => onCite(c)}
                title={`${c.path}:${c.start_line}-${c.end_line} (${c.symbol})`}
              >
                [{c.number}]
              </button>
            ))}
          </span>
        );
      }
    }
    return part;
  });
}

function formatAnswerForCopy(text) {
  return (text || "")
    .split(/(```[\s\S]*?(?:```|$))/g)
    .map((part) => (
      part.startsWith("```")
        ? part
        : part.replace(/[ \t]*\[\d+(?:\s*,\s*\d+)*\]/g, "")
    ))
    .join("")
    .trim();
}

async function copyToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to textarea fallback
    }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function formatAnswerForSpeech(text) {
  return (text || "")
    .split(/(```[\s\S]*?(?:```|$))/g)
    .map((part) => {
      if (part.startsWith("```")) return " code block omitted. ";
      return part
        .replace(/\[\d+(?:\s*,\s*\d+)*\]/g, "")
        .replace(/`([^`\n]+)`/g, "$1")
        .replace(/^\s{0,3}#{1,6}\s+/gm, "")
        .replace(/[*_`~>#]/g, "")
        .replace(/\s+/g, " ");
    })
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function splitSpeechChunks(text, maxLen = 200) {
  const clean = (text || "").trim();
  if (!clean) return [];
  const sentences = clean.match(/[^.!?]+(?:[.!?]+|$)/g) || [clean];
  const chunks = [];
  let current = "";

  const pushChunk = (s) => {
    const t = s.trim();
    if (t) chunks.push(t);
  };

  for (const raw of sentences) {
    const sentence = raw.trim();
    if (!sentence) continue;
    if (sentence.length <= maxLen) {
      if (current && current.length + 1 + sentence.length > maxLen) {
        pushChunk(current);
        current = sentence;
      } else {
        current = current ? `${current} ${sentence}` : sentence;
      }
      continue;
    }
    if (current) {
      pushChunk(current);
      current = "";
    }
    for (const word of sentence.split(/\s+/)) {
      if (word.length > maxLen) {
        if (current) {
          pushChunk(current);
          current = "";
        }
        for (let i = 0; i < word.length; i += maxLen) {
          chunks.push(word.slice(i, i + maxLen));
        }
      } else if (current && current.length + 1 + word.length > maxLen) {
        pushChunk(current);
        current = word;
      } else {
        current = current ? `${current} ${word}` : word;
      }
    }
  }
  pushChunk(current);
  return chunks;
}

function parseAnswerBlocks(text) {
  const blocks = [];
  const fence = /```(?:([\w+-]+)[ \t]*)?\r?\n?([\s\S]*?)(?:```|$)/g;
  let last = 0;
  let match;
  while ((match = fence.exec(text)) !== null) {
    if (match.index > last) {
      blocks.push({ type: "text", content: text.slice(last, match.index) });
    }
    blocks.push({ type: "code", lang: match[1] || "code", content: match[2].replace(/\r?\n$/, "") });
    last = fence.lastIndex;
  }
  if (last < text.length) {
    blocks.push({ type: "text", content: text.slice(last) });
  }
  return blocks;
}

function CodeFence({ lang, content, caret, isLast }) {
  const [copied, setCopied] = useState(false);

  function copyBlock() {
    navigator.clipboard?.writeText(content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }

  return (
    <div className="code-fence">
      <div className="code-fence-head">
        <span className="lang-badge">{lang}</span>
        {!caret && (
          <button type="button" className="copy-btn dark" onClick={copyBlock}>
            <Icon name="copy" size={12} /> {copied ? "Copied" : "Copy"}
          </button>
        )}
      </div>
      <pre>
        <code>
          {content.split("\n").map((line, idx, arr) => (
            <span key={idx}>
              {highlightLine(line)}
              {idx < arr.length - 1 ? "\n" : ""}
            </span>
          ))}
          {caret && isLast && <span className="caret" />}
        </code>
      </pre>
    </div>
  );
}

function AnswerContent({ text, citations = [], onCite, caret = false }) {
  const blocks = parseAnswerBlocks(text);
  const citationMap = new Map(citations.map((c) => [c.number, c]));

  return (
    <>
      {blocks.map((b, i) => {
        const isLast = i === blocks.length - 1;
        if (b.type === "code") {
          return <CodeFence key={i} lang={b.lang} content={b.content} caret={caret} isLast={isLast} />;
        }
        return (
          <span className="answer-text" key={i}>
            {renderProseSegment(b.content, caret ? null : citationMap, onCite)}
            {caret && isLast && <span className="caret" />}
          </span>
        );
      })}
      {blocks.length === 0 && caret && <span className="caret" />}
    </>
  );
}

function Typed({ text, stopSeq = 0, onTick, onStop, onDone }) {
  const [n, setN] = useState(reduceMotion() ? text.length : 0);
  const nRef = useRef(n);
  const mountStopSeq = useRef(stopSeq);
  const tickRef = useRef(onTick);
  const stopRef = useRef(onStop);
  const doneRef = useRef(onDone);
  useEffect(() => {
    nRef.current = n;
    tickRef.current = onTick;
    stopRef.current = onStop;
    doneRef.current = onDone;
  }, [n, onTick, onStop, onDone]);

  useEffect(() => {
    if (stopSeq !== mountStopSeq.current) {
      stopRef.current?.(text.slice(0, nRef.current));
    }
  }, [stopSeq, text]);

  useEffect(() => {
    if (n >= text.length) {
      doneRef.current();
      return;
    }
    const id = setTimeout(() => {
      setN((v) => Math.min(v + 5, text.length));
      tickRef.current();
    }, 12);
    return () => clearTimeout(id);
  }, [n, text]);

  return <AnswerContent text={text.slice(0, n)} caret />;
}

/* ---------- animated metrics ---------- */

function CountUp({ value }) {
  const [shown, setShown] = useState(() => (reduceMotion() ? value : 0));
  useEffect(() => {
    if (reduceMotion()) return undefined;
    let frame;
    const start = performance.now();
    const step = (now) => {
      const t = Math.min((now - start) / 700, 1);
      setShown(Math.round(value * (1 - (1 - t) ** 3)));
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [value]);
  return reduceMotion() ? value : shown;
}

/* ---------- landing pieces ---------- */

const PIPE_STEPS = [
  ["check", "Checking the repository"],
  ["clone", "Cloning"],
  ["parse", "Reading the code"],
  ["embed", "Creating embeddings"],
  ["save", "Saving"],
];

function Pipeline({ stage = "check", embedDone = 0, embedTotal = 0, embedEta = "", onStop, stopping = false, className = "" }) {
  const [expanded, setExpanded] = useState(false);
  const idx = PIPE_STEPS.findIndex(([id]) => id === stage);
  const activeIdx = idx >= 0 ? idx : 0;
  const [, activeLabel] = PIPE_STEPS[activeIdx];
  const showEmbedBar = stage === "embed" && embedTotal > 0;
  const pct = showEmbedBar ? Math.min(100, Math.round((embedDone / embedTotal) * 100)) : 0;

  const renderStep = ([id, label], i) => {
    const isEmbedProgress = id === "embed" && showEmbedBar;
    const stateClass = i < activeIdx ? "done" : i === activeIdx ? "now" : "";
    return (
      <div key={id} className={`pipe-step ${stateClass}`.trim()}>
        <span className="pipe-dot" />
        <div className="pipe-step-content">
          <div className="pipe-step-line">
            <span>{isEmbedProgress ? `Creating embeddings: ${embedDone} / ${embedTotal}` : label}</span>
            {isEmbedProgress && embedEta && <span className="muted small pipe-eta">{embedEta}</span>}
          </div>
          {isEmbedProgress && (
            <div className="pipe-progress-track" role="progressbar" aria-valuenow={embedDone} aria-valuemin={0} aria-valuemax={embedTotal}>
              <div className="pipe-progress-bar" style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className={className ? `pipeline ${className}` : "pipeline"} role="status" aria-live="polite">
      <div className="pipe-body">
        <div className="pipe-steps">
          {expanded ? PIPE_STEPS.map(renderStep) : renderStep([stage, activeLabel], activeIdx)}
        </div>
        <div className="pipe-actions">
          <button
            type="button"
            className={expanded ? "pipe-toggle-btn open" : "pipe-toggle-btn"}
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-label={expanded ? "Hide indexing steps" : "Show indexing steps"}
            title={expanded ? "Hide steps" : "Show steps"}
          >
            <Icon name="chevronDown" size={15} />
          </button>
          {onStop && (
            <button
              type="button"
              className="search-btn pipe-stop-btn"
              onClick={onStop}
              disabled={stopping}
              aria-label="Stop indexing"
            >
              {stopping ? "Stopping..." : "Stop"}
            </button>
          )}
        </div>
      </div>
      {expanded && (
        onStop && embedTotal > 2000 ? (
          <p className="pipe-warn">This is a large repository. Indexing may take several minutes. You can stop at any time.</p>
        ) : (
          <p className="muted small pipe-note">Large repositories can take a few minutes.</p>
        )
      )}
    </div>
  );
}

const DEMO_CODE = [
  [41, "def create_alert(db, user_id, level, message):"],
  [42, '    """Store an alert and log it."""'],
  [43, "    row = Alert(user_id=user_id, level=level)"],
  [44, "    db.add(row)"],
  [45, '    logger.info("alert saved", extra={"id": row.id})'],
  [46, "    return row"],
];

function Demo() {
  return (
    <div className="demo" role="img" aria-label="Example of an answer next to the code it cites">
      <div className="demo-bar"><i /><i /><i /><span>Example: what you get after indexing</span></div>
      <div className="demo-body">
        <div className="demo-chat">
          <div className="msg-user">How are alerts logged?</div>
          <div className="demo-a">
            <p className="fade" style={{ animationDelay: "0.5s" }}>
              Alerts are saved in <code className="inline-code">create_alert</code>, which adds the row to the database
              and then writes an info log with the new id.{" "}
              <span className="cite-pill inline">[1] alerts/service.py:41</span>
            </p>
          </div>
        </div>
        <div className="demo-code">
          <div className="demo-tab"><Icon name="file" size={14} />alerts/service.py<span className="line-badge">L41–46</span></div>
          <pre className="code-lines">
            {DEMO_CODE.map(([n, t]) => (
              <div className={n === 44 || n === 45 ? "code-line hl" : "code-line"} key={n}>
                <span className="num">{n}</span><span className="line-txt">{highlightLine(t)}</span>
              </div>
            ))}
          </pre>
        </div>
      </div>
    </div>
  );
}

/* ---------- shared UI pieces ---------- */

function Palette({ commands, onClose }) {
  const [text, setText] = useState("");
  const [active, setActive] = useState(0);
  const found = commands.filter((c) => c.label.toLowerCase().includes(text.toLowerCase())).slice(0, 8);
  function onKey(e) {
    if (e.key === "Escape") onClose();
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.min(a + 1, Math.max(found.length - 1, 0))); }
    if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
    if (e.key === "Enter" && found[active]) { found[active].run(); onClose(); }
  }
  return (
    <div className="overlay" onClick={onClose}>
      <div className="palette" role="dialog" aria-label="Quick search" onClick={(e) => e.stopPropagation()}>
        <input
          autoFocus
          value={text}
          placeholder="Jump to a file, function, class, or view..."
          onKeyDown={onKey}
          onChange={(e) => { setText(e.target.value); setActive(0); }}
        />
        <div className="palette-list">
          {found.map((c, i) => (
            <button key={c.id} type="button" className={i === active ? "on" : ""} onMouseEnter={() => setActive(i)} onClick={() => { c.run(); onClose(); }}>
              <span>{c.label}</span>
              <small>{c.hint}</small>
            </button>
          ))}
          {found.length === 0 && <p className="muted pad">No matches</p>}
        </div>
      </div>
    </div>
  );
}

function Modal({ markdown, onClose }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function copyMarkdown() {
    navigator.clipboard?.writeText(markdown);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content"
        role="dialog"
        aria-modal="true"
        aria-labelledby="doc-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3 id="doc-modal-title">Generated Documentation Fix</h3>
          <div className="modal-actions">
            <button type="button" className="copy-btn" onClick={copyMarkdown}>
              <Icon name="copy" size={13} />
              {copied ? "Copied" : "Copy"}
            </button>
            <button type="button" className="modal-close-btn" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
        <div className="modal-body">
          <pre>{markdown}</pre>
        </div>
      </div>
    </div>
  );
}

function summarizeModules(chunks) {
  const paths = indexedFilePaths(chunks);
  const dirs = new Map();
  for (const p of paths) {
    const parts = p.split("/");
    const key = parts.length > 1 ? `${parts[0]}/` : "(root)";
    const entry = dirs.get(key) || { name: key, count: 0, samplePath: p };
    entry.count += 1;
    dirs.set(key, entry);
  }
  return [...dirs.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

function downloadOnboardingGuide(project, chunks, languages, stackItems, topFiles) {
  const modules = summarizeModules(chunks);
  const readmeChunks = chunks.filter((c) => c.path === "README.md");
  const lines = [
    `# ${project.repo} — Onboarding Guide`,
    "",
    "## Project Overview",
    `- **Indexed files:** ${project.files}`,
    `- **Searchable chunks:** ${chunks.length}`,
    `- **Languages:** ${languages.map((l) => `${l.label} (${l.count})`).join(", ") || "N/A"}`,
    "",
    "## Key Modules & Directories",
    ...modules.slice(0, 12).map((m) => `- \`${m.name}\` — ${m.count} file(s)`),
    "",
    "## Detected Dependencies & Stack",
    ...(stackItems.length ? stackItems.map((s) => `- \`${s}\``) : ["- None detected"]),
    "",
    "## Suggested Reading Order",
    ...topFiles.map(([path, count], idx) => `${idx + 1}. \`${path}\` (${count} indexed symbols)`),
    "",
  ];
  if (readmeChunks.length > 0) {
    lines.push("## README Excerpt", "", readmeChunks[0].code.slice(0, 1500), "");
  }
  const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = `${project.repo}-onboarding-guide.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

function ArchitectureView({ project, chunks, languages, stackItems, onOpenModule }) {
  const [subTab, setSubTab] = useState("overview");
  const modules = summarizeModules(chunks);
  const shownModules = modules.slice(0, 8);
  const leftNodes = shownModules.filter((_, i) => i % 2 === 0);
  const rightNodes = shownModules.filter((_, i) => i % 2 === 1);
  const mainModuleNames = shownModules.slice(0, 4).map((m) => m.name.replace(/\/$/, "")).join(", ") || "Core";

  return (
    <div className="arch-pane">
      <div className="arch-grid">
        <div className="arch-main-card">
          <div className="arch-tabs" role="tablist" aria-label="Architecture views">
            {[
              ["overview", "Module Map"],
              ["languages", "Languages"],
              ["deps", "Dependencies"],
            ].map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={subTab === id}
                className={subTab === id ? "arch-tab on" : "arch-tab"}
                onClick={() => setSubTab(id)}
              >
                {label}
              </button>
            ))}
          </div>

          {subTab === "overview" && (
            <div className="arch-diagram">
              <div className="arch-col">
                {leftNodes.map((m) => (
                  <button
                    key={m.name}
                    type="button"
                    className="arch-node"
                    onClick={() => onOpenModule(m)}
                    title={`Open ${m.name} in Files`}
                  >
                    <span>{m.name}</span>
                    <small>{m.count}</small>
                  </button>
                ))}
              </div>

              <div className="arch-center-wrap">
                <div className="arch-root-node">
                  <span>{project.repo}/</span>
                  <small>{project.files} files</small>
                </div>
              </div>

              <div className="arch-col">
                {rightNodes.map((m) => (
                  <button
                    key={m.name}
                    type="button"
                    className="arch-node"
                    onClick={() => onOpenModule(m)}
                    title={`Open ${m.name} in Files`}
                  >
                    <span>{m.name}</span>
                    <small>{m.count}</small>
                  </button>
                ))}
              </div>
            </div>
          )}

          {subTab === "languages" && (
            <div className="arch-subpanel">
              <div className="mix" role="img" aria-label="Share of indexed files by language">
                {languages.map((lang) => (
                  <i
                    key={lang.label}
                    style={{
                      width: `${(lang.count / Math.max(project.files, 1)) * 100}%`,
                      background: lang.color,
                    }}
                    title={`${lang.label}: ${lang.count} files`}
                  />
                ))}
              </div>
              <div className="lang-grid">
                {languages.map((lang) => {
                  const pct = Math.round((lang.count / Math.max(project.files, 1)) * 100);
                  const sampleChunk = chunks.find((c) => c.path === lang.samplePath);
                  return (
                    <button
                      key={lang.label}
                      type="button"
                      className="lang-card"
                      onClick={() => onOpenModule({ name: lang.samplePath, samplePath: lang.samplePath, chunk: sampleChunk })}
                    >
                      <span className="lang-name">
                        <i className="lang-dot" style={{ background: lang.color }} />
                        {lang.label}
                      </span>
                      <span className="lang-count">
                        <b>{lang.count}</b>
                        <small>{pct}%</small>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {subTab === "deps" && (
            <div className="arch-subpanel">
              {stackItems.length > 0 ? (
                <div className="stack-list">
                  {stackItems.map((pkg) => (
                    <span className="stack-pill" key={pkg}>{pkg}</span>
                  ))}
                </div>
              ) : (
                <p className="muted small">No package dependencies or third-party imports were detected in this repository.</p>
              )}
            </div>
          )}
        </div>

        <aside className="arch-side">
          <div className="surface-card arch-summary">
            <h3>Project Summary</h3>
            <div className="summary-rows">
              <div className="summary-row">
                <span className="summary-icon"><Icon name="file" size={16} /></span>
                <div>
                  <small>Total Files</small>
                  <strong>{project.files}</strong>
                </div>
              </div>
              <div className="summary-row">
                <span className="summary-icon"><Icon name="code" size={16} /></span>
                <div>
                  <small>Languages</small>
                  <strong>{languages.slice(0, 3).map((l) => l.label).join(", ") || "Mixed"}</strong>
                </div>
              </div>
              <div className="summary-row">
                <span className="summary-icon"><Icon name="arch" size={16} /></span>
                <div>
                  <small>Main Modules</small>
                  <strong>{mainModuleNames}</strong>
                </div>
              </div>
            </div>
          </div>

          <div className="arch-tip-card">
            <div className="arch-tip-head">
              <Icon name="compass" size={16} />
              <strong>Understand the big picture</strong>
            </div>
            <p>Click any module node to jump directly to its files and symbols in the explorer.</p>
          </div>
        </aside>
      </div>
    </div>
  );
}

function ReviewsBoard({
  kind,
  pr,
  openedPrs,
  skippedIds,
  onSelect,
  onSkip,
  onApprove,
  onCancelScan,
  onStartScan,
}) {
  const [expandedPreview, setExpandedPreview] = useState({});
  const scan = pr?.scan;
  const proposals = pr?.proposals ?? [];
  const results = pr?.results ?? {};
  const isDocsView = kind === "docs";

  const visibleFound = proposals
    .filter((item) => !results[item.id] && !skippedIds[item.id])
    .sort((a, b) => (isDocsView
      ? a.path.localeCompare(b.path) || a.function.localeCompare(b.function)
      : (RISK_RANK[a.risk] ?? 1) - (RISK_RANK[b.risk] ?? 1)));

  const activeProposal =
    (pr?.selected && !results[pr.selected.id] && !skippedIds[pr.selected.id] ? pr.selected : null) ||
    visibleFound[0] ||
    null;

  const running = scan?.status === "running";
  const pct = scan?.total ? Math.min(100, Math.round((scan.checked / scan.total) * 100)) : running ? 0 : 100;
  const showHero = !scan && !pr?.notice && visibleFound.length === 0;

  if (showHero) {
    return (
      <div className="reviews-pane">
        <div className="pr-landing-grid">
          <div className="pr-hero-card">
            <div className="pr-hero-badge">
              <Icon name="wand" size={28} />
            </div>
            <h2>Let&apos;s improve your codebase!</h2>
            <p>
              {isDocsView
                ? "Scan functions missing docstrings or JSDoc comments and draft clean documentation PRs automatically."
                : "Find bugs, missing docs or small tasks, and let the agent draft a pull request for you."}
            </p>
            <div className="pr-hero-actions">
              <button type="button" className="primary pr-hero-btn" onClick={() => onStartScan(kind)}>
                <span>{isDocsView ? "Start Docs Analysis" : "Start Analysis"}</span>
                <Icon name="arrow" size={15} />
              </button>
            </div>
          </div>

          <div className="surface-card pr-activity-card">
            <div className="panel-head">
              <h3>Recent PR Activity</h3>
              <span className="muted small">{openedPrs.length} total</span>
            </div>
            {openedPrs.length > 0 ? (
              <div className="pr-activity-list">
                {openedPrs.slice(0, 6).map((entry) => (
                  <div key={entry.id} className="pr-activity-row">
                    <span className="pr-activity-icon"><Icon name="branch" size={15} /></span>
                    <div className="pr-activity-info">
                      <strong>{entry.title}</strong>
                      <small>{entry.kind === "docs" ? "Docs" : "Bug fix"}</small>
                    </div>
                    <span className={`pr-status-pill ${entry.result?.pr_url ? "open" : "dry"}`}>
                      {entry.result?.pr_url ? "Open" : "Dry run"}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="review-empty">
                No pull requests created yet. Run an analysis to review issues and approve fixes.
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="reviews-pane">
      {scan && (
        <div className="scan-bar" role="status" aria-live="polite">
          <span className="scan-bar-label">
            {running ? "Scanning" : scan.status === "cancelled" ? "Scan stopped" : "Scan complete"}
          </span>
          <div className="scan-bar-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
            <i className={running ? "running" : ""} style={{ width: `${pct}%` }} />
          </div>
          <span className="scan-bar-meta">
            {scan.checked} of {scan.total || "…"} functions
            {running && scan.eta != null ? ` · ${fmtEta(scan.eta)}` : ""}
          </span>
          {running && (
            <button type="button" className="scan-stop-btn" onClick={onCancelScan}>
              Stop
            </button>
          )}
        </div>
      )}

      {pr?.notice && (
        <div className={pr.isError ? "review-notice err" : "review-notice"} role="status">
          {pr.notice}
        </div>
      )}

      {!running && scan?.message && visibleFound.length === 0 && !pr?.notice && (
        <div className={scan.failed || scan.status === "cancelled" ? "review-notice err" : "review-notice"} role="status">
          {scan.message}
        </div>
      )}

      <div className="reviews-board">
        {/* Column 1: Found */}
        <section className="review-col" aria-label="Found">
          <div className="review-col-head">
            <h3>Found</h3>
            <span className="review-col-count">{visibleFound.length}</span>
          </div>
          <div className="review-col-list">
            {visibleFound.map((item) => {
              const risk = item.risk || "Medium";
              const isDocs = item.kind === "docs";
              const line = diffFirstLine(item.diff);
              const isActive = activeProposal?.id === item.id;
              const headline = isDocs
                ? `Add ${item.path.endsWith(".py") ? "docstring" : "JSDoc"} to ${item.function}`
                : item.explanation?.cause || item.title;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={isActive ? "review-card active" : "review-card"}
                  onClick={() => onSelect(item)}
                >
                  <span className={`review-badge ${isDocs ? "docs" : risk.toLowerCase()}`}>
                    {isDocs ? "DOCS" : risk.toUpperCase()}
                  </span>
                  <span className="review-card-title">{headline}</span>
                  <span className="review-card-loc">
                    {item.path}{line ? `:${line}` : ""} · {item.function}
                  </span>
                </button>
              );
            })}
            {visibleFound.length === 0 && (
              <div className="review-empty">
                {running
                  ? "Scanning functions… matches will appear here as they are ready."
                  : scan
                    ? "No pending items in this scan."
                    : isDocsView
                      ? <>Click <b>Suggest docs</b> in the center to find undocumented functions.</>
                      : <>Click <b>Find a bug fix</b> in the center to scan for bugs.</>}
              </div>
            )}
          </div>
        </section>

        {/* Column 2: Proposed fix / Proposed doc */}
        <section className="review-col" aria-label={isDocsView ? "Proposed doc" : "Proposed fix"}>
          <div className="review-col-head">
            <h3>{isDocsView ? "Proposed doc" : "Proposed fix"}</h3>
            <span className="review-col-count">{activeProposal ? 1 : 0}</span>
          </div>
          {activeProposal ? (
            <div className="proposed-card">
              <div className="proposed-head">
                <p className="proposed-title">
                  {activeProposal.explanation?.fix_summary || activeProposal.title}
                </p>
                {activeProposal.explanation?.impact && (
                  <p className="proposed-detail">{activeProposal.explanation.impact}</p>
                )}
                {activeProposal.kind === "docs" && (
                  <p className="proposed-detail">{activeProposal.path} · {activeProposal.function}</p>
                )}
              </div>

              <div className="review-diff" aria-label="Proposed diff">
                {diffDisplayLines(activeProposal.diff).map((line, i) => (
                  <div
                    key={i}
                    className={
                      line.startsWith("+")
                        ? "d-add"
                        : line.startsWith("-")
                          ? "d-del"
                          : line.startsWith("@@")
                            ? "d-hunk"
                            : "d-ctx"
                    }
                  >
                    {line || " "}
                  </div>
                ))}
              </div>

              <div className="proposed-actions">
                <button
                  type="button"
                  className="primary"
                  onClick={() => onApprove(activeProposal)}
                  disabled={pr?.busy}
                >
                  {pr?.busy ? "Working..." : "Approve"}
                </button>
                <button
                  type="button"
                  onClick={() => onSkip(activeProposal)}
                  disabled={pr?.busy}
                >
                  Skip
                </button>
              </div>
              <p className="proposed-note">
                {activeProposal.dry_run
                  ? "Dry run: approving previews the PR without pushing to GitHub."
                  : "Approving creates a branch and opens a pull request on GitHub."}
              </p>
            </div>
          ) : (
            <div className="review-empty">
              {running
                ? "Waiting for a proposal to review…"
                : isDocsView
                  ? "Select a function on the left or start a documentation scan."
                  : "Select a finding on the left or run a new scan."}
              {!running && (
                <div style={{ marginTop: 12 }}>
                  <button type="button" className="primary" onClick={() => onStartScan(kind)}>
                    {isDocsView ? "Suggest docs" : "Find a bug fix"}
                  </button>
                </div>
              )}
            </div>
          )}
        </section>

        {/* Column 3: Pull request opened */}
        <section className="review-col" aria-label="Pull request opened">
          <div className="review-col-head">
            <h3>Pull request opened</h3>
            <span className="review-col-count">{openedPrs.length}</span>
          </div>
          <div className="review-col-list">
            {openedPrs.map((entry) => {
              const showBody = !!expandedPreview[entry.id];
              return (
                <div key={entry.id} className="opened-card">
                  <div className="opened-title">{entry.title}</div>
                  <div className="opened-meta">
                    {entry.kind === "docs" ? "Docs" : "Bug fix"} ·{" "}
                    {entry.result.pr_url ? "opened by you on GitHub" : "dry run approved"}
                  </div>
                  {entry.result.pr_url ? (
                    <a
                      className="opened-link"
                      href={entry.result.pr_url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      View pull request
                    </a>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="opened-link-btn"
                        onClick={() => setExpandedPreview((m) => ({ ...m, [entry.id]: !showBody }))}
                      >
                        {showBody ? "Hide PR preview" : "View PR preview"}
                      </button>
                      {showBody && entry.result.body && (
                        <pre className="opened-body">{entry.result.body}</pre>
                      )}
                    </>
                  )}
                </div>
              );
            })}
            {openedPrs.length === 0 && (
              <div className="review-empty">
                Approved changes appear here with a link to the opened pull request.
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

function GitHubIcon({ size = 18 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z" />
    </svg>
  );
}

function LoginIllustration() {
  return (
    <svg className="auth-art" viewBox="0 0 490 235" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="laptopScreen" x1="56" y1="74" x2="215" y2="170" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1B153D" />
          <stop offset="100%" stopColor="#312770" />
        </linearGradient>
        <linearGradient id="laptopRim" x1="58" y1="68" x2="210" y2="154" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#43389C" />
          <stop offset="100%" stopColor="#261E58" />
        </linearGradient>
        <linearGradient id="laptopBase" x1="76" y1="162" x2="262" y2="200" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#9A8EFC" />
          <stop offset="100%" stopColor="#6555EE" />
        </linearGradient>
        <linearGradient id="chatBubble" x1="158" y1="36" x2="238" y2="104" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#7C6EFA" />
          <stop offset="100%" stopColor="#5647E4" />
        </linearGradient>
        <filter id="cardDrop" x="-20%" y="-20%" width="145%" height="155%">
          <feDropShadow dx="0" dy="8" stdDeviation="8" floodColor="#5E50EE" floodOpacity="0.16" />
        </filter>
        <filter id="bubbleDrop" x="-20%" y="-20%" width="145%" height="155%">
          <feDropShadow dx="0" dy="6" stdDeviation="6" floodColor="#4338CA" floodOpacity="0.28" />
        </filter>
      </defs>

      {/* soft floor glow */}
      <ellipse cx="222" cy="196" rx="192" ry="26" fill="#C4B5FD" opacity="0.42" />

      {/* faint orbital ring */}
      <path d="M40 144 C 110 72, 295 56, 405 118" stroke="#B6A8FA" strokeWidth="1.5" strokeDasharray="3 4" opacity="0.7" />
      <path d="M56 172 C 138 206, 298 188, 378 144" stroke="#B6A8FA" strokeWidth="1.3" opacity="0.45" />

      {/* laptop lid outer frame */}
      <path d="M74 74 C74 69 78 65 83 64 L204 45 C209 44 214 48 214 53 L214 146 L74 169 Z" fill="url(#laptopRim)" />
      {/* laptop screen */}
      <path d="M81 76 L206 56 L206 141 L81 161 Z" fill="url(#laptopScreen)" />
      {/* code lines on screen */}
      <rect x="93" y="83" width="44" height="5" rx="2.5" fill="#A78BFA" />
      <rect x="142" y="75" width="30" height="5" rx="2.5" fill="#38BDF8" />
      <rect x="98" y="95" width="58" height="4.5" rx="2.2" fill="#E0E7FF" opacity="0.88" />
      <rect x="98" y="106" width="40" height="4.5" rx="2.2" fill="#6EE7B7" />
      <rect x="143" y="99" width="38" height="4.5" rx="2.2" fill="#FDE68A" />
      <rect x="93" y="119" width="68" height="4.5" rx="2.2" fill="#C4B5FD" opacity="0.74" />
      <rect x="98" y="130" width="48" height="4.5" rx="2.2" fill="#E0E7FF" opacity="0.68" />
      <rect x="93" y="142" width="34" height="4.5" rx="2.2" fill="#F472B6" opacity="0.85" />

      {/* laptop keyboard base */}
      <path d="M74 169 L214 146 L272 172 L134 201 Z" fill="url(#laptopBase)" />
      <path d="M74 169 L134 201 L134 207 L74 175 Z" fill="#4E40CF" />
      <path d="M134 201 L272 172 L272 178 L134 207 Z" fill="#5E4FE8" />
      {/* keyboard keys block */}
      <path d="M107 169 L201 153 L236 168 L142 186 Z" fill="#4639BD" opacity="0.52" />
      <path d="M118 171 L204 156 M126 176 L212 161 M134 181 L220 166" stroke="#8E81FB" strokeWidth="1.2" opacity="0.45" />
      {/* trackpad */}
      <path d="M174 181 L206 174 L219 180 L187 187 Z" fill="#ABA1FC" opacity="0.8" />

      {/* floating purple chat bubble */}
      <g transform="translate(154, 34)" filter="url(#bubbleDrop)">
        <rect x="0" y="0" width="88" height="54" rx="14" fill="url(#chatBubble)" />
        <path d="M18 52 L11 65 L32 52 Z" fill="#5849E5" />
        <rect x="15" y="16" width="50" height="6" rx="3" fill="#FFFFFF" opacity="0.94" />
        <rect x="15" y="29" width="34" height="6" rx="3" fill="#DDD6FE" opacity="0.88" />
      </g>

      {/* floating GitHub card */}
      <g transform="translate(274, 24) rotate(-3)" filter="url(#cardDrop)">
        <rect x="0" y="0" width="60" height="60" rx="15" fill="#FFFFFF" stroke="#ECE9FA" strokeWidth="1.2" />
        <path
          transform="translate(16, 16)"
          fill="#1B173D"
          d="M14 2C7.37 2 2 7.38 2 14.02c0 5.31 3.44 9.81 8.21 11.4.6.11.82-.26.82-.58 0-.29-.01-1.04-.02-2.04-3.34.72-4.04-1.61-4.04-1.61-.55-1.39-1.33-1.76-1.33-1.76-1.09-.74.08-.73.08-.73 1.2.08 1.84 1.24 1.84 1.24 1.07 1.84 2.81 1.31 3.49 1 .11-.78.42-1.31.76-1.61-2.66-.3-5.46-1.33-5.46-5.94 0-1.31.47-2.38 1.24-3.22-.12-.3-.54-1.53.12-3.18 0 0 1.01-.32 3.3 1.23a11.47 11.47 0 016 0c2.29-1.55 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.77.84 1.23 1.91 1.23 3.22 0 4.62-2.81 5.63-5.48 5.93.43.37.81 1.1.81 2.22 0 1.61-.01 2.9-.01 3.3 0 .32.22.7.83.58A12.02 12.02 0 0026 14.02C26 7.38 20.63 2 14 2z"
        />
      </g>

      {/* floating Folder card */}
      <g transform="translate(348, 56) rotate(3)" filter="url(#cardDrop)">
        <rect x="0" y="0" width="64" height="54" rx="15" fill="#FFFFFF" stroke="#ECE9FA" strokeWidth="1.2" />
        <path d="M16 19a3 3 0 013-3h6.5l3 3H43a3 3 0 013 3v13a3 3 0 01-3 3H19a3 3 0 01-3-3V19z" fill="#8B7FF9" />
        <path d="M16 23h30v12a3 3 0 01-3 3H19a3 3 0 01-3-3V23z" fill="#6354EE" />
      </g>

      {/* floating PR Ready! badge */}
      <g transform="translate(276, 114)" filter="url(#cardDrop)">
        <rect x="0" y="0" width="144" height="46" rx="14" fill="#FFFFFF" stroke="#ECE9FA" strokeWidth="1.2" />
        <circle cx="24" cy="23" r="11.5" fill="#16A34A" />
        <path d="M19 23.3l3.2 3.2 5.8-6.2" stroke="#FFFFFF" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
        <text x="44" y="27.5" fill="#14112B" fontFamily="Inter, sans-serif" fontSize="14" fontWeight="700">PR Ready!</text>
      </g>

      {/* decorative sparkles */}
      <path d="M316 14 L318.2 20.5 L324.5 22.5 L318.2 24.5 L316 31 L313.8 24.5 L307.5 22.5 L313.8 20.5 Z" fill="#A78BFA" opacity="0.9" />
      <circle cx="52" cy="128" r="3" fill="#A78BFA" opacity="0.65" />
    </svg>
  );
}

function GitHubChip({ me, onSignOut, theme, onToggleTheme, onSwitchRepo }) {
  const [open, setOpen] = useState(false);
  const [failedAvatarUrl, setFailedAvatarUrl] = useState(null);
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!me) return null;
  if (me.logged_in) {
    const initial = (me.login || "U")[0].toUpperCase();
    const showAvatar = Boolean(me.avatar && failedAvatarUrl !== me.avatar);
    const displayName = me.name || me.login || "Account";

    return (
      <div className="gh-menu-wrap" ref={wrapRef}>
        <button
          type="button"
          className={open ? "gh-profile-btn open" : "gh-profile-btn"}
          onClick={() => setOpen((v) => !v)}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`Profile menu for ${displayName}`}
          title={displayName}
        >
          {showAvatar ? (
            <img
              className="gh-avatar"
              src={me.avatar}
              alt=""
              onError={() => setFailedAvatarUrl(me.avatar)}
            />
          ) : (
            <span className="gh-avatar-badge" aria-hidden="true">{initial}</span>
          )}
        </button>

        {open && (
          <div className="gh-menu" role="menu" aria-label="Profile options">
            <div className="gh-menu-head">
              {showAvatar ? (
                <img className="gh-avatar lg" src={me.avatar} alt="" />
              ) : (
                <span className="gh-avatar-badge lg" aria-hidden="true">{initial}</span>
              )}
              <div className="gh-menu-identity">
                <strong className="gh-menu-name">{displayName}</strong>
                <span className="gh-menu-sub">@{me.login} · GitHub</span>
              </div>
            </div>

            <div className="gh-menu-list">
              {me.login && (
                <a
                  role="menuitem"
                  className="gh-menu-item"
                  href={`https://github.com/${encodeURIComponent(me.login)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => setOpen(false)}
                >
                  <Icon name="user" size={15} />
                  <span>GitHub profile</span>
                  <span className="gh-menu-trail"><Icon name="external" size={13} /></span>
                </a>
              )}

              {onSwitchRepo && (
                <button
                  type="button"
                  role="menuitem"
                  className="gh-menu-item"
                  onClick={() => {
                    setOpen(false);
                    onSwitchRepo();
                  }}
                >
                  <Icon name="home" size={15} />
                  <span>Switch repository</span>
                </button>
              )}

              {onToggleTheme && (
                <button
                  type="button"
                  role="menuitem"
                  className="gh-menu-item"
                  onClick={() => {
                    setOpen(false);
                    onToggleTheme();
                  }}
                >
                  <Icon name={theme === "dark" ? "sun" : "moon"} size={15} />
                  <span>{theme === "dark" ? "Light mode" : "Dark mode"}</span>
                </button>
              )}
            </div>

            <div className="gh-menu-sep" role="separator" />

            <div className="gh-menu-list">
              <button
                type="button"
                role="menuitem"
                className="gh-menu-item danger"
                onClick={() => {
                  setOpen(false);
                  onSignOut();
                }}
              >
                <Icon name="logout" size={15} />
                <span>Sign out</span>
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }
  return (
    <a
      className={me.configured ? "search-btn gh-btn" : "search-btn gh-btn off"}
      href={me.configured ? `${API}/auth/login` : undefined}
      title={me.configured ? "Sign in to use private repositories and open pull requests" : "Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET on the backend first"}
      aria-disabled={!me.configured}
    >
      <Icon name="branch" size={14} />
      <span>Sign in with GitHub</span>
    </a>
  );
}

function CodeBlock({ chunk }) {
  return (
    <pre className="code-lines">
      {chunk.code.split("\n").map((line, i) => (
        <div className="code-line" key={i}>
          <span className="num">{chunk.start_line + i}</span>
          <span className="line-txt">{highlightLine(line)}</span>
        </div>
      ))}
    </pre>
  );
}

function CodeViewer({ chunk, activeKey, onClose }) {
  const [copied, setCopied] = useState(false);

  function copyCode() {
    if (!chunk?.code) return;
    navigator.clipboard?.writeText(chunk.code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }

  return (
    <aside className="viewer-pane" aria-label="Code viewer">
      <div className="viewer-head">
        <div className="viewer-meta">
          <div className="viewer-path">
            <Icon name="file" size={14} />
            <span>{chunk ? chunk.path : "No file selected"}</span>
            {chunk && <span className="line-badge">L{chunk.start_line}–{chunk.end_line}</span>}
          </div>
          <span className="viewer-sub">
            {chunk ? chunk.symbol : "Select a file or citation"}
          </span>
        </div>
        <div className="viewer-actions">
          {chunk && (
            <button type="button" className="copy-btn dark" onClick={copyCode}>
              <Icon name="copy" size={13} />
              {copied ? "Copied" : "Copy"}
            </button>
          )}
          {onClose && (
            <button type="button" className="copy-btn dark icon-only" onClick={onClose} aria-label="Close code viewer" title="Hide code viewer">
              <Icon name="close" size={14} />
            </button>
          )}
        </div>
      </div>

      <div className="viewer-body" key={activeKey}>
        {chunk ? (
          <CodeBlock chunk={chunk} />
        ) : (
          <div className="viewer-empty">
            <Icon name="code" size={24} />
            <p>Select a file or citation to inspect its code.</p>
          </div>
        )}
      </div>
    </aside>
  );
}

function groupChatsByDate(items) {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000;
  const yesterdayStart = todayStart - 86400;
  const weekStart = todayStart - 7 * 86400;
  const groups = [
    { label: "Today", items: [] },
    { label: "Yesterday", items: [] },
    { label: "Previous 7 days", items: [] },
    { label: "Older", items: [] },
  ];
  for (const item of items) {
    const ts = Number(item.updated || 0);
    if (ts >= todayStart) groups[0].items.push(item);
    else if (ts >= yesterdayStart) groups[1].items.push(item);
    else if (ts >= weekStart) groups[2].items.push(item);
    else groups[3].items.push(item);
  }
  return groups.filter((g) => g.items.length > 0);
}

function formatChatTimestamp(ts) {
  if (!ts) return "";
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000;
  const val = Number(ts);
  const d = new Date(val * 1000);
  if (val >= todayStart) {
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function ChatHistoryDrawer({
  chats,
  chatId,
  loading,
  error,
  onClose,
  onSelect,
  onRename,
  onDelete,
}) {
  const [query, setQuery] = useState("");
  const [renamingId, setRenamingId] = useState(null);
  const [renameValue, setRenameValue] = useState("");
  const searchRef = useRef(null);
  const renameInputRef = useRef(null);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  useEffect(() => {
    if (renamingId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingId]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") {
        if (renamingId) {
          setRenamingId(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [renamingId, onClose]);

  const q = query.trim().toLowerCase();
  const filtered = q
    ? chats.filter((c) => (c.title || "New chat").toLowerCase().includes(q))
    : chats;
  const grouped = groupChatsByDate(filtered);

  return (
    <div className="history-overlay" onClick={onClose}>
      <aside
        className="history-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Chat history"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="history-head">
          <h2>Chat history</h2>
          <button
            type="button"
            className="history-icon-btn"
            onClick={onClose}
            aria-label="Close chat history"
            title="Close"
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="history-search">
          <Icon name="search" size={14} />
          <input
            ref={searchRef}
            type="search"
            aria-label="Search conversations"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search conversations..."
          />
        </div>

        <div className="history-body">
          {error && <p className="error history-error" role="alert">{error}</p>}

          {loading && chats.length === 0 ? (
            <p className="muted small history-empty">Loading conversations...</p>
          ) : chats.length === 0 ? (
            <p className="muted small history-empty">No conversations yet. Ask a question to start one.</p>
          ) : grouped.length === 0 ? (
            <p className="muted small history-empty">No matching conversations.</p>
          ) : (
            grouped.map((group) => (
              <div className="history-group" key={group.label}>
                <h3 className="history-group-title">{group.label}</h3>
                <div className="history-group-list">
                  {group.items.map((c) => {
                    const active = c.id === chatId;
                    const title = c.title || "New chat";
                    if (renamingId === c.id) {
                      return (
                        <form
                          key={c.id}
                          className={active ? "history-row active" : "history-row"}
                          onSubmit={(e) => {
                            e.preventDefault();
                            setRenamingId(null);
                            onRename(c, renameValue);
                          }}
                        >
                          <input
                            ref={renameInputRef}
                            className="history-rename-input"
                            aria-label="Rename conversation"
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                e.preventDefault();
                                e.stopPropagation();
                                setRenamingId(null);
                              }
                            }}
                          />
                          <div className="history-row-actions">
                            <button type="submit" className="history-icon-btn" aria-label="Save title" title="Save">
                              <Icon name="check" size={14} />
                            </button>
                            <button
                              type="button"
                              className="history-icon-btn"
                              aria-label="Cancel rename"
                              title="Cancel"
                              onClick={() => setRenamingId(null)}
                            >
                              <Icon name="close" size={14} />
                            </button>
                          </div>
                        </form>
                      );
                    }
                    return (
                      <div key={c.id} className={active ? "history-row active" : "history-row"}>
                        <button
                          type="button"
                          className="history-row-main"
                          onClick={() => onSelect(c.id)}
                          title={title}
                        >
                          <span className="history-row-title">{title}</span>
                          <span className="history-row-time">{formatChatTimestamp(c.updated)}</span>
                        </button>
                        <div className="history-row-actions">
                          <button
                            type="button"
                            className="history-icon-btn"
                            aria-label={`Rename ${title}`}
                            title="Rename"
                            onClick={() => {
                              setRenamingId(c.id);
                              setRenameValue(title);
                            }}
                          >
                            <Icon name="edit" size={14} />
                          </button>
                          <button
                            type="button"
                            className="history-icon-btn danger"
                            aria-label={`Delete ${title}`}
                            title="Delete"
                            onClick={() => onDelete(c)}
                          >
                            <Icon name="trash" size={14} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>
      </aside>
    </div>
  );
}

/* ---------- app ---------- */

const MAX_VOICE_DURATION_SEC = 120;
const MIN_VOICE_BLOB_BYTES = 1024;
const MIN_VOICE_LEVEL = 0.02;
const VOICE_LEVEL_INTERVAL_MS = 50;
const VOICE_MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];

function getSpeechRecognitionAPI() {
  if (typeof window === "undefined") return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function hasMediaRecorderSupport() {
  return (
    typeof window !== "undefined" &&
    typeof window.MediaRecorder === "function" &&
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function"
  );
}

function pickVoiceMimeType() {
  if (typeof window === "undefined" || typeof window.MediaRecorder !== "function") return "";
  if (typeof window.MediaRecorder.isTypeSupported !== "function") return "";
  return VOICE_MIME_TYPES.find((type) => window.MediaRecorder.isTypeSupported(type)) || "";
}

function formatVoiceElapsed(seconds) {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

const speechSupported =
  typeof window !== "undefined" && "speechSynthesis" in window && typeof window.SpeechSynthesisUtterance === "function";
const isAndroidVoice =
  typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent || "");

function resolveVoiceLang(forceFallback = false) {
  if (forceFallback || typeof navigator === "undefined") return "en-US";
  const langs = Array.isArray(navigator.languages) ? navigator.languages : [];
  const raw = (navigator.language || langs[0] || "").trim();
  if (!raw) return "en-US";
  if (raw.toLowerCase() === "en") {
    const regional = langs.find((l) => /^en[-_]/i.test(l));
    return regional || "en-US";
  }
  return raw;
}

function joinVoiceParts(base, spoken) {
  const left = (base || "").trimEnd();
  const right = (spoken || "").trim();
  if (!left) return right;
  if (!right) return left;
  if (/^[,.;:!?)\]]/.test(right)) return `${left}${right}`;
  return `${left} ${right}`;
}

function extractSpeechTranscript(result) {
  if (!result) return "";
  for (let i = 0; i < result.length; i += 1) {
    const text = (result[i]?.transcript || "").trim();
    if (text) return text;
  }
  return "";
}

export default function App() {
  const [url, setUrl] = useState("");
  const [project, setProject] = useState(null);
  const [tab, setTab] = useState("ask");
  const [sidebarOpen, setSidebarOpen] = useState(() => load("sidebarOpen", false));
  const [theme, setTheme] = useState(() => load("theme", null) || "light");
  const [recent, setRecent] = useState(() => load("recent", []));
  const [palette, setPalette] = useState(false);
  const [selected, setSelected] = useState(null);
  const [showViewer, setShowViewer] = useState(false);
  const [showExplorerViewer, setShowExplorerViewer] = useState(true);
  const [filter, setFilter] = useState("");
  const [question, setQuestion] = useState("");
  const [chats, setChats] = useState([]);
  const [chatId, setChatId] = useState(null);
  const [chatLoaded, setChatLoaded] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [history, setHistory] = useState([]);
  const [expandedCites, setExpandedCites] = useState({});
  const [typingId, setTypingId] = useState(null);
  const [stopSeq, setStopSeq] = useState(0);
  const [indexing, setIndexing] = useState(false);
  const [openingRepo, setOpeningRepo] = useState("");
  const [indexedRepos, setIndexedRepos] = useState([]);
  const [reindexing, setReindexing] = useState(false);
  const [indexStage, setIndexStage] = useState("check");
  const [embedProgress, setEmbedProgress] = useState({ done: 0, total: 0, startedAt: null, etaText: "" });
  const [indexStopping, setIndexStopping] = useState(false);
  const [indexNotice, setIndexNotice] = useState("");
  const [reindexNotice, setReindexNotice] = useState("");
  const [asking, setAsking] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [editText, setEditText] = useState("");
  const [failedEdit, setFailedEdit] = useState(null);
  const [copiedMsgId, setCopiedMsgId] = useState(null);
  const [copiedAnswerId, setCopiedAnswerId] = useState(null);
  const [speakingId, setSpeakingId] = useState(null);
  const [confirmRetryId, setConfirmRetryId] = useState(null);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [voiceElapsed, setVoiceElapsed] = useState(0);
  const [voiceMode, setVoiceMode] = useState(null);
  const [voiceLevel, setVoiceLevel] = useState(0);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [docDraft, setDocDraft] = useState(null);
  const [drafting, setDrafting] = useState(false);
  const [error, setError] = useState("");
  const [reviewTab, setReviewTab] = useState("fix");
  const [prs, setPrs] = useState({ fix: null, docs: null });
  const [openedPrs, setOpenedPrs] = useState([]);
  const [skippedIds, setSkippedIds] = useState({});
  const [me, setMe] = useState(null);
  const [myRepos, setMyRepos] = useState([]);
  const [myReposLoading, setMyReposLoading] = useState(false);
  const [myReposError, setMyReposError] = useState("");
  const [meLoaded, setMeLoaded] = useState(false);
  const scanSeen = useRef({ fix: 0, docs: 0 });
  const scanBusy = useRef({ fix: false, docs: false });
  const [entered, setEntered] = useState(() => {
    try { return localStorage.getItem("entered") === "1"; } catch { return false; }
  });
  const authFailed = new URLSearchParams(window.location.search).get("auth") === "failed";

  function continueAsGuest() {
    try { localStorage.setItem("entered", "1"); } catch { /* storage unavailable */ }
    setEntered(true);
  }
  const chatEnd = useRef(null);
  const threadRef = useRef(null);
  const stickToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const autoScrollingRef = useRef(false);
  const autoScrollTimerRef = useRef(null);
  const askAbortRef = useRef(null);
  const mountedRef = useRef(true);
  const voiceForceWebSpeechRef = useRef(false);
  const voiceStartingRef = useRef(false);
  const voiceStreamRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const mediaChunksRef = useRef([]);
  const mediaRecorderAbortedRef = useRef(false);
  const voiceTimerIntervalRef = useRef(null);
  const voiceAutoStopTimerRef = useRef(null);
  const voiceAudioCtxRef = useRef(null);
  const voiceSourceRef = useRef(null);
  const voiceAnalyserRef = useRef(null);
  const voiceAnalyserDataRef = useRef(null);
  const voiceLevelTimerRef = useRef(null);
  const voicePeakLevelRef = useRef(0);
  const voiceLevelMonitoredRef = useRef(false);
  const transcribeAbortRef = useRef(null);
  const recognitionRef = useRef(null);
  const voiceActiveRef = useRef(false);
  const voiceStoppingRef = useRef(false);
  const voiceBaseRef = useRef("");
  const voiceInterimRef = useRef("");
  const voiceSessionTextRef = useRef("");
  const voiceFinalizedMapRef = useRef(new Map());
  const voiceSkippedIndicesRef = useRef(new Set());
  const voiceSeenLenRef = useRef(0);
  const voiceNoSpeechCountRef = useRef(0);
  const voiceRapidEndCountRef = useRef(0);
  const voiceLangFallbackRef = useRef(false);
  const voiceRestartTimerRef = useRef(null);
  const voiceStopTimerRef = useRef(null);
  const questionInputRef = useRef(null);
  const historyBtnRef = useRef(null);
  const saveTimerRef = useRef(null);
  const loadedChatIdRef = useRef(null);
  const skipNextSaveRef = useRef(false);
  const pendingSaveRef = useRef(false);
  const chatLoadSeqRef = useRef(0);
  const indexJobIdRef = useRef(null);
  const indexPollRunRef = useRef(0);
  const indexCancelQueuedRef = useRef(false);
  const reindexNoticeTimerRef = useRef(null);
  const pendingTitleRef = useRef(null);
  const editBoxRef = useRef(null);
  const copiedMsgTimerRef = useRef(null);
  const copiedAnswerTimerRef = useRef(null);
  const speechSessionRef = useRef(0);
  const retryBackupRef = useRef(null);
  const startupAttemptedRef = useRef(false);
  const startupReadyRef = useRef(false);
  const lastRouteRef = useRef({ repo: null, tab: null, file: "", line: null, chat: null });
  const suppressHashSyncRef = useRef(false);
  const pendingChatIdRef = useRef(null);
  const routeStateRef = useRef({ project: null, meLoaded: false, entered: false, chatId: null });

  async function saveChatMessages(targetId, snapshot) {
    pendingSaveRef.current = false;
    const title = pendingTitleRef.current;
    pendingTitleRef.current = null;
    try {
      const payload = title ? { messages: snapshot, title } : { messages: snapshot };
      const res = await put(`/chats/${encodeURIComponent(targetId)}`, payload);
      if (res?.title) {
        setChats((list) => list.map((c) => (
          c.id === targetId ? { ...c, title: res.title, updated: Date.now() / 1000 } : c
        )));
      }
    } catch (err) {
      setError(err.message);
    }
  }

  async function flushPendingSave() {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (pendingSaveRef.current && loadedChatIdRef.current && !asking && typingId === null) {
      await saveChatMessages(loadedChatIdRef.current, history.slice(-200));
    } else {
      pendingSaveRef.current = false;
    }
  }

  useEffect(() => {
    const repo = project?.repo;
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    pendingSaveRef.current = false;
    setHistoryOpen(false);
    setHistoryError("");

    if (!repo) {
      setChats([]);
      setChatId(null);
      setChatLoaded(false);
      loadedChatIdRef.current = null;
      return undefined;
    }

    let cancelled = false;
    const seq = ++chatLoadSeqRef.current;
    loadedChatIdRef.current = null;
    skipNextSaveRef.current = false;
    setChatLoaded(false);
    setChats([]);
    setChatId(null);
    setHistory([]);
    setExpandedCites({});
    setTypingId(null);

    const restoreChatId = pendingChatIdRef.current;
    pendingChatIdRef.current = null;

    (async () => {
      try {
        const list = await get(`/chats?repo=${encodeURIComponent(repo)}`);
        if (cancelled || seq !== chatLoadSeqRef.current) return;
        setChats(list);
        const targetChat = restoreChatId ? list.find((c) => c.id === restoreChatId) : null;
        if (!targetChat) {
          loadedChatIdRef.current = null;
          setChatId(null);
          setHistory([]);
          setChatLoaded(true);
          return;
        }
        const detail = await get(`/chats/${encodeURIComponent(targetChat.id)}`);
        if (cancelled || seq !== chatLoadSeqRef.current) return;
        skipNextSaveRef.current = true;
        loadedChatIdRef.current = detail.id;
        setChatId(detail.id);
        setHistory(detail.messages ?? []);
        setChatLoaded(true);
      } catch (err) {
        if (!cancelled) setError(err.message);
      }
    })();

    return () => { cancelled = true; };
  }, [project?.repo]);

  useEffect(() => {
    if (!project?.repo || !chatId || !chatLoaded || loadedChatIdRef.current !== chatId) return undefined;
    if (history.length === 0) return undefined;
    if (asking || typingId !== null) return undefined;
    if (skipNextSaveRef.current) {
      skipNextSaveRef.current = false;
      return undefined;
    }
    pendingSaveRef.current = true;
    const targetId = chatId;
    const snapshot = history.slice(-200);
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      saveChatMessages(targetId, snapshot);
    }, 800);
    return () => {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    };
  }, [history, asking, typingId, chatId, chatLoaded, project?.repo]);

  function refreshIndexedRepos() {
    return get("/repos").then(setIndexedRepos).catch(() => {});
  }

  function refreshMyRepos() {
    setMyReposLoading(true);
    setMyReposError("");
    return get("/auth/repos")
      .then((rows) => setMyRepos(Array.isArray(rows) ? rows : []))
      .catch((err) => setMyReposError(err.message || "Could not load your GitHub repositories."))
      .finally(() => setMyReposLoading(false));
  }

  useEffect(() => {
    get("/auth/me")
      .then((m) => {
        setMe(m);
        if (m.logged_in) {
          try { localStorage.setItem("entered", "1"); } catch { /* storage unavailable */ }
          setEntered(true);
          refreshMyRepos();
        }
      })
      .catch(() => {})
      .finally(() => setMeLoaded(true));
  }, []);

  useEffect(() => {
    if (!meLoaded) return;
    refreshIndexedRepos();
  }, [meLoaded, me?.logged_in]);

  async function signOut() {
    await post("/auth/logout", {}).catch(() => {});
    try { localStorage.removeItem("entered"); } catch { /* storage unavailable */ }
    save("lastRepo", null);
    startupAttemptedRef.current = false;
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    setMe((m) => ({ ...m, logged_in: false, login: null, avatar: null }));
    setMyRepos([]);
    setMyReposLoading(false);
    setMyReposError("");
    setEntered(false);
    reset({ fromPop: true });
  }

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  function toggleTheme() {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    save("theme", next);
  }

  function toggleSidebar() {
    setSidebarOpen((v) => {
      const next = !v;
      save("sidebarOpen", next);
      return next;
    });
  }

  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const scrollToBottom = (smooth = false) => {
    const el = threadRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    setShowScrollBtn(false);
    if (smooth && !reduceMotion()) {
      autoScrollingRef.current = true;
      clearTimeout(autoScrollTimerRef.current);
      autoScrollTimerRef.current = setTimeout(() => {
        autoScrollingRef.current = false;
      }, 500);
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      autoScrollingRef.current = false;
      el.scrollTop = el.scrollHeight;
    }
    lastScrollTopRef.current = el.scrollHeight;
  };

  const followOutput = () => {
    const el = threadRef.current;
    if (!el || !stickToBottomRef.current || autoScrollingRef.current) return;
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
  };

  function handleThreadScroll() {
    const el = threadRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const scrolledUp = el.scrollTop < lastScrollTopRef.current - 2;
    lastScrollTopRef.current = el.scrollTop;

    if (dist <= 40) {
      stickToBottomRef.current = true;
      autoScrollingRef.current = false;
      setShowScrollBtn(false);
      return;
    }
    if (scrolledUp) {
      autoScrollingRef.current = false;
      stickToBottomRef.current = false;
      setShowScrollBtn(true);
      return;
    }
    if (!autoScrollingRef.current) {
      setShowScrollBtn(true);
    }
  }

  useEffect(() => {
    if (tab !== "ask") {
      stickToBottomRef.current = true;
      setShowScrollBtn(false);
      stopSpeech();
      return;
    }
    if (history.length === 0 && !asking) {
      stickToBottomRef.current = true;
      setShowScrollBtn(false);
      return;
    }
    if (stickToBottomRef.current) {
      scrollToBottom(true);
    }
  }, [history.length, asking, tab]);

  function stopSpeech() {
    speechSessionRef.current += 1;
    if (speechSupported) {
      try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
    }
    setSpeakingId(null);
  }

  function clearVoiceTimers() {
    clearTimeout(voiceRestartTimerRef.current);
    voiceRestartTimerRef.current = null;
    clearTimeout(voiceStopTimerRef.current);
    voiceStopTimerRef.current = null;
  }

  function resetVoiceSessionData() {
    voiceInterimRef.current = "";
    voiceSessionTextRef.current = "";
    voiceFinalizedMapRef.current.clear();
    voiceSkippedIndicesRef.current.clear();
    voiceSeenLenRef.current = 0;
  }

  function flushVoiceSessionToBase() {
    if (voiceSessionTextRef.current) {
      voiceBaseRef.current = joinVoiceParts(voiceBaseRef.current, voiceSessionTextRef.current);
      setQuestion(voiceBaseRef.current);
    }
    resetVoiceSessionData();
  }

  function handleQuestionChange(e) {
    const next = e.target.value;
    setQuestion(next);
    if (!listening) return;
    const interim = voiceInterimRef.current;
    if (interim && next.endsWith(interim)) {
      voiceBaseRef.current = next.slice(0, next.length - interim.length).trimEnd();
      for (const idx of voiceFinalizedMapRef.current.keys()) {
        voiceSkippedIndicesRef.current.add(idx);
      }
      voiceFinalizedMapRef.current.clear();
      return;
    }
    voiceBaseRef.current = next.trimEnd();
    voiceInterimRef.current = "";
    voiceSessionTextRef.current = "";
    voiceFinalizedMapRef.current.clear();
    for (let i = 0; i < voiceSeenLenRef.current; i += 1) {
      voiceSkippedIndicesRef.current.add(i);
    }
  }

  function stopVoiceMediaTracks(stream = voiceStreamRef.current) {
    if (stream === voiceStreamRef.current) {
      voiceStreamRef.current = null;
    }
    if (stream && typeof stream.getTracks === "function") {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch { /* ignore */ }
      }
    }
  }

  function clearVoiceRecordingTimers() {
    clearInterval(voiceTimerIntervalRef.current);
    voiceTimerIntervalRef.current = null;
    clearTimeout(voiceAutoStopTimerRef.current);
    voiceAutoStopTimerRef.current = null;
  }

  function sampleVoiceLevel() {
    const analyser = voiceAnalyserRef.current;
    const samples = voiceAnalyserDataRef.current;
    if (!analyser || !samples) return 0;
    try {
      analyser.getByteTimeDomainData(samples);
    } catch {
      return 0;
    }
    let maxDiff = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const diff = Math.abs(samples[i] - 128);
      if (diff > maxDiff) maxDiff = diff;
    }
    const level = Math.min(1, maxDiff / 128);
    if (level > voicePeakLevelRef.current) {
      voicePeakLevelRef.current = level;
    }
    if (mountedRef.current) {
      setVoiceLevel(level);
    }
    return level;
  }

  function stopVoiceLevelMonitor() {
    clearInterval(voiceLevelTimerRef.current);
    voiceLevelTimerRef.current = null;
    try { voiceSourceRef.current?.disconnect?.(); } catch { /* ignore */ }
    try { voiceAnalyserRef.current?.disconnect?.(); } catch { /* ignore */ }
    voiceSourceRef.current = null;
    voiceAnalyserRef.current = null;
    voiceAnalyserDataRef.current = null;
    const ctx = voiceAudioCtxRef.current;
    voiceAudioCtxRef.current = null;
    if (ctx && typeof ctx.close === "function") {
      try { Promise.resolve(ctx.close()).catch(() => {}); } catch { /* ignore */ }
    }
    voicePeakLevelRef.current = 0;
    voiceLevelMonitoredRef.current = false;
    if (mountedRef.current) {
      setVoiceLevel(0);
    }
  }

  function startVoiceLevelMonitor(stream) {
    stopVoiceLevelMonitor();
    const AudioCtx = typeof window !== "undefined" ? (window.AudioContext || window.webkitAudioContext) : null;
    if (typeof AudioCtx !== "function" || !stream) return;
    try {
      const ctx = new AudioCtx();
      if (ctx.state === "suspended" && typeof ctx.resume === "function") {
        Promise.resolve(ctx.resume()).catch(() => {});
      }
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const samples = new Uint8Array(analyser.fftSize || 256);
      voiceAudioCtxRef.current = ctx;
      voiceSourceRef.current = source;
      voiceAnalyserRef.current = analyser;
      voiceAnalyserDataRef.current = samples;
      voicePeakLevelRef.current = 0;
      voiceLevelMonitoredRef.current = true;
      sampleVoiceLevel();
      voiceLevelTimerRef.current = setInterval(() => {
        sampleVoiceLevel();
      }, VOICE_LEVEL_INTERVAL_MS);
    } catch {
      stopVoiceLevelMonitor();
    }
  }

  function resetVoiceState() {
    clearVoiceTimers();
    recognitionRef.current = null;
    voiceActiveRef.current = false;
    voiceStoppingRef.current = false;
    voiceBaseRef.current = "";
    voiceNoSpeechCountRef.current = 0;
    voiceRapidEndCountRef.current = 0;
    voiceLangFallbackRef.current = false;
    resetVoiceSessionData();
    setVoiceMode(null);
    setListening(false);
  }

  function abortVoiceInput() {
    voiceStartingRef.current = false;
    mediaRecorderAbortedRef.current = true;
    clearVoiceRecordingTimers();
    stopVoiceLevelMonitor();
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    mediaChunksRef.current = [];
    if (recorder && recorder.state !== "inactive") {
      try { recorder.stop(); } catch { /* ignore */ }
    }
    stopVoiceMediaTracks();
    transcribeAbortRef.current?.abort();
    transcribeAbortRef.current = null;
    setTranscribing(false);
    setVoiceElapsed(0);

    const rec = recognitionRef.current;
    resetVoiceState();
    if (rec) {
      try { rec.abort(); } catch { /* ignore */ }
    }
  }

  function stopMediaRecording() {
    clearVoiceRecordingTimers();
    setListening(false);
    setVoiceMode(null);
    setVoiceElapsed(0);
    const recorder = mediaRecorderRef.current;
    if (!recorder) {
      stopVoiceLevelMonitor();
      stopVoiceMediaTracks();
      return;
    }
    if (recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        stopVoiceLevelMonitor();
        mediaRecorderRef.current = null;
        mediaChunksRef.current = [];
        stopVoiceMediaTracks();
        setError("Could not stop voice recording.");
      }
    }
  }

  async function uploadVoiceRecording(blob, mimeType, { quiet = false } = {}) {
    if (!blob || blob.size < MIN_VOICE_BLOB_BYTES) {
      setError("No speech detected");
      return;
    }
    if (quiet) {
      setError("Your microphone is too quiet. Check your input device.");
      return;
    }
    const ext = (mimeType || "").includes("mp4") ? "mp4" : "webm";
    const formData = new FormData();
    formData.append("file", blob, `recording.${ext}`);

    const controller = new AbortController();
    transcribeAbortRef.current = controller;
    setTranscribing(true);
    try {
      const res = await fetch(`${API}/transcribe`, {
        method: "POST",
        credentials: "include",
        body: formData,
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!mountedRef.current || controller.signal.aborted) return;

      if (res.status === 503) {
        voiceForceWebSpeechRef.current = true;
        if (getSpeechRecognitionAPI()) {
          setError("Server voice transcription is unavailable; switched to browser voice input. Click the mic to speak.");
        } else {
          setError(extractErrorDetail(data) || "Voice transcription is not configured.");
        }
        return;
      }

      if (res.status === 429) {
        setError(extractErrorDetail(data));
        return;
      }

      if (!res.ok) {
        setError(extractErrorDetail(data));
        return;
      }

      const transcript = (typeof data?.text === "string" ? data.text : "").trim();
      if (!transcript) {
        setError("No speech detected");
        return;
      }

      setQuestion((prev) => joinVoiceParts(prev, transcript));
      requestAnimationFrame(() => {
        const el = questionInputRef.current;
        if (!el) return;
        el.scrollLeft = el.scrollWidth;
      });
    } catch (err) {
      if (err?.name === "AbortError" || !mountedRef.current) return;
      setError("Could not transcribe voice input. Please try again.");
    } finally {
      if (transcribeAbortRef.current === controller) {
        transcribeAbortRef.current = null;
      }
      if (mountedRef.current) {
        setTranscribing(false);
      }
    }
  }

  async function startMediaRecording() {
    if (voiceStartingRef.current || transcribing) return;
    voiceStartingRef.current = true;
    stopSpeech();
    setError("");
    clearVoiceRecordingTimers();
    mediaRecorderAbortedRef.current = false;
    mediaChunksRef.current = [];

    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      if (!mountedRef.current) return;
      const name = err?.name || "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
        setError("Microphone access was denied. Allow microphone permissions in your browser to use voice input.");
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        setError("No microphone was found. Check that your microphone is connected and enabled.");
      } else {
        setError("Could not start voice input.");
      }
      return;
    } finally {
      voiceStartingRef.current = false;
    }

    if (!mountedRef.current || mediaRecorderAbortedRef.current) {
      stopVoiceMediaTracks(stream);
      return;
    }

    voiceStreamRef.current = stream;
    const preferredMime = pickVoiceMimeType();
    let recorder;
    try {
      recorder = preferredMime
        ? new window.MediaRecorder(stream, { mimeType: preferredMime })
        : new window.MediaRecorder(stream);
    } catch {
      stopVoiceMediaTracks(stream);
      setError("Could not start voice input.");
      return;
    }

    const effectiveMime = recorder.mimeType || preferredMime || "audio/webm";
    mediaRecorderRef.current = recorder;

    recorder.ondataavailable = (event) => {
      if (event?.data && event.data.size > 0) {
        mediaChunksRef.current.push(event.data);
      }
    };

    recorder.onerror = () => {
      clearVoiceRecordingTimers();
      stopVoiceLevelMonitor();
      mediaRecorderAbortedRef.current = true;
      mediaRecorderRef.current = null;
      mediaChunksRef.current = [];
      stopVoiceMediaTracks(stream);
      if (mountedRef.current) {
        setListening(false);
        setVoiceMode(null);
        setVoiceElapsed(0);
        setError("Voice recording error. Please try again.");
      }
    };

    recorder.onstop = () => {
      clearVoiceRecordingTimers();
      sampleVoiceLevel();
      const wasQuiet = voiceLevelMonitoredRef.current && voicePeakLevelRef.current < MIN_VOICE_LEVEL;
      stopVoiceLevelMonitor();
      const wasAborted = mediaRecorderAbortedRef.current;
      const chunks = mediaChunksRef.current;
      mediaRecorderRef.current = null;
      mediaChunksRef.current = [];
      stopVoiceMediaTracks(stream);
      if (!mountedRef.current || wasAborted) return;
      setListening(false);
      setVoiceMode(null);
      setVoiceElapsed(0);
      const blob = new Blob(chunks, { type: effectiveMime });
      uploadVoiceRecording(blob, effectiveMime, { quiet: wasQuiet });
    };

    try {
      recorder.start();
    } catch {
      stopVoiceLevelMonitor();
      mediaRecorderRef.current = null;
      mediaChunksRef.current = [];
      stopVoiceMediaTracks(stream);
      setError("Could not start voice input.");
      return;
    }

    startVoiceLevelMonitor(stream);
    setVoiceMode("recorder");
    setVoiceElapsed(0);
    setListening(true);
    voiceTimerIntervalRef.current = setInterval(() => {
      setVoiceElapsed((prev) => prev + 1);
    }, 1000);
    voiceAutoStopTimerRef.current = setTimeout(() => {
      stopMediaRecording();
    }, MAX_VOICE_DURATION_SEC * 1000);
  }

  function stopVoiceInput() {
    clearTimeout(voiceRestartTimerRef.current);
    voiceRestartTimerRef.current = null;
    voiceActiveRef.current = false;
    const rec = recognitionRef.current;
    if (!rec) {
      resetVoiceState();
      return;
    }
    if (voiceStoppingRef.current) {
      flushVoiceSessionToBase();
      abortVoiceInput();
      return;
    }
    voiceStoppingRef.current = true;
    setListening(false);
    setVoiceMode(null);
    clearTimeout(voiceStopTimerRef.current);
    voiceStopTimerRef.current = setTimeout(() => {
      if (recognitionRef.current !== rec) return;
      flushVoiceSessionToBase();
      abortVoiceInput();
    }, 600);
    try {
      rec.stop();
    } catch {
      flushVoiceSessionToBase();
      abortVoiceInput();
    }
  }

  function startRecognitionSession(speechAPI = getSpeechRecognitionAPI()) {
    if (!voiceActiveRef.current || voiceStoppingRef.current || !speechAPI) return;
    resetVoiceSessionData();
    const rec = new speechAPI();
    rec.continuous = !isAndroidVoice;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.lang = resolveVoiceLang(voiceLangFallbackRef.current);

    const sessionStartedAt = Date.now();
    let hadSpeechInSession = false;

    rec.onspeechstart = () => {
      if (recognitionRef.current !== rec) return;
      hadSpeechInSession = true;
      voiceNoSpeechCountRef.current = 0;
    };

    rec.onresult = (event) => {
      if (recognitionRef.current !== rec) return;
      if (event.results.length < voiceSeenLenRef.current) {
        flushVoiceSessionToBase();
      }
      voiceSeenLenRef.current = event.results.length;

      const interimByIndex = new Map();
      for (let i = 0; i < event.results.length; i += 1) {
        if (voiceSkippedIndicesRef.current.has(i)) continue;
        const result = event.results[i];
        const transcript = extractSpeechTranscript(result);
        if (result.isFinal) {
          if (!voiceFinalizedMapRef.current.has(i)) {
            voiceFinalizedMapRef.current.set(i, transcript);
          }
        } else if (transcript) {
          interimByIndex.set(i, transcript);
        }
      }

      let sessionText = "";
      let interimText = "";
      for (let i = 0; i < event.results.length; i += 1) {
        if (voiceSkippedIndicesRef.current.has(i)) continue;
        if (voiceFinalizedMapRef.current.has(i)) {
          const part = voiceFinalizedMapRef.current.get(i);
          if (part) sessionText = joinVoiceParts(sessionText, part);
        } else if (interimByIndex.has(i)) {
          const part = interimByIndex.get(i);
          sessionText = joinVoiceParts(sessionText, part);
          interimText = joinVoiceParts(interimText, part);
        }
      }

      if (sessionText) {
        hadSpeechInSession = true;
        voiceNoSpeechCountRef.current = 0;
        voiceRapidEndCountRef.current = 0;
      }

      voiceInterimRef.current = interimText;
      voiceSessionTextRef.current = sessionText;
      setQuestion(joinVoiceParts(voiceBaseRef.current, sessionText));
      requestAnimationFrame(() => {
        const el = questionInputRef.current;
        if (!el) return;
        if (document.activeElement !== el || el.selectionStart === el.value.length) {
          el.scrollLeft = el.scrollWidth;
        }
      });
    };

    rec.onerror = (event) => {
      if (recognitionRef.current !== rec) return;
      if (event.error === "no-speech") {
        if (voiceStoppingRef.current || !voiceActiveRef.current) return;
        voiceNoSpeechCountRef.current += 1;
        if (voiceNoSpeechCountRef.current >= 3) {
          setError("No speech detected. Make sure your microphone is unmuted and selected in your browser.");
          abortVoiceInput();
        }
        return;
      }
      if (event.error === "aborted") {
        if (!voiceStoppingRef.current && voiceActiveRef.current) {
          abortVoiceInput();
        }
        return;
      }
      if (event.error === "language-not-supported" && !voiceLangFallbackRef.current && rec.lang !== "en-US") {
        voiceLangFallbackRef.current = true;
        return;
      }
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        setError("Microphone access was denied. Allow microphone permissions in your browser to use voice input.");
      } else if (event.error === "audio-capture") {
        setError("No microphone was found. Check that your microphone is connected and enabled.");
      } else if (event.error === "network") {
        setError("Voice recognition could not reach the browser's speech service. Check your connection or try Chrome or Edge.");
      } else if (event.error === "language-not-supported") {
        setError("Voice input language is not supported in this browser.");
      } else {
        setError(`Voice input error: ${event.error}`);
      }
      abortVoiceInput();
    };

    rec.onend = () => {
      if (recognitionRef.current !== rec) return;
      clearTimeout(voiceStopTimerRef.current);
      voiceStopTimerRef.current = null;
      flushVoiceSessionToBase();

      if (voiceActiveRef.current && !voiceStoppingRef.current) {
        if (!hadSpeechInSession && Date.now() - sessionStartedAt < 300) {
          voiceRapidEndCountRef.current += 1;
          if (voiceRapidEndCountRef.current >= 3) {
            setError("Voice input stopped unexpectedly. Check your microphone and try again.");
            abortVoiceInput();
            return;
          }
        }
        recognitionRef.current = null;
        voiceRestartTimerRef.current = setTimeout(() => {
          voiceRestartTimerRef.current = null;
          startRecognitionSession();
        }, 80);
        return;
      }

      resetVoiceState();
    };

    recognitionRef.current = rec;
    try {
      rec.start();
      setVoiceMode("speech");
      setListening(true);
    } catch {
      abortVoiceInput();
      setError("Could not start voice input.");
    }
  }

  function toggleVoiceInput() {
    if (transcribing) return;
    if (listening) {
      if (voiceMode === "recorder" || mediaRecorderRef.current) {
        stopMediaRecording();
      } else {
        stopVoiceInput();
      }
      return;
    }
    if (voiceStartingRef.current) return;

    if (typeof window !== "undefined" && !window.isSecureContext) {
      setError("Voice input requires HTTPS or localhost.");
      return;
    }

    const speechAPI = getSpeechRecognitionAPI();
    if (!voiceForceWebSpeechRef.current && hasMediaRecorderSupport()) {
      startMediaRecording();
      return;
    }

    if (!speechAPI) {
      setError("Voice input is not supported in this browser. Try Chrome or Edge.");
      return;
    }
    if (voiceStoppingRef.current) {
      abortVoiceInput();
    }
    voiceBaseRef.current = question.trimEnd();
    stopSpeech();
    setError("");
    clearVoiceTimers();
    voiceActiveRef.current = true;
    voiceStoppingRef.current = false;
    voiceNoSpeechCountRef.current = 0;
    voiceRapidEndCountRef.current = 0;
    voiceLangFallbackRef.current = false;
    startRecognitionSession(speechAPI);
  }

  useEffect(() => {
    mountedRef.current = true;
    const onPageHide = () => {
      speechSessionRef.current += 1;
      if (speechSupported) {
        try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
      }
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("pagehide", onPageHide);
      onPageHide();
      clearTimeout(autoScrollTimerRef.current);
      clearTimeout(saveTimerRef.current);
      clearTimeout(reindexNoticeTimerRef.current);
      clearTimeout(copiedMsgTimerRef.current);
      clearTimeout(copiedAnswerTimerRef.current);
      askAbortRef.current?.abort();
      abortVoiceInput();
    };
  }, []);

  useEffect(() => {
    routeStateRef.current = { project, meLoaded, entered, chatId };
  }, [project, meLoaded, entered, chatId]);

  useEffect(() => {
    if (editingId !== null && editBoxRef.current) {
      const el = editBoxRef.current;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      autoResizeTextarea(el);
    }
  }, [editingId]);

  useEffect(() => {
    if (!meLoaded || !entered || startupAttemptedRef.current) return;
    startupAttemptedRef.current = true;
    if (project) {
      startupReadyRef.current = true;
      return;
    }
    const parsed = parseHash(window.location.hash);
    if (parsed?.repo) {
      openIndexedRepo(parsed.repo, {
        tab: parsed.tab,
        file: parsed.file,
        line: parsed.line,
        chat: parsed.chat,
        isRestore: true,
        clearHashOnError: true,
      });
      return;
    }
    const last = load("lastRepo", null);
    if (last?.repo) {
      openIndexedRepo(last.repo, {
        tab: VALID_TABS.has(last.tab) ? last.tab : "ask",
        isRestore: true,
        clearLastOnError: true,
      });
      return;
    }
    startupReadyRef.current = true;
  }, [meLoaded, entered]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onNavigate = () => {
      const { project: curProject, meLoaded: ready, entered: hasEntered, chatId: curChatId } = routeStateRef.current;
      if (!ready || !hasEntered) return;
      const parsed = parseHash(window.location.hash);
      if (!parsed) {
        if (curProject) reset({ fromPop: true });
        return;
      }
      if (curProject && parsed.repo === curProject.repo) {
        const matched = parsed.file ? findChunkForFile(curProject.chunks, parsed.file, parsed.line) : null;
        suppressHashSyncRef.current = true;
        lastRouteRef.current = {
          repo: curProject.repo,
          tab: parsed.tab,
          file: matched?.path || "",
          line: matched?.start_line || null,
          chat: parsed.chat || null,
        };
        setTab(parsed.tab);
        if (matched) {
          setSelected(matched);
          if (parsed.tab === "ask") setShowViewer(true);
          if (parsed.tab === "code") setShowExplorerViewer(true);
        } else if (parsed.tab === "ask") {
          setShowViewer(false);
        }
        if (parsed.chat && parsed.chat !== curChatId) {
          openChat(parsed.chat, { keepOpen: true, nextTab: parsed.tab });
        } else if (!parsed.chat && curChatId) {
          loadedChatIdRef.current = null;
          setChatId(null);
          setHistory([]);
          setChatLoaded(true);
        }
        save("lastRepo", { repo: curProject.repo, tab: parsed.tab });
        return;
      }
      openIndexedRepo(parsed.repo, {
        tab: parsed.tab,
        file: parsed.file,
        line: parsed.line,
        chat: parsed.chat,
        fromPop: true,
        clearHashOnError: true,
      });
    };
    window.addEventListener("popstate", onNavigate);
    window.addEventListener("hashchange", onNavigate);
    return () => {
      window.removeEventListener("popstate", onNavigate);
      window.removeEventListener("hashchange", onNavigate);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const activeHashFile =
    project && ((tab === "code" && showExplorerViewer && selected) || (tab === "ask" && showViewer && selected))
      ? selected.path
      : "";
  const activeHashLine = activeHashFile && selected?.start_line ? selected.start_line : null;
  const activeHashChat = chatLoaded ? chatId : pendingChatIdRef.current;

  useEffect(() => {
    if (!startupReadyRef.current || !project?.repo) return;
    if (suppressHashSyncRef.current) {
      suppressHashSyncRef.current = false;
      lastRouteRef.current = { repo: project.repo, tab, file: activeHashFile, line: activeHashLine, chat: activeHashChat };
      save("lastRepo", { repo: project.repo, tab });
      return;
    }
    const targetHash = buildHash(project.repo, tab, activeHashFile, activeHashLine, activeHashChat);
    save("lastRepo", { repo: project.repo, tab });
    if (window.location.hash !== targetHash) {
      const prev = lastRouteRef.current;
      if (prev.repo !== project.repo || prev.tab !== tab) {
        window.history.pushState(null, "", targetHash);
      } else {
        window.history.replaceState(null, "", targetHash);
      }
    }
    lastRouteRef.current = { repo: project.repo, tab, file: activeHashFile, line: activeHashLine, chat: activeHashChat };
  }, [project?.repo, tab, activeHashFile, activeHashLine, activeHashChat]);

  async function openIndexedRepo(
    name,
    { tab: nextTab = "ask", file = "", line = null, chat = null, isRestore = false, clearHashOnError = false, clearLastOnError = false, fromPop = false } = {},
  ) {
    if (!name || indexing || reindexing || openingRepo) return;
    retryBackupRef.current = null;
    askAbortRef.current?.abort();
    askAbortRef.current = null;
    abortVoiceInput();
    stopSpeech();
    setConfirmRetryId(null);
    setAsking("");
    setTypingId(null);
    setEditingId(null);
    setEditText("");
    setFailedEdit(null);
    pendingTitleRef.current = null;
    stickToBottomRef.current = true;
    setShowScrollBtn(false);
    setOpeningRepo(name);
    setError("");
    setReindexNotice("");
    clearTimeout(reindexNoticeTimerRef.current);
    reindexNoticeTimerRef.current = null;
    try {
      const data = await get(`/repos/${encodeURIComponent(name)}`);
      const nextChunks = data.chunks ?? [];
      const repoUrl = (data.url || "").trim();
      setUrl(repoUrl);

      const matched = file ? findChunkForFile(nextChunks, file, line) : null;
      const resolvedTab = VALID_TABS.has(nextTab) ? nextTab : "ask";
      const nextChat = chat || null;
      const targetHash = buildHash(data.repo, resolvedTab, matched?.path || "", matched?.start_line || null, nextChat);
      lastRouteRef.current = {
        repo: data.repo,
        tab: resolvedTab,
        file: matched?.path || "",
        line: matched?.start_line || null,
        chat: nextChat,
      };
      if (fromPop) {
        suppressHashSyncRef.current = true;
      } else if (isRestore) {
        window.history.replaceState(null, "", targetHash);
      } else if (window.location.hash !== targetHash) {
        window.history.pushState(null, "", targetHash);
      }
      startupReadyRef.current = true;
      pendingChatIdRef.current = nextChat;

      setProject({ ...data, url: repoUrl });
      setSelected(matched || nextChunks[0] || null);
      setShowViewer(resolvedTab === "ask" && Boolean(matched));
      setShowExplorerViewer(true);
      setHistory([]);
      setDocDraft(null);
      setReviewTab("fix");
      setPrs({ fix: null, docs: null });
      setOpenedPrs([]);
      setSkippedIds({});
      setExpandedCites({});
      setTab(resolvedTab);
      save("lastRepo", { repo: data.repo, tab: resolvedTab });
    } catch (err) {
      startupReadyRef.current = true;
      if (clearHashOnError) {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      }
      if (clearHashOnError || clearLastOnError) {
        const last = load("lastRepo", null);
        if (last?.repo === name) save("lastRepo", null);
      }
      if (!clearLastOnError || clearHashOnError) {
        setError(err.message);
      }
    } finally {
      setOpeningRepo("");
    }
  }

  async function indexRepo(e, address = url, { reindex = false } = {}) {
    e?.preventDefault();
    if (indexing || reindexing || openingRepo) return;
    const repoUrl = (address || "").trim();
    if (reindex && !repoUrl) return;
    retryBackupRef.current = null;
    askAbortRef.current?.abort();
    askAbortRef.current = null;
    abortVoiceInput();
    stopSpeech();
    setConfirmRetryId(null);
    setAsking("");
    setTypingId(null);
    setEditingId(null);
    setEditText("");
    setFailedEdit(null);
    pendingTitleRef.current = null;
    stickToBottomRef.current = true;
    setShowScrollBtn(false);
    setUrl(repoUrl);
    if (reindex) {
      setReindexing(true);
    } else {
      setIndexing(true);
    }
    setIndexStage("check");
    setEmbedProgress({ done: 0, total: 0, startedAt: null, etaText: "" });
    setIndexStopping(false);
    setIndexNotice("");
    setError("");
    setReindexNotice("");
    clearTimeout(reindexNoticeTimerRef.current);
    reindexNoticeTimerRef.current = null;
    indexJobIdRef.current = null;
    indexCancelQueuedRef.current = false;
    const runId = ++indexPollRunRef.current;

    try {
      const started = await post("/index/start", { url: repoUrl });
      if (runId !== indexPollRunRef.current) return;
      const jobId = started.job_id;
      indexJobIdRef.current = jobId;
      if (indexCancelQueuedRef.current) {
        indexCancelQueuedRef.current = false;
        post(`/index/${encodeURIComponent(jobId)}/cancel`, {}).catch(() => {});
      }

      let data = null;
      let wasCancelled = false;
      while (runId === indexPollRunRef.current) {
        await new Promise((resolve) => setTimeout(resolve, 700));
        if (runId !== indexPollRunRef.current) return;
        const poll = await get(`/index/${encodeURIComponent(jobId)}`);
        if (runId !== indexPollRunRef.current) return;
        if (poll.stage) setIndexStage(poll.stage);
        if (typeof poll.embed_total === "number" && poll.embed_total > 0) {
          const done = Math.max(0, Number(poll.embed_done ?? 0));
          const total = Number(poll.embed_total);
          setEmbedProgress((prev) => {
            const startedAt = prev.startedAt ?? Date.now();
            let etaText = "";
            if (done > 0 && done < total) {
              const elapsedSec = (Date.now() - startedAt) / 1000;
              etaText = fmtEta((elapsedSec / done) * (total - done));
            }
            return { done, total, startedAt, etaText };
          });
        }
        if (poll.status === "running") continue;
        if (poll.status === "done") {
          data = poll.result;
          break;
        }
        if (poll.status === "cancelled") {
          wasCancelled = true;
          break;
        }
        if (poll.status === "error") {
          throw new Error(poll.message || "Indexing failed.");
        }
      }

      if (wasCancelled) {
        if (reindex) {
          setReindexNotice("Re-index stopped. Your previous index is unchanged.");
          reindexNoticeTimerRef.current = setTimeout(() => {
            setReindexNotice("");
            reindexNoticeTimerRef.current = null;
          }, 6000);
        } else {
          setIndexNotice("Indexing stopped. Nothing was saved.");
        }
        return;
      }

      if (!data) return;
      const nextChunks = data.chunks ?? [];
      if (!reindex) startupReadyRef.current = true;
      setProject({ ...data, url: repoUrl });
      const summaryParts = [];
      if (data.skipped > 0) {
        summaryParts.push(`Skipped ${data.skipped} generated ${data.skipped === 1 ? "file" : "files"}.`);
      }
      if (typeof data.reused === "number" || typeof data.embedded === "number") {
        const reused = data.reused ?? 0;
        const embedded = data.embedded ?? 0;
        if (reused > 0 || embedded > 0) {
          summaryParts.push(`Reused ${reused} chunks, embedded ${embedded}.`);
        }
      }
      const summaryMsg = summaryParts.join(" ");

      if (reindex) {
        let nextSelected = null;
        if (selected) {
          if (selected.path === "(files)") {
            const paths = [...new Set(nextChunks.map((c) => c.path).filter((p) => p !== "(files)"))].sort();
            nextSelected = { ...selected, end_line: paths.length, code: paths.join("\n") };
          } else {
            nextSelected =
              nextChunks.find((c) => keyOf(c) === keyOf(selected)) ||
              nextChunks.find((c) => c.path === selected.path && c.start_line === selected.start_line) ||
              nextChunks.find((c) => c.path === selected.path) ||
              null;
          }
        }
        setSelected(nextSelected);
        if (!nextSelected) setShowViewer(false);

        const commitNote = data.commit ? `commit ${data.commit}` : "";
        const baseMsg = data.cached
          ? (commitNote ? `Already up to date (${commitNote}).` : "Already up to date.")
          : (commitNote ? `Updated. Re-read ${data.files} files, ${commitNote}.` : `Updated. Re-read ${data.files} files.`);
        setReindexNotice(summaryMsg ? `${baseMsg} ${summaryMsg}` : baseMsg);
        reindexNoticeTimerRef.current = setTimeout(() => {
          setReindexNotice("");
          reindexNoticeTimerRef.current = null;
        }, 8000);
      } else {
        setSelected(nextChunks[0] ?? null);
        setShowViewer(false);
        setShowExplorerViewer(true);
        setHistory([]);
        setDocDraft(null);
        setReviewTab("fix");
        setPrs({ fix: null, docs: null });
        setOpenedPrs([]);
        setSkippedIds({});
        setExpandedCites({});
        setTab("ask");
        refreshIndexedRepos();
        if (summaryMsg) {
          setReindexNotice(summaryMsg);
          reindexNoticeTimerRef.current = setTimeout(() => {
            setReindexNotice("");
            reindexNoticeTimerRef.current = null;
          }, 8000);
        }
      }
      setRecent((list) => {
        const next = [repoUrl, ...list.filter((u) => u !== repoUrl)].slice(0, 4);
        save("recent", next);
        return next;
      });
    } catch (err) {
      setError(err.message);
    } finally {
      if (runId === indexPollRunRef.current) {
        indexJobIdRef.current = null;
        indexCancelQueuedRef.current = false;
        setIndexStopping(false);
        if (reindex) {
          setReindexing(false);
        } else {
          setIndexing(false);
        }
      }
    }
  }

  async function cancelIndexing() {
    if ((!indexing && !reindexing) || indexStopping) return;
    setIndexStopping(true);
    const jobId = indexJobIdRef.current;
    if (!jobId) {
      indexCancelQueuedRef.current = true;
      return;
    }
    try {
      await post(`/index/${encodeURIComponent(jobId)}/cancel`, {});
    } catch {
      // Poll loop will report final job state or error
    }
  }

  const cancelIndexingRef = useRef(cancelIndexing);
  useEffect(() => {
    cancelIndexingRef.current = cancelIndexing;
  });

  useEffect(() => {
    if (!indexing && !reindexing) return undefined;
    const onKeyDown = (e) => {
      if (e.key !== "Escape") return;
      const el = document.activeElement;
      const tag = el?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || el?.isContentEditable) return;
      e.preventDefault();
      cancelIndexingRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [indexing, reindexing]);

  function stopGenerating() {
    if (asking) {
      const pendingQ = asking;
      const isRetry = Boolean(retryBackupRef.current);
      askAbortRef.current?.abort();
      askAbortRef.current = null;
      setAsking("");
      if (!isRetry) setQuestion((cur) => (cur.trim() ? cur : pendingQ));
    }
    if (typingId !== null) {
      setStopSeq((s) => s + 1);
    }
  }

  function handleStopTyping(item, partialText) {
    const hasGeneralPrefix =
      item.found && item.citations.length === 0 && /^General knowledge \(not from this repository\):?\s*/i.test(item.answer);
    const trimmed = partialText.trimEnd();
    const stoppedAnswer = trimmed
      ? (hasGeneralPrefix ? `General knowledge (not from this repository): ${trimmed}` : trimmed)
      : "Response generation stopped.";
    setHistory((h) => h.map((entry) => (
      entry.id === item.id
        ? { ...entry, answer: stoppedAnswer, citations: trimmed ? entry.citations : [] }
        : entry
    )));
    setTypingId(null);
  }

  async function startNewChat({ skipFlush = false } = {}) {
    if (!project?.repo || isGenerating || (history.length === 0 && !chatId)) return;
    stopSpeech();
    setConfirmRetryId(null);
    retryBackupRef.current = null;
    if (!skipFlush) await flushPendingSave();
    skipNextSaveRef.current = false;
    loadedChatIdRef.current = null;
    setChatId(null);
    setChatLoaded(true);
    setHistory([]);
    setEditingId(null);
    setEditText("");
    setFailedEdit(null);
    pendingTitleRef.current = null;
    setExpandedCites({});
    setTypingId(null);
    stickToBottomRef.current = true;
    setShowScrollBtn(false);
    setError("");
    setTab("ask");
  }

  async function openHistoryDrawer() {
    if (!project?.repo) return;
    setHistoryOpen(true);
    setHistoryLoading(true);
    setHistoryError("");
    try {
      const list = await get(`/chats?repo=${encodeURIComponent(project.repo)}`);
      setChats(list);
    } catch (err) {
      setHistoryError(err.message);
    } finally {
      setHistoryLoading(false);
    }
  }

  function closeHistoryDrawer(restoreFocus = true) {
    setHistoryOpen(false);
    setHistoryError("");
    if (restoreFocus) {
      setTimeout(() => historyBtnRef.current?.focus(), 0);
    }
  }

  async function openChat(targetId, { skipFlush = false, keepOpen = false, nextTab = "ask" } = {}) {
    if (!targetId) return;
    if (targetId === chatId && !skipFlush) {
      setTab(nextTab);
      if (!keepOpen) closeHistoryDrawer(false);
      return;
    }
    retryBackupRef.current = null;
    askAbortRef.current?.abort();
    askAbortRef.current = null;
    abortVoiceInput();
    stopSpeech();
    setConfirmRetryId(null);
    setAsking("");
    setTypingId(null);
    setEditingId(null);
    setEditText("");
    setFailedEdit(null);
    pendingTitleRef.current = null;
    if (!skipFlush) await flushPendingSave();
    const seq = ++chatLoadSeqRef.current;
    setError("");
    setHistoryError("");
    try {
      const detail = await get(`/chats/${encodeURIComponent(targetId)}`);
      if (seq !== chatLoadSeqRef.current) return;
      skipNextSaveRef.current = true;
      loadedChatIdRef.current = detail.id;
      setChatId(detail.id);
      setChatLoaded(true);
      setHistory(detail.messages ?? []);
      setExpandedCites({});
      stickToBottomRef.current = true;
      setShowScrollBtn(false);
      setTab(nextTab);
      if (!keepOpen) closeHistoryDrawer(false);
    } catch (err) {
      if (seq === chatLoadSeqRef.current) {
        setError(err.message);
        setHistoryError(err.message);
      }
    }
  }

  async function saveChatRename(chat, rawTitle) {
    const nextTitle = rawTitle.trim().slice(0, 80);
    if (!nextTitle || nextTitle === chat.title) return;
    setError("");
    setHistoryError("");
    try {
      const messages = chat.id === chatId
        ? history.slice(-200)
        : ((await get(`/chats/${encodeURIComponent(chat.id)}`)).messages ?? []).slice(-200);
      const res = await put(`/chats/${encodeURIComponent(chat.id)}`, { messages, title: nextTitle });
      const finalTitle = res?.title || nextTitle;
      setChats((list) => list.map((c) => (c.id === chat.id ? { ...c, title: finalTitle } : c)));
    } catch (err) {
      setError(err.message);
      setHistoryError(err.message);
    }
  }

  async function deleteChat(chat) {
    if (!window.confirm(`Delete "${chat.title || "New chat"}"?`)) return;
    setError("");
    setHistoryError("");
    try {
      await del(`/chats/${encodeURIComponent(chat.id)}`);
      const remaining = chats.filter((c) => c.id !== chat.id);
      setChats(remaining);
      if (chat.id === chatId) {
        retryBackupRef.current = null;
        askAbortRef.current?.abort();
        askAbortRef.current = null;
        stopSpeech();
        setConfirmRetryId(null);
        setAsking("");
        setTypingId(null);
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        pendingSaveRef.current = false;
        loadedChatIdRef.current = null;
        if (remaining.length > 0) {
          setChatLoaded(false);
          await openChat(remaining[0].id, { skipFlush: true, keepOpen: true });
        } else {
          setChatId(null);
          setChatLoaded(true);
          setHistory([]);
          setEditingId(null);
          setEditText("");
          setFailedEdit(null);
          pendingTitleRef.current = null;
          setExpandedCites({});
          stickToBottomRef.current = true;
          setShowScrollBtn(false);
        }
      }
    } catch (err) {
      setError(err.message);
      setHistoryError(err.message);
    }
  }

  function copyUserMessage(item) {
    if (!item?.question) return;
    navigator.clipboard?.writeText(item.question);
    setCopiedMsgId(item.id);
    clearTimeout(copiedMsgTimerRef.current);
    copiedMsgTimerRef.current = setTimeout(() => {
      setCopiedMsgId(null);
      copiedMsgTimerRef.current = null;
    }, 1200);
  }

  function startEditMessage(item) {
    if (isGenerating || reindexing) return;
    stopSpeech();
    setConfirmRetryId(null);
    setError("");
    setFailedEdit(null);
    setEditingId(item.id);
    setEditText(item.question);
  }

  function cancelEditMessage() {
    setEditingId(null);
    setEditText("");
  }

  async function copyAnswer(item, displayAnswer) {
    const ok = await copyToClipboard(formatAnswerForCopy(displayAnswer));
    if (!ok) return;
    setCopiedAnswerId(item.id);
    clearTimeout(copiedAnswerTimerRef.current);
    copiedAnswerTimerRef.current = setTimeout(() => {
      setCopiedAnswerId(null);
      copiedAnswerTimerRef.current = null;
    }, 1500);
  }

  function toggleSpeakAnswer(item, displayAnswer) {
    if (!speechSupported) return;
    if (speakingId === item.id) {
      stopSpeech();
      return;
    }
    stopSpeech();
    const chunksToSpeak = splitSpeechChunks(formatAnswerForSpeech(displayAnswer), 200);
    if (chunksToSpeak.length === 0) return;

    const session = speechSessionRef.current;
    const lang = document.documentElement.lang || navigator.language || "en-US";
    setSpeakingId(item.id);

    chunksToSpeak.forEach((chunk, index) => {
      const utterance = new window.SpeechSynthesisUtterance(chunk);
      utterance.lang = lang;
      utterance.rate = 1;
      if (index === chunksToSpeak.length - 1) {
        utterance.onend = () => {
          if (speechSessionRef.current === session) setSpeakingId(null);
        };
      }
      utterance.onerror = () => {
        if (speechSessionRef.current === session) setSpeakingId(null);
      };
      window.speechSynthesis.speak(utterance);
    });
  }

  function retryTurn(idx) {
    const item = history[idx];
    if (!item || isGenerating || reindexing) return;
    stopSpeech();
    setConfirmRetryId(null);
    askQuestion(item.question, {
      baseHistory: history.slice(0, idx),
      retryFromHistory: history,
    });
  }

  async function askQuestion(text, { baseHistory = null, editIndex = null, retryFromHistory = null } = {}) {
    const q = text.trim();
    if (!q || asking || typingId !== null || !chatLoaded || reindexing) return;
    abortVoiceInput();
    stopSpeech();
    setConfirmRetryId(null);
    const isRetry = retryFromHistory !== null;
    const isEdit = !isRetry && baseHistory !== null;
    const prevTurns = baseHistory ?? history;
    if (isRetry) {
      retryBackupRef.current = {
        history: retryFromHistory,
        hadPendingSave: pendingSaveRef.current,
      };
      setHistory(prevTurns);
      setEditingId(null);
      setEditText("");
      setFailedEdit(null);
    } else if (isEdit) {
      retryBackupRef.current = null;
      setHistory(prevTurns);
      setEditingId(null);
      setEditText("");
      setFailedEdit(null);
      if (editIndex === 0) pendingTitleRef.current = q.slice(0, 60);
    } else {
      retryBackupRef.current = null;
      setFailedEdit(null);
    }
    stickToBottomRef.current = true;
    setShowScrollBtn(false);
    askAbortRef.current?.abort();
    const controller = new AbortController();
    askAbortRef.current = controller;
    setAsking(q);
    if (!isEdit && !isRetry) setQuestion("");
    setError("");
    try {
      const last = prevTurns.length ? prevTurns[prevTurns.length - 1].citations : [];
      const chatHistory = prevTurns.flatMap((item) => [
        { role: "user", content: item.question },
        { role: "assistant", content: item.answer },
      ]);

      const result = await post("/ask", {
        repo: project.repo,
        question: q,
        last,
        history: chatHistory,
      }, controller.signal);

      retryBackupRef.current = null;

      if (!chatId) {
        const created = await post("/chats", { repo: project.repo });
        loadedChatIdRef.current = created.id;
        setChatId(created.id);
        setChatLoaded(true);
        setChats((list) => [
          { id: created.id, title: q.slice(0, 80), updated: Date.now() / 1000 },
          ...list.filter((c) => c.id !== created.id),
        ]);
      }

      const id = Date.now();
      setHistory([...prevTurns, { id, question: q, ...result }]);
      setTypingId(id);

      const codeCitations = (result.citations ?? []).filter((c) => c.path !== "(files)");
      if (codeCitations.length > 0) {
        const first = codeCitations[0];
        const match =
          project.chunks.find((c) => keyOf(c) === keyOf(first)) ||
          project.chunks.find((c) => c.path === first.path && c.start_line === first.start_line) ||
          project.chunks.find((c) => c.path === first.path);
        if (match) {
          setSelected(match);
          setShowViewer(true);
        }
      }
    } catch (err) {
      if (retryBackupRef.current) {
        const backup = retryBackupRef.current;
        retryBackupRef.current = null;
        if (!backup.hadPendingSave) skipNextSaveRef.current = true;
        setHistory(backup.history);
        if (err?.name !== "AbortError") setError(err.message);
        return;
      }
      if (err?.name === "AbortError") return;
      setError(err.message);
      if (isEdit) {
        setFailedEdit({ question: q, prefix: prevTurns, editIndex });
      } else {
        setQuestion(q);
      }
    } finally {
      if (askAbortRef.current === controller) askAbortRef.current = null;
      setAsking("");
    }
  }

  async function generateDocFix(targetQuestion) {
    if (!project || drafting) return;
    setDrafting(true);
    setError("");
    try {
      const data = await post("/draft-doc", {
        repo: project.repo,
        question: targetQuestion,
      });
      setDocDraft(data.markdown ?? "");
    } catch (err) {
      setError(err.message);
    } finally {
      setDrafting(false);
    }
  }

  async function startScan(kind = "fix") {
    if (!project) return;
    const prevJob = prs[kind]?.scan;
    if (prevJob?.status === "running" && prevJob.jobId) {
      post(`/pr/scan/${prevJob.jobId}/cancel`, {}).catch(() => {});
    }
    scanSeen.current[kind] = 0;
    scanBusy.current[kind] = false;
    setError("");
    setReviewTab(kind);
    setTab("prs");
    setPrs((all) => ({
      ...all,
      [kind]: {
        proposals: [], selected: null, results: {}, kind,
        scan: { jobId: null, status: "running", checked: 0, total: 0, eta: null, failed: 0, message: "" },
      },
    }));
    try {
      const d = await post("/pr/scan/start", { repo: project.repo, kind });
      setPrs((all) => (all[kind]?.scan ? {
        ...all,
        [kind]: { ...all[kind], scan: { ...all[kind].scan, jobId: d.job_id, total: d.total, status: d.status } },
      } : all));
    } catch (err) {
      setPrs((all) => ({
        ...all,
        [kind]: { proposals: [], selected: null, results: {}, notice: err.message, isError: true, kind },
      }));
    }
  }

  function stopScan(kind = reviewTab) {
    const id = prs[kind]?.scan?.jobId;
    if (id) post(`/pr/scan/${id}/cancel`, {}).catch(() => {});
  }

  const fixJobId = prs.fix?.scan?.jobId;
  const fixStatus = prs.fix?.scan?.status;
  const docsJobId = prs.docs?.scan?.jobId;
  const docsStatus = prs.docs?.scan?.status;

  useEffect(() => {
    const active = [
      fixJobId && fixStatus === "running" ? ["fix", fixJobId] : null,
      docsJobId && docsStatus === "running" ? ["docs", docsJobId] : null,
    ].filter(Boolean);
    if (active.length === 0) return undefined;

    const timer = setInterval(async () => {
      for (const [kind, jobId] of active) {
        if (scanBusy.current[kind]) continue;
        scanBusy.current[kind] = true;
        try {
          const d = await get(`/pr/scan/${jobId}?since=${scanSeen.current[kind]}`);
          scanSeen.current[kind] = d.next;
          setPrs((all) => (all[kind]?.scan?.jobId === jobId ? {
            ...all,
            [kind]: {
              ...all[kind],
              proposals: [...all[kind].proposals, ...d.proposals],
              scan: { ...all[kind].scan, status: d.status, checked: d.checked, total: d.total, eta: d.eta_seconds, failed: d.failed, message: d.message },
            },
          } : all));
        } catch (err) {
          setPrs((all) => (all[kind]?.scan?.jobId === jobId ? {
            ...all,
            [kind]: { ...all[kind], scan: { ...all[kind].scan, status: "done", message: err.message, failed: 1 } },
          } : all));
        } finally {
          scanBusy.current[kind] = false;
        }
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [fixJobId, fixStatus, docsJobId, docsStatus]);

  async function approvePr(item) {
    const kind = item?.kind === "docs" ? "docs" : "fix";
    const current = item || prs[kind]?.selected;
    if (!current) return;
    setError("");
    setPrs((all) => ({ ...all, [kind]: { ...all[kind], busy: true } }));
    try {
      const result = await post("/pr/approve", { id: current.id, url: project?.url || url });
      setPrs((all) => ({
        ...all,
        [kind]: {
          ...all[kind],
          busy: false,
          selected: all[kind]?.selected?.id === current.id ? null : all[kind]?.selected,
          results: { ...all[kind]?.results, [current.id]: result },
        },
      }));
      setOpenedPrs((list) => [
        {
          id: current.id,
          title: result.title || current.title,
          kind: current.kind,
          result,
        },
        ...list.filter((e) => e.id !== current.id),
      ]);
    } catch (err) {
      setError(err.message);
      setPrs((all) => ({ ...all, [kind]: { ...all[kind], busy: false } }));
    }
  }

  function skipPr(item) {
    if (!item) return;
    const kind = item.kind === "docs" ? "docs" : "fix";
    setSkippedIds((m) => ({ ...m, [item.id]: true }));
    setPrs((all) => (all[kind]?.selected?.id === item.id
      ? { ...all, [kind]: { ...all[kind], selected: null } }
      : all));
  }

  function openCitation(citation) {
    if (!project) return;
    if (citation.path === "(files)") {
      const paths = [...new Set(project.chunks.map((c) => c.path).filter((p) => p !== "(files)"))].sort();
      setSelected({
        path: "(files)",
        symbol: "files",
        kind: "files",
        start_line: 1,
        end_line: paths.length,
        code: paths.join("\n"),
      });
      setShowViewer(true);
      return;
    }
    const chunk =
      project.chunks.find((c) => keyOf(c) === keyOf(citation)) ||
      project.chunks.find((c) => c.path === citation.path && c.start_line === citation.start_line) ||
      project.chunks.find((c) => c.path === citation.path);
    if (chunk) {
      setSelected(chunk);
      setShowViewer(true);
    }
  }

  function openInExplorer(chunk, nextFilter = "") {
    if (chunk) setSelected(chunk);
    setShowExplorerViewer(true);
    setFilter(nextFilter);
    setTab("code");
  }

  function reset(opts = {}) {
    const fromPop = Boolean(opts && opts.fromPop === true);
    indexPollRunRef.current += 1;
    indexJobIdRef.current = null;
    indexCancelQueuedRef.current = false;
    setIndexing(false);
    setReindexing(false);
    setIndexStopping(false);
    setIndexNotice("");
    flushPendingSave();
    retryBackupRef.current = null;
    askAbortRef.current?.abort();
    askAbortRef.current = null;
    abortVoiceInput();
    stopSpeech();
    setConfirmRetryId(null);
    setAsking("");
    setTypingId(null);
    setEditingId(null);
    setEditText("");
    setFailedEdit(null);
    pendingTitleRef.current = null;
    stickToBottomRef.current = true;
    setShowScrollBtn(false);
    loadedChatIdRef.current = null;
    pendingChatIdRef.current = null;
    skipNextSaveRef.current = false;
    setChats([]);
    setChatId(null);
    setChatLoaded(false);
    setHistoryOpen(false);
    setHistoryError("");
    for (const kind of ["fix", "docs"]) {
      const job = prs[kind]?.scan;
      if (job?.status === "running" && job.jobId) {
        post(`/pr/scan/${job.jobId}/cancel`, {}).catch(() => {});
      }
    }
    save("lastRepo", null);
    lastRouteRef.current = { repo: null, tab: null, file: "", line: null, chat: null };
    if (!fromPop && window.location.hash) {
      window.history.pushState(null, "", window.location.pathname + window.location.search);
    }
    setProject(null);
    setHistory([]);
    setExpandedCites({});
    setQuestion("");
    setFilter("");
    setError("");
    setReindexNotice("");
    clearTimeout(reindexNoticeTimerRef.current);
    reindexNoticeTimerRef.current = null;
    setUrl("");
    setSelected(null);
    setShowViewer(false);
    setShowExplorerViewer(true);
    setDocDraft(null);
    setReviewTab("fix");
    setPrs({ fix: null, docs: null });
    setOpenedPrs([]);
    setSkippedIds({});
    setTab("ask");
    refreshIndexedRepos();
    if (me?.logged_in && myRepos.length === 0) refreshMyRepos();
  }

  const isGenerating = Boolean(asking || typingId !== null);
  const chunks = project?.chunks ?? [];
  const functions = chunks.filter((c) => c.kind === "function").length;
  const classes = chunks.filter((c) => c.kind === "class").length;
  const docs = chunks.filter((c) => c.kind === "doc").length;
  const perFile = {};
  for (const c of chunks) {
    if (!c.path.startsWith("(")) perFile[c.path] = (perFile[c.path] ?? 0) + 1;
  }
  const topFiles = Object.entries(perFile).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const { totalFiles: langFileTotal, languages } = summarizeLanguages(chunks);
  const stackItems = extractStack(chunks);

  const groups = {};
  for (const c of chunks) {
    if (`${c.symbol} ${c.path}`.toLowerCase().includes(filter.toLowerCase())) (groups[c.path] ??= []).push(c);
  }

  const sampleFile = chunks.find((c) => c.path.endsWith(".py"))?.path || chunks.find((c) => c.path !== "(files)")?.path || "README.md";
  const suggestions = [
    "What does this project do?",
    `What is in ${sampleFile}?`,
    `Show me ${sampleFile}`,
    "List all indexed files",
  ];

  const pages = [
    ["ask", "Chat", "spark"],
    ["home", "Overview", "home"],
    ["code", "Files", "folder"],
    ["prs", "PRs", "branch"],
  ];
  const commands = project ? [
    ...pages.map(([id, label]) => ({ id, label, hint: "View", run: () => setTab(id) })),
    ...chunks.map((c) => ({
      id: keyOf(c),
      label: c.symbol,
      hint: c.path,
      run: () => { setSelected(c); setShowViewer(true); setShowExplorerViewer(true); },
    })),
  ] : [];

  const themeBtn = (
    <button
      type="button"
      className="icon-btn"
      onClick={toggleTheme}
      aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
      title={theme === "dark" ? "Light mode" : "Dark mode"}
    >
      <Icon name={theme === "dark" ? "sun" : "moon"} size={16} />
    </button>
  );

  if (!project && !entered && !meLoaded) return <div className="gate" aria-busy="true" />;

  if (!project && !entered && !me?.logged_in) {
    return (
      <div className="auth-screen">
        <svg className="auth-wave auth-wave-bl" viewBox="0 0 760 360" fill="none" aria-hidden="true">
          <path d="M0 70 C 170 40, 290 190, 480 185 C 610 181, 690 255, 760 360 L0 360 Z" fill="#DDD6FE" opacity="0.58" />
          <path d="M0 155 C 145 120, 245 245, 425 250 C 555 253, 635 305, 695 360 L0 360 Z" fill="#C4B5FD" opacity="0.52" />
          <path d="M0 240 C 110 220, 210 300, 360 315 C 450 324, 515 340, 560 360 L0 360 Z" fill="#A78BFA" opacity="0.34" />
        </svg>
        <svg className="auth-wave auth-wave-mid" viewBox="0 0 560 800" fill="none" preserveAspectRatio="none" aria-hidden="true">
          <path d="M120 0 C 340 160, 460 360, 340 580 C 260 720, 140 770, 0 800 L0 0 Z" fill="#EDE9FE" opacity="0.45" />
        </svg>
        <svg className="auth-wave auth-wave-tr" viewBox="0 0 440 280" fill="none" aria-hidden="true">
          <path d="M80 0 C 135 95, 250 115, 345 175 C 400 210, 425 245, 440 280 L440 0 Z" fill="#DDD6FE" opacity="0.58" />
        </svg>

        <svg className="auth-sparkle-mid" width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 2 L14.5 9.5 L22 12 L14.5 14.5 L12 22 L9.5 14.5 L2 12 L9.5 9.5 Z" fill="#9F92FA" />
        </svg>

        <div className="auth-theme-float">{themeBtn}</div>

        <main className="auth-shell">
          <section className="auth-hero">
            <div className="auth-brand">
              <span className="logo"><Icon name="compass" size={18} /></span>
              <span>Code<em>Compass</em></span>
            </div>

            <h1 className="auth-heading">
              Your AI Codebase<br />
              <span className="auth-heading-accent">
                <span className="auth-hl">
                  Onboarding
                  <svg className="auth-heading-underline" viewBox="0 0 220 12" fill="none" preserveAspectRatio="none" aria-hidden="true">
                    <path d="M2 8 Q 110 1 218 7" stroke="#A89BF9" strokeWidth="4.5" strokeLinecap="round" opacity="0.75" />
                  </svg>
                </span>{" "}
                Agent
              </span>
            </h1>

            <p className="auth-sub">
              Ask questions, get accurate answers, and let AI understand your codebase.
            </p>

            <div className="auth-pills">
              <div className="auth-pill">
                <span className="auth-pill-ico"><Icon name="search" size={14} /></span>
                <span>Ask anything about your repository</span>
              </div>
              <div className="auth-pill">
                <span className="auth-pill-ico"><Icon name="code" size={14} /></span>
                <span>Get answers with cited code</span>
              </div>
              <div className="auth-pill">
                <span className="auth-pill-ico"><Icon name="rocket" size={14} /></span>
                <span>Generate first PR with approval</span>
              </div>
            </div>

            <LoginIllustration />
          </section>

          <section className="gate-card" aria-label="Sign in">
            <div className="gate-icon-wrap">
              <svg className="gate-sparkle-svg s1" width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="M12 2 L14.5 9.5 L22 12 L14.5 14.5 L12 22 L9.5 14.5 L2 12 L9.5 9.5 Z" fill="#A598FA" />
              </svg>
              <span className="gate-hero-icon">
                <Icon name="compass" size={30} />
              </span>
              <svg className="gate-sparkle-svg s2" width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="M12 2 L14.5 9.5 L22 12 L14.5 14.5 L12 22 L9.5 14.5 L2 12 L9.5 9.5 Z" fill="#A598FA" />
              </svg>
            </div>

            <h2 className="gate-title">Welcome to <em>CodeCompass</em></h2>
            <p className="gate-lead">Sign in to continue your codebase journey</p>

            {authFailed && <p className="error" role="alert">GitHub sign-in did not finish. Please try again.</p>}

            <div className="gate-actions">
              <button
                type="button"
                className="primary gate-main"
                disabled={!me?.configured}
                title={me?.configured ? undefined : "Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET on the backend first"}
                onClick={() => { window.location.href = `${API}/auth/login`; }}
              >
                <GitHubIcon size={18} />
                <span>Continue with GitHub</span>
                <Icon name="arrow" size={15} />
              </button>

              <div className="auth-or"><span>or</span></div>

              <button type="button" className="gate-guest" onClick={continueAsGuest}>
                <span>Continue without signing in</span>
                <Icon name="arrow" size={15} />
              </button>
            </div>

            <div className="gate-compare">
              <div>
                <b><span className="gate-dot" aria-hidden="true" /> Signed in</b>
                <p>Private repositories, your repository list, and real pull requests opened from your account.</p>
              </div>
              <div>
                <b><span className="gate-dot muted" aria-hidden="true" /> Not signed in</b>
                <p>Public repositories, questions, code explorer, and suggested fixes shown as a dry run.</p>
              </div>
            </div>
          </section>
        </main>
      </div>
    );
  }

  if (!project) {
    const repoRows = myRepos.length > 0
      ? myRepos.slice(0, 8).map((r) => ({
          key: r.full_name,
          name: r.full_name,
          url: r.url,
          badge: r.private ? "Private" : "GitHub",
          isPrivate: r.private,
        }))
      : recent.map((u) => ({
          key: u,
          name: u.replace("https://github.com/", ""),
          url: u,
          badge: "Recent",
          isPrivate: false,
        }));

    return (
      <div className={sidebarOpen ? "shell expanded" : "shell"}>
        <aside className="sidebar">
          <div className="sidebar-top">
            <button
              type="button"
              className="rail-toggle"
              onClick={toggleSidebar}
              aria-expanded={sidebarOpen}
              aria-label={sidebarOpen ? "Collapse sidebar" : "Expand sidebar"}
              title={sidebarOpen ? "Collapse sidebar" : "Expand sidebar"}
            >
              <span className="rail-logo">
                <Icon name="compass" size={19} />
              </span>
              {sidebarOpen && <span className="rail-brand">CodeCompass</span>}
              {sidebarOpen && (
                <span className="rail-chevron" aria-hidden="true">
                  <Icon name="chevronLeft" size={15} />
                </span>
              )}
            </button>
          </div>

          <nav className="sidebar-nav" aria-label="Primary">
            <button type="button" className="nav-item on">
              <Icon name="home" size={17} />
              <span>Repos</span>
            </button>
            {pages.filter(([id]) => id !== "home").map(([id, label, icon]) => (
              <button
                key={id}
                type="button"
                className="nav-item"
                disabled
                title="Index a repository first"
              >
                <Icon name={icon} size={17} />
                <span>{label}</span>
              </button>
            ))}
          </nav>
        </aside>

        <div className="content">
          <header className="topbar">
            <div className="topbar-left">
              <div className="topbar-title-row">
                <h1>Repositories</h1>
              </div>
              <p className="topbar-sub">Connect a GitHub repository to explore, ask questions, and review code</p>
            </div>
            <div className="topbar-actions">
              <GitHubChip me={me} onSignOut={signOut} theme={theme} onToggleTheme={toggleTheme} />
              {!me?.logged_in && themeBtn}
            </div>
          </header>

          <div className="workspace">
            <div className="overview-pane">
              <div className="connect-banner">
                <div className="welcome-banner-left">
                  <div className="welcome-rocket" aria-hidden="true">
                    <Icon name="compass" size={28} />
                  </div>
                  <div>
                    <h3>Welcome back{me?.logged_in && me.login ? `, ${me.login}` : ""}!</h3>
                    <p>Read any codebase like you wrote it — index a repository to unlock AI chat, file explorer, architecture map, and PR agent.</p>
                  </div>
                </div>

                <form className="index-bar connect-bar" onSubmit={indexRepo}>
                  <input
                    aria-label="Repository URL"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="https://github.com/owner/repo"
                    required
                    disabled={indexing || reindexing || Boolean(openingRepo)}
                  />
                  <button className="primary" disabled={indexing || reindexing || Boolean(openingRepo)}>
                    {indexing ? <><span className="spinner" /> Indexing</> : <>Index repo <Icon name="arrow" size={15} /></>}
                  </button>
                </form>

                {indexing && (
                  <Pipeline
                    stage={indexStage}
                    embedDone={embedProgress.done}
                    embedTotal={embedProgress.total}
                    embedEta={embedProgress.etaText}
                    onStop={cancelIndexing}
                    stopping={indexStopping}
                  />
                )}
                {indexNotice && (
                  <div className="connect-notice" role="status" aria-live="polite">
                    {indexNotice}
                  </div>
                )}
                {error && <p className="error connect-error" role="alert">{error}</p>}
              </div>

              <div className="connect-grid">
                <div className="connect-left">
                  {indexedRepos.length > 0 && (
                    <div className="surface-card">
                      <div className="panel-head">
                        <h3>Indexed repositories</h3>
                        <span className="muted small">{indexedRepos.length} ready</span>
                      </div>
                      <div className="repo-list">
                        {indexedRepos.map((r) => (
                          <button
                            key={r.repo}
                            type="button"
                            className="repo-row"
                            disabled={indexing || Boolean(openingRepo)}
                            onClick={() => openIndexedRepo(r.repo)}
                          >
                            <span className="repo-row-icon">
                              <Icon name="folder" size={15} />
                            </span>
                            <span className="repo-row-name">{r.repo}</span>
                            <span className="repo-row-badge">
                              {r.files} files{r.commit ? ` · ${r.commit}` : ""}
                            </span>
                            <span className="repo-row-go">
                              {openingRepo === r.repo ? "Opening..." : <>Open <Icon name="arrow" size={13} /></>}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="surface-card">
                    <div className="panel-head">
                      <h3>{me?.logged_in || myRepos.length > 0 ? "Your Repositories" : "Recent Repositories"}</h3>
                      <span className="muted small">
                        {myReposLoading && myRepos.length === 0 ? "Loading..." : `${repoRows.length} available`}
                      </span>
                    </div>

                    {me?.logged_in && myReposError && myRepos.length === 0 && (
                      <div className="review-empty" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: repoRows.length > 0 ? 12 : 0 }}>
                        <span className="error" style={{ margin: 0 }}>{myReposError}</span>
                        <button type="button" className="recent-btn" onClick={refreshMyRepos}>Retry</button>
                      </div>
                    )}

                    {repoRows.length > 0 ? (
                      <div className="repo-list">
                        {repoRows.map((r) => (
                          <button
                            key={r.key}
                            type="button"
                            className="repo-row"
                            disabled={indexing || Boolean(openingRepo)}
                            onClick={() => indexRepo(null, r.url)}
                          >
                            <span className="repo-row-icon">
                              <Icon name={r.isPrivate ? "lock" : "branch"} size={15} />
                            </span>
                            <span className="repo-row-name">{r.name}</span>
                            <span className={`repo-row-badge ${r.isPrivate ? "priv" : ""}`}>{r.badge}</span>
                            <span className="repo-row-go">
                              Index <Icon name="arrow" size={13} />
                            </span>
                          </button>
                        ))}
                      </div>
                    ) : (
                      !myReposError && (
                        <div className="review-empty">
                          {myReposLoading
                            ? "Loading your GitHub repositories..."
                            : "Paste any public GitHub URL above to start indexing your first codebase."}
                        </div>
                      )
                    )}

                    {myRepos.length > 0 && recent.length > 0 && (
                      <div className="recent-strip">
                        <span className="muted small">Recent URLs:</span>
                        {recent.map((u) => (
                          <button key={u} type="button" className="recent-btn" disabled={indexing || Boolean(openingRepo)} onClick={() => indexRepo(null, u)}>
                            {u.replace("https://github.com/", "")}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                <div className="connect-right">
                  <Demo />
                  <div className="how compact-how">
                    {[
                      ["01", "Index", "Cloned & parsed across languages into symbols and docs."],
                      ["02", "Ask", "Semantic + exact search with clickable line citations."],
                      ["03", "Review", "Automated bug & doc PRs with surgical diffs."],
                    ].map(([n, t, d]) => (
                      <div key={n}>
                        <b>{n}</b>
                        <h3>{t}</h3>
                        <p className="muted">{d}</p>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const headerMeta = {
    ask: { title: "Chat", sub: `${project.repo} · Ask anything about your codebase` },
    home: { title: "Overview", sub: `${project.repo} · Your codebase at a glance` },
    code: { title: "Files", sub: `${project.repo} · ${project.files} files · ${chunks.length} chunks` },
    arch: { title: "Architecture", sub: `${project.repo} · Explore the project structure` },
    prs: { title: "PR Agent", sub: `${project.repo} · Find issues and create pull requests` },
  }[tab];

  return (
    <div className={sidebarOpen ? "shell expanded" : "shell"}>
      <aside className="sidebar">
        <div className="sidebar-top">
          <button
            type="button"
            className="rail-toggle"
            onClick={toggleSidebar}
            aria-expanded={sidebarOpen}
            aria-label={sidebarOpen ? "Collapse sidebar" : "Expand sidebar"}
            title={sidebarOpen ? "Collapse sidebar" : "Expand sidebar"}
          >
            <span className="rail-logo">
              <Icon name="compass" size={19} />
            </span>
            {sidebarOpen && <span className="rail-brand">CodeCompass</span>}
            {sidebarOpen && (
              <span className="rail-chevron" aria-hidden="true">
                <Icon name="chevronLeft" size={15} />
              </span>
            )}
          </button>
        </div>

        <nav className="sidebar-nav" aria-label="Primary">
          {pages.map(([id, label, icon]) => (
            <button
              key={id}
              type="button"
              className={tab === id ? "nav-item on" : "nav-item"}
              onClick={() => setTab(id)}
              title={!sidebarOpen ? label : undefined}
            >
              <Icon name={icon} size={17} />
              <span>{label}</span>
            </button>
          ))}
        </nav>

        {sidebarOpen && (
          <div className="sidebar-repo">
            <span className="sidebar-repo-label">Repository</span>
            <strong className="sidebar-repo-name">{project.repo}</strong>
            <span className="sidebar-repo-meta">{project.files} files · {chunks.length} chunks</span>
          </div>
        )}

        <div className="sidebar-bottom">
          <button
            type="button"
            className="rail-util"
            onClick={() => setPalette(true)}
            title="Search files and symbols (Ctrl K)"
            aria-label="Quick search"
          >
            <Icon name="search" size={16} />
            {sidebarOpen && <span>Search</span>}
            {sidebarOpen && <kbd>Ctrl K</kbd>}
          </button>
          {!me?.logged_in && (
            <button
              type="button"
              className="rail-util"
              onClick={toggleTheme}
              title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
              aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            >
              <Icon name={theme === "dark" ? "sun" : "moon"} size={16} />
              {sidebarOpen && <span>{theme === "dark" ? "Light mode" : "Dark mode"}</span>}
            </button>
          )}
          <button
            type="button"
            className="rail-util"
            onClick={reset}
            disabled={!!asking}
            title="Index another repository"
            aria-label="New repository"
          >
            <Icon name="plus" size={16} />
            {sidebarOpen && <span>New repository</span>}
          </button>
        </div>
      </aside>

      <div className="content">
        <header className="topbar">
          <div className="topbar-left">
            <div className="topbar-title-row">
              <h1>{headerMeta.title}</h1>
            </div>
            <p className="topbar-sub">{headerMeta.sub}</p>
            {project.commit && (
              <p className="topbar-commit">Indexed at {project.commit}</p>
            )}
          </div>
          <div className="topbar-actions">
            {tab === "ask" && (
              <>
                <button
                  type="button"
                  className="search-btn"
                  onClick={() => startNewChat()}
                  disabled={isGenerating || !chatLoaded}
                >
                  <Icon name="plus" size={15} />
                  <span>New chat</span>
                </button>
                <button
                  ref={historyBtnRef}
                  type="button"
                  className={historyOpen ? "search-btn on" : "search-btn"}
                  onClick={openHistoryDrawer}
                  aria-label="Chat history"
                  aria-expanded={historyOpen}
                  title="Chat history"
                >
                  <Icon name="clock" size={15} />
                  <span>History</span>
                </button>
              </>
            )}
            {tab === "prs" && (
              <>
                <button
                  type="button"
                  className={reviewTab === "fix" ? "primary" : "search-btn"}
                  aria-pressed={reviewTab === "fix"}
                  disabled={reindexing}
                  onClick={() => setReviewTab("fix")}
                >
                  Find a bug fix
                </button>
                <button
                  type="button"
                  className={reviewTab === "docs" ? "primary" : "search-btn"}
                  aria-pressed={reviewTab === "docs"}
                  disabled={reindexing}
                  onClick={() => setReviewTab("docs")}
                >
                  Suggest docs
                </button>
              </>
            )}
            <button
              type="button"
              className="search-btn"
              onClick={() => indexRepo(null, project.url, { reindex: true })}
              disabled={!project?.url || indexing || reindexing || Boolean(openingRepo)}
              aria-label="Re-index repository"
              title={!project?.url ? "Open the repository from its URL first" : "Re-index repository"}
            >
              {reindexing ? (
                <>
                  <span className="spinner" aria-hidden="true" />
                  <span>Re-indexing...</span>
                </>
              ) : (
                <>
                  <Icon name="refresh" size={15} />
                  <span>Re-index</span>
                </>
              )}
            </button>
            <GitHubChip
              me={me}
              onSignOut={signOut}
              theme={theme}
              onToggleTheme={toggleTheme}
              onSwitchRepo={reset}
            />
          </div>
        </header>

        {reindexing && (
          <Pipeline
            stage={indexStage}
            embedDone={embedProgress.done}
            embedTotal={embedProgress.total}
            embedEta={embedProgress.etaText}
            onStop={cancelIndexing}
            stopping={indexStopping}
            className="workspace-pipe"
          />
        )}

        {reindexNotice && (
          <div className={reindexNotice.includes("stopped") ? "reindex-notice stopped" : "reindex-notice"} role="status" aria-live="polite">
            <Icon name={reindexNotice.includes("stopped") ? "close" : "check"} size={14} />
            <span>{reindexNotice}</span>
          </div>
        )}

        {tab !== "ask" && error && (
          <p className="error" role="alert" style={{ margin: "12px 26px 0" }}>{error}</p>
        )}

        <div className="workspace" key={tab}>
          {tab === "ask" && (
            <div className={showViewer ? "split-pane with-viewer" : "split-pane solo"}>
              <section className="chat-pane" aria-label="Chat">
                <div className="thread-wrap">
                  <div className="thread" ref={threadRef} onScroll={handleThreadScroll} aria-live="polite">
                    {history.length === 0 && !asking && !failedEdit && (
                      <div className="empty-chat">
                        <ChatHeroArt />
                        <h3>Ask about <span className="grad-text">{project.repo}</span></h3>
                        <p className="muted">
                          Get instant answers, explore your repository and let our AI help you understand your project better.
                        </p>
                        <div className="suggestions">
                          {suggestions.map((q, i) => (
                            <button
                              type="button"
                              key={q}
                              style={{ animationDelay: `${i * 55}ms` }}
                              onClick={() => askQuestion(q)}
                            >
                              {q}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {history.map((item, idx) => {
                      const showGeneralBadge =
                        item.found && item.citations.length === 0 && /^General knowledge\b/i.test(item.answer);
                      const displayAnswer = showGeneralBadge
                        ? item.answer.replace(/^General knowledge \(not from this repository\):?\s*/i, "")
                        : item.answer;
                      const expanded = !!expandedCites[item.id];
                      const visibleCitations = expanded ? item.citations : item.citations.slice(0, 6);
                      const hiddenCount = item.citations.length - visibleCitations.length;
                      const isEditing = editingId === item.id;

                      return (
                        <div className="turn" key={item.id}>
                          {isEditing ? (
                            <div className="msg-edit-box">
                              <textarea
                                ref={editBoxRef}
                                className="msg-edit-input"
                                aria-label="Edit message text"
                                rows={1}
                                value={editText}
                                onChange={(e) => {
                                  setEditText(e.target.value);
                                  autoResizeTextarea(e.target);
                                }}
                                onKeyDown={(e) => {
                                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                                    e.preventDefault();
                                    if (editText.trim() && !isGenerating && !reindexing) {
                                      askQuestion(editText, { baseHistory: history.slice(0, idx), editIndex: idx });
                                    }
                                  } else if (e.key === "Escape") {
                                    e.preventDefault();
                                    cancelEditMessage();
                                  }
                                }}
                              />
                              <div className="msg-edit-actions">
                                <button type="button" onClick={cancelEditMessage}>
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  className="primary"
                                  disabled={!editText.trim() || isGenerating || reindexing}
                                  onClick={() => askQuestion(editText, { baseHistory: history.slice(0, idx), editIndex: idx })}
                                >
                                  Save &amp; resend
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="msg-user-row">
                              <div className="msg-user-actions">
                                <button
                                  type="button"
                                  className="msg-action-btn"
                                  aria-label="Copy message"
                                  title={copiedMsgId === item.id ? "Copied" : "Copy message"}
                                  onClick={() => copyUserMessage(item)}
                                >
                                  <Icon name={copiedMsgId === item.id ? "check" : "copy"} size={13} />
                                </button>
                                <button
                                  type="button"
                                  className="msg-action-btn"
                                  aria-label="Edit message"
                                  title="Edit message"
                                  disabled={isGenerating || reindexing}
                                  onClick={() => startEditMessage(item)}
                                >
                                  <Icon name="edit" size={13} />
                                </button>
                              </div>
                              <div className="msg-user">{item.question}</div>
                            </div>
                          )}

                          <div className="ai-row">
                            <span className="ai-avatar" aria-hidden="true">
                              <Icon name="compass" size={16} />
                            </span>
                            <div className={item.found ? "msg-ai" : "msg-ai missing"}>
                              {showGeneralBadge && (
                                <div className="general-badge">
                                  General knowledge (not from this repository)
                                </div>
                              )}

                              <div className="answer">
                                {item.id === typingId ? (
                                  <Typed
                                    text={displayAnswer}
                                    stopSeq={stopSeq}
                                    onTick={followOutput}
                                    onStop={(partial) => handleStopTyping(item, partial)}
                                    onDone={() => setTypingId(null)}
                                  />
                                ) : (
                                  <AnswerContent text={displayAnswer} citations={item.citations} onCite={openCitation} />
                                )}
                              </div>

                              {!item.found && item.id !== typingId && (
                                <div className="doc-fix-row">
                                  <button
                                    type="button"
                                    className="draft-doc-btn"
                                    onClick={() => generateDocFix(item.question)}
                                    disabled={drafting}
                                  >
                                    <Icon name="file" size={14} />
                                    <span>{drafting ? "Drafting..." : "Draft Documentation Fix"}</span>
                                  </button>
                                </div>
                              )}

                              {item.citations.length > 0 && item.id !== typingId && (
                                <div className="cite-row">
                                  {visibleCitations.map((c) => (
                                    <button
                                      key={c.number}
                                      type="button"
                                      className={
                                        showViewer && selected && selected.path === c.path && selected.start_line === c.start_line
                                          ? "cite-pill active"
                                          : "cite-pill"
                                      }
                                      onClick={() => openCitation(c)}
                                    >
                                      [{c.number}] {c.path}:{c.start_line}
                                    </button>
                                  ))}
                                  {item.citations.length > 6 && (
                                    <button
                                      type="button"
                                      className="cite-pill"
                                      onClick={() => setExpandedCites((m) => ({ ...m, [item.id]: !expanded }))}
                                    >
                                      {expanded ? "Show less" : `+${hiddenCount} more`}
                                    </button>
                                  )}
                                </div>
                              )}

                              {item.id !== typingId && (
                                <>
                                  <div
                                    className={
                                      copiedAnswerId === item.id || speakingId === item.id || confirmRetryId === item.id
                                        ? "msg-ai-actions active"
                                        : "msg-ai-actions"
                                    }
                                  >
                                    <button
                                      type="button"
                                      className={copiedAnswerId === item.id ? "msg-action-btn on" : "msg-action-btn"}
                                      aria-label="Copy answer"
                                      title={copiedAnswerId === item.id ? "Copied" : "Copy answer"}
                                      onClick={() => copyAnswer(item, displayAnswer)}
                                    >
                                      <Icon name={copiedAnswerId === item.id ? "check" : "copy"} size={14} />
                                    </button>
                                    {speechSupported && (
                                      <button
                                        type="button"
                                        className={speakingId === item.id ? "msg-action-btn on" : "msg-action-btn"}
                                        aria-label={speakingId === item.id ? "Stop reading" : "Read answer aloud"}
                                        aria-pressed={speakingId === item.id}
                                        title={speakingId === item.id ? "Stop reading" : "Read answer aloud"}
                                        onClick={() => toggleSpeakAnswer(item, displayAnswer)}
                                      >
                                        {speakingId === item.id ? (
                                          <span className="ai-stop-square" aria-hidden="true" />
                                        ) : (
                                          <Icon name="speaker" size={14} />
                                        )}
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className="msg-action-btn"
                                      aria-label="Try again"
                                      title="Try again"
                                      disabled={isGenerating || reindexing}
                                      onClick={() => {
                                        if (idx < history.length - 1) {
                                          setConfirmRetryId((cur) => (cur === item.id ? null : item.id));
                                        } else {
                                          retryTurn(idx);
                                        }
                                      }}
                                    >
                                      <Icon name="refresh" size={14} />
                                    </button>
                                  </div>

                                  {confirmRetryId === item.id && (
                                    <div className="ai-retry-confirm" role="alertdialog" aria-label="Confirm retry">
                                      <span>This removes the later messages. Retry anyway?</span>
                                      <div className="ai-retry-confirm-btns">
                                        <button type="button" onClick={() => setConfirmRetryId(null)}>
                                          Cancel
                                        </button>
                                        <button
                                          type="button"
                                          className="primary"
                                          disabled={isGenerating || reindexing}
                                          onClick={() => retryTurn(idx)}
                                        >
                                          Retry
                                        </button>
                                      </div>
                                    </div>
                                  )}
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}

                    {asking && (
                      <div className="turn">
                        <div className="msg-user">{asking}</div>
                        <div className="msg-ai thinking">
                          <div className="skeleton"><i /><i /><i /></div>
                          <span className="muted small">Reading the code...</span>
                        </div>
                      </div>
                    )}

                    {failedEdit && !asking && (
                      <div className="turn">
                        <div className="msg-user-row">
                          <div className="msg-user">{failedEdit.question}</div>
                        </div>
                        <div className="edit-retry-row">
                          {error && <p className="error" role="alert">{error}</p>}
                          <button
                            type="button"
                            className="primary"
                            disabled={isGenerating || reindexing}
                            onClick={() => askQuestion(failedEdit.question, { baseHistory: failedEdit.prefix, editIndex: failedEdit.editIndex })}
                          >
                            Retry
                          </button>
                        </div>
                      </div>
                    )}
                    <div ref={chatEnd} />
                  </div>

                  {showScrollBtn && (
                    <button
                      type="button"
                      className="scroll-bottom-btn"
                      onClick={() => scrollToBottom(true)}
                      aria-label="Scroll to latest response"
                      title="Jump to latest response"
                    >
                      <Icon name="down" size={16} />
                    </button>
                  )}
                </div>

                {error && !failedEdit && <p className="error chat-error" role="alert">{error}</p>}

                <form className="chat-input-bar" onSubmit={(e) => { e.preventDefault(); if (!isGenerating && !reindexing) askQuestion(question); }}>
                  <input
                    ref={questionInputRef}
                    aria-label="Question"
                    value={question}
                    onChange={handleQuestionChange}
                    placeholder={listening ? "Listening... speak your question" : `Ask a question or request a file (e.g. Show me ${sampleFile})...`}
                  />
                  {listening && voiceMode === "recorder" && (
                    <span
                      className="voice-timer"
                      aria-label={`Recording duration ${formatVoiceElapsed(voiceElapsed)}`}
                      style={{ fontSize: "12px", color: "var(--danger)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", flexShrink: 0 }}
                    >
                      {formatVoiceElapsed(voiceElapsed)}
                    </span>
                  )}
                  <button
                    type="button"
                    className={listening ? "mic-btn listening" : "mic-btn"}
                    onClick={toggleVoiceInput}
                    disabled={isGenerating || transcribing}
                    aria-label={transcribing ? "Transcribing..." : (listening ? "Stop voice input" : "Voice input")}
                    aria-pressed={listening}
                    aria-busy={transcribing}
                    title={transcribing ? "Transcribing..." : (listening ? "Stop voice input" : "Voice input")}
                    style={
                      transcribing
                        ? { width: "auto", padding: "0 10px", fontSize: "12px", whiteSpace: "nowrap" }
                        : listening && voiceMode === "recorder"
                          ? {
                              position: "relative",
                              overflow: "hidden",
                              boxShadow: voiceLevel > 0.02 ? `0 0 0 ${Math.max(1, Math.round(voiceLevel * 5))}px var(--danger-line)` : undefined,
                            }
                          : undefined
                    }
                  >
                    {transcribing ? "Transcribing..." : <Icon name="mic" size={16} />}
                    {listening && voiceMode === "recorder" && !transcribing && (
                      <span
                        className="voice-level-bar"
                        aria-hidden="true"
                        style={{
                          position: "absolute",
                          left: 4,
                          right: 4,
                          bottom: 2,
                          height: 3,
                          borderRadius: 2,
                          background: "currentColor",
                          opacity: 0.85,
                          transformOrigin: "left center",
                          transform: `scaleX(${Math.max(0.08, Math.min(1, voiceLevel))})`,
                          transition: "transform 60ms linear",
                          pointerEvents: "none",
                        }}
                      />
                    )}
                  </button>
                  {isGenerating ? (
                    <button
                      type="button"
                      className="send-btn stop-btn"
                      onClick={stopGenerating}
                      aria-label="Stop generating"
                      title="Stop generating"
                    >
                      <span className="stop-square" aria-hidden="true" />
                    </button>
                  ) : (
                    <button type="submit" className="send-btn" disabled={!question.trim() || reindexing} aria-label="Send" title="Send">
                      <Icon name="up" size={16} />
                    </button>
                  )}
                </form>
              </section>

              {showViewer && (
                <CodeViewer
                  chunk={selected}
                  activeKey={selected ? keyOf(selected) : "empty"}
                  onClose={() => setShowViewer(false)}
                />
              )}
            </div>
          )}

          {tab === "code" && (
            <div className={showExplorerViewer ? "split-pane explorer-split" : "split-pane explorer-split solo"}>
              <aside className="tree-pane">
                <div className="tree-search">
                  <input
                    aria-label="Filter files and symbols"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    placeholder="Filter file or symbol..."
                  />
                </div>
                <div className="tree">
                  {Object.entries(groups).map(([path, items]) => (
                    <div key={path} className="tree-group">
                      <div className="tree-path">{path}</div>
                      {items.map((c) => (
                        <button
                          key={keyOf(c)}
                          type="button"
                          className={selected && keyOf(selected) === keyOf(c) ? "tree-item on" : "tree-item"}
                          onClick={() => { setSelected(c); setShowExplorerViewer(true); }}
                        >
                          <span className={`tag ${c.kind}`}>{c.kind === "class" ? "C" : c.kind === "doc" ? "D" : "f"}</span>
                          <span className="tree-symbol">{c.symbol}</span>
                        </button>
                      ))}
                    </div>
                  ))}
                  {Object.keys(groups).length === 0 && <p className="muted pad">No matches</p>}
                </div>
              </aside>

              {showExplorerViewer && (
                <CodeViewer
                  chunk={selected}
                  activeKey={selected ? keyOf(selected) : "empty"}
                  onClose={() => setShowExplorerViewer(false)}
                />
              )}
            </div>
          )}

          {tab === "home" && (
            <div className="overview-pane">
              <div className="welcome-banner">
                <div className="welcome-banner-left">
                  <div className="welcome-rocket" aria-hidden="true">
                    <Icon name="compass" size={28} />
                  </div>
                  <div>
                    <h3>Welcome back{me?.logged_in && me.login ? `, ${me.login}` : ""}!</h3>
                    <p>Explore, understand and take action on <b>{project.repo}</b> ({project.files} files · {chunks.length} chunks).</p>
                  </div>
                </div>
                <div className="welcome-banner-actions">
                  <button type="button" className="banner-btn" onClick={() => setTab("ask")}>
                    <span>AI Code Chat</span>
                    <Icon name="arrow" size={15} />
                  </button>
                  <button type="button" className="banner-ghost-btn" onClick={reset} disabled={!!asking}>
                    <Icon name="branch" size={14} />
                    <span>Connect Repository</span>
                  </button>
                </div>
              </div>

              <div className="figures">
                {[
                  ["Indexed Files", project.files, "file"],
                  ["Code Symbols", functions + classes, "code"],
                  ["Questions Answered", history.length, "spark"],
                  ["PR Drafts", openedPrs.length, "branch"],
                ].map(([label, value, icon], i) => (
                  <div className="figure" style={{ animationDelay: `${i * 60}ms` }} key={label}>
                    <div className="figure-top">
                      <span className="figure-icon"><Icon name={icon} size={16} /></span>
                      <span className="muted">{label}</span>
                    </div>
                    <div className="figure-bottom">
                      <strong><CountUp value={value} /></strong>
                      <SparklineSvg seed={i} />
                    </div>
                  </div>
                ))}
              </div>

              <div className="overview-two-col">
                <div className="surface-card">
                  <div className="panel-head">
                    <h3>Busiest files</h3>
                    <button type="button" className="link-action" onClick={() => setTab("code")}>
                      View all <Icon name="arrow" size={13} />
                    </button>
                  </div>
                  <div className="meter-list">
                    {topFiles.map(([path, count], i) => (
                      <button
                        type="button"
                        className="meter"
                        key={path}
                        onClick={() => openInExplorer(chunks.find((c) => c.path === path))}
                      >
                        <span className="meter-path">{path}</span>
                        <div className="meter-track">
                          <i style={{ width: `${(count / topFiles[0][1]) * 100}%`, animationDelay: `${i * 70}ms` }} />
                        </div>
                        <b>{count}</b>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="surface-card">
                  <div className="panel-head">
                    <h3>Quick Actions</h3>
                  </div>
                  <div className="quick-actions">
                    {[
                      ["AI Code Chat", "spark", () => setTab("ask")],
                      ["Files Explorer", "folder", () => setTab("code")],
                      ["PR Agent", "branch", () => setTab("prs")],
                    ].map(([label, icon, act]) => (
                      <button key={label} type="button" className="quick-action-btn" onClick={act}>
                        <span className="qa-left">
                          <span className="qa-icon"><Icon name={icon} size={16} /></span>
                          <span>{label}</span>
                        </span>
                        <Icon name="arrow" size={15} />
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="onboarding-grid">
                <div className="onboarding-hero-card">
                  <BookArt />
                  <div className="onboarding-copy">
                    <h3>Your Personalized Onboarding Guide</h3>
                    <p className="muted">
                      An easy guide to understand <b>{project.repo}</b>, with key modules, detected stack, and suggested reading order.
                    </p>
                    <button
                      type="button"
                      className="primary"
                      onClick={() => downloadOnboardingGuide(project, chunks, languages, stackItems, topFiles)}
                    >
                      <span>Download Guide</span>
                      <Icon name="download" size={15} />
                    </button>
                  </div>
                </div>

                <div className="surface-card onboarding-contents">
                  <h3>Contents</h3>
                  <ul>
                    {[
                      "Project Overview",
                      "Architecture & Key Modules",
                      "Languages & Dependencies",
                      `Documentation (${docs} sections)`,
                      "Suggested Reading Order",
                    ].map((item) => (
                      <li key={item}>
                        <span className="check-dot"><Icon name="check" size={12} /></span>
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>

              {languages.length > 0 && (
                <div className="stats-card">
                  <div className="panel-head">
                    <h3>Files by language</h3>
                    <span className="muted small">{langFileTotal} files total</span>
                  </div>
                  <div className="mix" role="img" aria-label="Share of indexed files by language">
                    {languages.map((lang) => (
                      <i
                        key={lang.label}
                        style={{
                          width: `${(lang.count / Math.max(langFileTotal, 1)) * 100}%`,
                          background: lang.color,
                        }}
                        title={`${lang.label}: ${lang.count} files`}
                      />
                    ))}
                  </div>
                  <div className="lang-grid">
                    {languages.map((lang) => {
                      const pct = Math.round((lang.count / Math.max(langFileTotal, 1)) * 100);
                      const sampleChunk = chunks.find((c) => c.path === lang.samplePath);
                      return (
                        <button
                          key={lang.label}
                          type="button"
                          className="lang-card"
                          onClick={() => openInExplorer(sampleChunk)}
                          title={`Open ${lang.samplePath} in Files`}
                        >
                          <span className="lang-name">
                            <i className="lang-dot" style={{ background: lang.color }} />
                            {lang.label}
                          </span>
                          <span className="lang-count">
                            <b>{lang.count}</b>
                            <small>{pct}%</small>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {stackItems.length > 0 && (
                <div className="stats-card">
                  <div className="panel-head">
                    <h3>Detected stack</h3>
                    <span className="muted small">From dependencies &amp; imports</span>
                  </div>
                  <div className="stack-list">
                    {stackItems.map((pkg) => (
                      <span className="stack-pill" key={pkg}>{pkg}</span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === "arch" && (
            <ArchitectureView
              project={project}
              chunks={chunks}
              languages={languages}
              stackItems={stackItems}
              onOpenModule={(mod) => {
                const match = mod.chunk || chunks.find((c) => c.path === mod.samplePath) || chunks[0];
                const prefix = mod.name === "(root)" ? "" : mod.name;
                openInExplorer(match, prefix);
              }}
            />
          )}

          {tab === "prs" && (
            <ReviewsBoard
              kind={reviewTab}
              pr={prs[reviewTab]}
              openedPrs={openedPrs}
              skippedIds={skippedIds}
              onSelect={(item) => setPrs((all) => ({ ...all, [reviewTab]: { ...all[reviewTab], selected: item } }))}
              onSkip={skipPr}
              onApprove={approvePr}
              onCancelScan={() => stopScan(reviewTab)}
              onStartScan={startScan}
            />
          )}
        </div>
      </div>

      {palette && <Palette commands={commands} onClose={() => setPalette(false)} />}
      {docDraft !== null && <Modal markdown={docDraft} onClose={() => setDocDraft(null)} />}
      {historyOpen && (
        <ChatHistoryDrawer
          chats={chats}
          chatId={chatId}
          loading={historyLoading}
          error={historyError}
          onClose={() => closeHistoryDrawer(true)}
          onSelect={(id) => openChat(id)}
          onRename={saveChatRename}
          onDelete={deleteChat}
        />
      )}
    </div>
  );
}
