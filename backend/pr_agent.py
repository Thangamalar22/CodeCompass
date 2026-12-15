"""PR agent: finds an undocumented function, drafts a docstring/JSDoc with the LLM, builds the diff itself,
and opens a pull request only after a person approves. By default it runs in dry-run mode (nothing leaves
this computer). Real mode needs PR_DRY_RUN=0 and GITHUB_TOKEN (set in the terminal, never in a file).

The model only writes the sentence of documentation. The code change itself is made here, so the diff is
always exact and a bad model answer cannot break the file."""
import ast
import base64
import difflib
import json
import os
import re
import textwrap
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextvars import ContextVar, copy_context
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import github_auth
from ask import complete as _real_complete

_scan_job = ContextVar("scan_job", default=None)


def complete(messages):
    """ask.complete, plus: inside a scan, count the calls that no model answered (rate limit, no connection),
    so a scan never reports 'no bugs' when the model was simply unreachable."""
    out = _real_complete(messages)
    job = _scan_job.get()
    if job is not None and out is None:
        with job["lock"]:
            job["failed"] += 1
    return out


SKIP_DIRS = {".git", ".venv", "venv", "node_modules", "__pycache__", "dist", "build", "tests", "test"}
JS_EXT = {".js", ".jsx", ".ts", ".tsx", ".mjs"}
JS_FUNC = re.compile(r"^(\s*)(?:export\s+)?(?:default\s+)?(?:async\s+)?"
                     r"(?:function\s*\*?\s*(\w+)\s*\(|(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>)")
EMPTY_CATCH_RE = re.compile(r"catch\s*(?:\([^)]*\))?\s*\{\s*\}")
JS_EVAL_RE = re.compile(r"\b(?:eval|Function)\s*\(")
JS_XSS_RE = re.compile(r"dangerouslySetInnerHTML|\.innerHTML\s*=")
JS_SQLI_RE = re.compile(r"\.(?:query|execute)\s*\(\s*(?:`[^`]*\$\{|['\"][^'\"]*['\"]\s*\+)")
JS_CMDI_RE = re.compile(r"\b(?:exec|execSync)\s*\(\s*(?:`[^`]*\$\{|[^)]*\+)")
SECRET_RE = re.compile(r"(?:password|secret|api_?key|jwt_?secret|token)\s*[:=]\s*['\"][^'\"]{6,}['\"]", re.I)
PY_SQLI_RE = re.compile(r"\.execute\s*\(\s*(?:f['\"]|['\"][^'\"]*['\"]\s*(?:%|\+|\.format))")
DOC_WINDOW = 5
FIX_WINDOW = 32
MAX_PROPOSALS = 5
BATCH_SIZE = 8
BATCH_CHARS = 12000
MAX_REVIEW_CHARS = 6500
MAX_DIFF_CHANGED_LINES = 14
RISK_ORDER = {"High": 0, "Medium": 1, "Low": 2}
RISK_BY_CATEGORY = {
    "Security": "High",
    "Async / Concurrency": "High",
    "Resource / Memory": "High",
    "Logic": "Medium",
    "Null / Edge Case": "Medium",
    "Error Handling": "Medium",
    "Validation / Type": "Low",
    "Performance": "Low",
}
REVIEW_CRITERIA = (
    "Review for REAL bugs across all error categories:\n"
    "- Security: SQL/command/code injection, XSS, path traversal, auth/permission bypass, hardcoded secrets/tokens, "
    "weak crypto (MD5/SHA1), verify=False, unsafe deserialization (pickle/yaml.load), SSRF.\n"
    "- Logic & edge cases: wrong conditions, off-by-one errors, inverted booleans, wrong return values, "
    "unhandled None/null/undefined/empty values.\n"
    "- Error handling & reliability: bare except / empty catch, swallowed errors, unguarded JSON.parse or I/O.\n"
    "- Concurrency & async: missing await, race conditions, mutable default arguments, shared mutable state.\n"
    "- Resource & performance: unclosed files/connections/locks, infinite loops, severe resource leaks.\n"
    "Do NOT report style, naming, missing docs, or speculative problems."
)
CATEGORIES = ("Security", "Logic", "Error Handling", "Null / Edge Case", "Async / Concurrency", "Resource / Memory", "Validation / Type", "Performance")
DONE_FILE = Path(__file__).resolve().parent / "pr_done.json"
SESSION_DONE = set()      # approved in this run (dry run included); real PRs are also saved in DONE_FILE
PROPOSALS = {}            # id -> proposal; approval only accepts an id we created, never text from the browser


def _key(repo, c, kind):
    return f"{repo}|{c['path']}|{c['name']}|{kind}"


def _is_done(key):
    if key in SESSION_DONE:
        return True
    try:
        return key in json.loads(DONE_FILE.read_text())
    except (OSError, ValueError):
        return False


def _mark_done(key, real):
    SESSION_DONE.add(key)
    if real:
        try:
            done = json.loads(DONE_FILE.read_text()) if DONE_FILE.exists() else []
        except ValueError:
            done = []
        DONE_FILE.write_text(json.dumps(sorted(set(done) | {key}), indent=1))


def repo_dir(repo):
    for root in (Path(__file__).resolve().parent / "repos", Path.cwd() / "repos"):
        base = (root / repo).resolve()
        if base.is_dir():
            return base
    return None


def _files(base):
    for p in sorted(base.rglob("*")):
        rel = p.relative_to(base)
        if SKIP_DIRS & set(rel.parts) or p.is_symlink() or not p.is_file() or p.stat().st_size > 200_000:
            continue
        if p.suffix.lower() == ".py" or p.suffix.lower() in JS_EXT:
            yield p, rel.as_posix()


def _static_issues(node, code=""):
    """Cheap, reliable checks that point the reviewer at real security, logic, or reliability bugs."""
    issues = []
    for d in node.args.defaults + [d for d in node.args.kw_defaults if d]:
        if isinstance(d, (ast.List, ast.Dict, ast.Set)):
            issues.append("a mutable default argument")
    for n in ast.walk(node):
        if isinstance(n, ast.ExceptHandler) and n.type is None:
            issues.append("a bare `except:`")
        if isinstance(n, ast.Compare) and any(isinstance(o, (ast.Eq, ast.NotEq)) for o in n.ops) \
                and any(isinstance(c, ast.Constant) and c.value is None for c in n.comparators):
            issues.append("a comparison to None with == or !=")
        if isinstance(n, ast.Call):
            fn = n.func
            name = fn.id if isinstance(fn, ast.Name) else (fn.attr if isinstance(fn, ast.Attribute) else "")
            if name in ("eval", "exec"):
                issues.append(f"unsafe `{name}()` call (code injection risk)")
            elif name == "loads" and isinstance(fn, ast.Attribute) and getattr(fn.value, "id", "") == "pickle":
                issues.append("unsafe `pickle.loads()` deserialization")
            elif name == "load" and isinstance(fn, ast.Attribute) and getattr(fn.value, "id", "") == "yaml":
                if not any(kw.arg == "Loader" for kw in n.keywords):
                    issues.append("unsafe `yaml.load()` without SafeLoader")
            elif name in ("md5", "sha1"):
                issues.append(f"weak `{name}` hash usage")
            for kw in n.keywords:
                if kw.arg == "shell" and isinstance(kw.value, ast.Constant) and kw.value.value is True:
                    issues.append("`shell=True` subprocess call (command injection risk)")
                if kw.arg == "verify" and isinstance(kw.value, ast.Constant) and kw.value.value is False:
                    issues.append("`verify=False` disables TLS certificate verification")
    if code and PY_SQLI_RE.search(code):
        issues.append("possible SQL string interpolation in `.execute()`")
    if code and SECRET_RE.search(code):
        issues.append("possible hardcoded secret or credential")
    return sorted(set(issues))


def _python_candidates(text, rel, kind):
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return
    lines = text.splitlines()
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        size = node.end_lineno - node.lineno
        first = node.body[0]
        if kind == "docs":
            if node.name.startswith("_") or ast.get_docstring(node) is not None:
                continue
            if first.lineno == node.lineno or size < 3:
                continue                                          # one-liners and tiny helpers: not worth it
        elif size < 3:
            continue
        code = "\n".join(lines[node.lineno - 1:node.end_lineno])
        if kind == "fix" and len(code) > MAX_REVIEW_CHARS:
            continue
        yield {"path": rel, "name": node.name, "lang": "python", "insert_at": first.lineno - 1,
               "indent": " " * first.col_offset, "def_indent": " " * node.col_offset,
               "start": node.lineno - 1, "end": node.end_lineno, "size": size,
               "hints": _static_issues(node, code) if kind == "fix" else [],
               "code": code}


def _js_static_issues(code):
    """Cheap static security and reliability hints for JS/TS functions."""
    issues = []
    if JS_EVAL_RE.search(code):
        issues.append("unsafe `eval`/`Function` call (code injection risk)")
    if JS_XSS_RE.search(code):
        issues.append("raw HTML assignment (`innerHTML`/`dangerouslySetInnerHTML`, XSS risk)")
    if JS_SQLI_RE.search(code):
        issues.append("string interpolation in SQL `.query`/`.execute` (SQL injection risk)")
    if JS_CMDI_RE.search(code):
        issues.append("interpolated shell command in `exec`/`execSync` (command injection risk)")
    if SECRET_RE.search(code):
        issues.append("possible hardcoded secret or credential")
    if EMPTY_CATCH_RE.search(code):
        issues.append("an empty catch block")
    if "JSON.parse(" in code and "try" not in code:
        issues.append("JSON.parse without a try/catch")
    return sorted(set(issues))


def _js_candidates(text, rel, kind):
    lines = text.splitlines()
    for i, line in enumerate(lines):
        m = JS_FUNC.match(line)
        if not m:
            continue
        prev = lines[i - 1].strip() if i else ""
        if kind == "docs" and (prev.endswith("*/") or prev.startswith("//")):
            continue
        end = next((j for j in range(i + 1, min(i + 160, len(lines))) if lines[j].startswith(m.group(1) + "}")), None)
        if end is None or end - i < 4:
            continue
        code = "\n".join(lines[i:end + 1])
        if kind == "fix" and len(code) > MAX_REVIEW_CHARS:
            continue
        yield {"path": rel, "name": m.group(2) or m.group(3), "lang": "js", "insert_at": i,
               "indent": m.group(1), "def_indent": m.group(1), "start": i, "end": end + 1, "size": end - i,
               "hints": _js_static_issues(code) if kind == "fix" else [], "code": code}


def find_candidates(repo, kind):
    base = repo_dir(repo)
    if base is None:
        return None, []
    found = []
    for p, rel in _files(base):
        text = p.read_text(encoding="utf-8", errors="replace")
        gen = _python_candidates(text, rel, kind) if p.suffix.lower() == ".py" else _js_candidates(text, rel, kind)
        found.extend(gen)
    found = [c for c in found if not _is_done(_key(repo, c, kind))]       # never offer a finished change again
    found.sort(key=lambda c: (not c["hints"], -min(c["size"], 40), c["path"], c["name"]))   # static hits, then meaty ones
    return base, found


def _clean(text):
    text = re.sub(r"```\w*", "", text).replace('"""', "").replace("'''", "").replace("*/", "").strip()
    text = " ".join(text.split())
    return text.strip("\"'` ")[:400]


def _write_doc(c):
    prompt = (f"Write the documentation comment for this {'Python' if c['lang'] == 'python' else 'JavaScript'} "
              f"function `{c['name']}` from `{c['path']}`.\n"
              "Reply with ONLY one or two plain sentences saying what the function does and what it returns. "
              "Describe only what the code shows. No quotes, no code, no markdown.\n\n" + c["code"][:3000])
    reply = complete([{"role": "system", "content": "You are a careful senior engineer who writes short, accurate docs."},
                      {"role": "user", "content": prompt}])
    return _clean(reply) if reply else ""


def _write_docs_batch(cands):
    """Doc comments for several functions in ONE model call. Returns (docs_by_index, model_answered)."""
    if len(cands) == 1:
        doc = _write_doc(cands[0])
        return ({0: doc} if doc else {}), bool(doc)
    blocks = [f"### [{i}] {c['path']} :: {c['name']}\n{textwrap.dedent(c['code'])[:1800]}" for i, c in enumerate(cands)]
    prompt = ("For each function below write ONE or TWO plain sentences saying what it does and what it returns. "
              "Describe only what the code shows. No quotes, no code, no markdown.\n"
              'Reply with JSON only: {"docs": [{"index": <number>, "doc": "<the sentences>"}]}\n\n' + "\n\n".join(blocks))
    reply = complete([{"role": "system", "content": "You are a careful senior engineer who writes short, accurate docs. Reply with JSON only."},
                      {"role": "user", "content": prompt}])
    m = re.search(r"\{.*\}", reply or "", re.S)
    try:
        items = json.loads(m.group(0)).get("docs", []) if m else []
    except ValueError:
        items = []
    out = {}
    for it in items if isinstance(items, list) else []:
        if isinstance(it, dict) and isinstance(it.get("index"), int) and 0 <= it["index"] < len(cands):
            doc = _clean(str(it.get("doc", "")))
            if doc:
                out[it["index"]] = doc
    return out, reply is not None


def _apply(text, c, doc):
    lines = text.splitlines()
    ind = c["indent"]
    if c["lang"] == "python":
        new = [f'{ind}"""{doc}"""']
    else:
        new = [f"{ind}/** {doc} */"]
    lines[c["insert_at"]:c["insert_at"]] = new
    out = "\n".join(lines) + ("\n" if text.endswith("\n") else "")
    if c["lang"] == "python":
        ast.parse(out)                                            # never propose code that does not parse
    return out


def _normalize_category(raw, issue="", hints=None):
    val = str(raw or "").strip().lower()
    for cat in CATEGORIES:
        if val == cat.lower() or (val and val in cat.lower()):
            return cat
    text = f"{issue} {' '.join(hints or [])}".lower()
    if any(w in text for w in ("injection", "xss", "secret", "token", "password", "auth", "traversal", "tls", "verify=false", "pickle", "yaml", "md5", "sha1", "eval", "shell=true", "security")):
        return "Security"
    if any(w in text for w in ("catch", "except", "exception", "try", "error handling")):
        return "Error Handling"
    if any(w in text for w in ("none", "null", "undefined", "empty")):
        return "Null / Edge Case"
    if any(w in text for w in ("await", "async", "race", "concurrency", "mutable default", "lock")):
        return "Async / Concurrency"
    if any(w in text for w in ("leak", "close", "resource", "memory", "fd")):
        return "Resource / Memory"
    if any(w in text for w in ("type", "validation", "schema", "parse")):
        return "Validation / Type"
    if any(w in text for w in ("performance", "infinite loop", "complexity", "slow")):
        return "Performance"
    return "Logic"


def _normalize_risk(raw_risk, category):
    if category == "Security":
        return "High"
    val = str(raw_risk or "").strip().capitalize()
    if val in RISK_ORDER:
        return val
    return RISK_BY_CATEGORY.get(category, "Medium")


def _is_valid_bug_item(item):
    if not isinstance(item, dict) or not item.get("issue"):
        return False
    has_patch = isinstance(item.get("old_code"), str) and isinstance(item.get("new_code"), str) and item["old_code"].strip()
    has_full = isinstance(item.get("fixed_code"), str) and item["fixed_code"].strip()
    return bool(has_patch or has_full)


def _parse_review_json(reply):
    m = re.search(r"\{.*\}", reply or "", re.S)
    try:
        data = json.loads(m.group(0)) if m else {}
    except ValueError:
        return None
    if isinstance(data.get("bugs"), list):
        return data
    if data.get("bug") is not True or not _is_valid_bug_item(data):
        return None
    return data


def _clean_sentence(val, limit=320):
    return " ".join(str(val or "").split())[:limit]


def _review_payload(data, hints):
    issue = _clean_sentence(data["issue"], 500)
    cat = _normalize_category(data.get("category"), issue, hints)
    risk = _normalize_risk(data.get("risk"), cat)
    cause = _clean_sentence(data.get("cause")) or issue
    impact = _clean_sentence(data.get("impact"))
    fix_summary = _clean_sentence(data.get("fix_summary"))
    return {
        "category": cat,
        "risk": risk,
        "issue": issue,
        "explanation": {
            "cause": cause,
            "impact": impact,
            "fix_summary": fix_summary,
        },
        "old_code": str(data["old_code"]).strip("\n") if isinstance(data.get("old_code"), str) else None,
        "new_code": str(data["new_code"]).strip("\n") if isinstance(data.get("new_code"), str) else None,
        "fixed_code": str(data["fixed_code"]).strip("\n") if isinstance(data.get("fixed_code"), str) else None,
    }


def _review(c):
    """Asks the model for a real bug/security issue in one function. Returns a review dict or None."""
    hint = f"A static check noticed: {', '.join(c['hints'])}.\n" if c["hints"] else ""
    cat_list = ", ".join(CATEGORIES)
    prompt = (f"{REVIEW_CRITERIA}\n"
              "If you are not sure there is a real bug or security flaw, answer {\"bug\": false}.\n" + hint +
              f"If there is a real bug, reply with JSON only: {{\"bug\": true, \"category\": \"one of: {cat_list}\", "
              "\"risk\": \"High, Medium, or Low\", "
              "\"issue\": \"short one-sentence summary of the bug\", "
              "\"cause\": \"1 sentence explaining what is wrong in the code and why it fails\", "
              "\"impact\": \"1 sentence explaining the runtime, data, or security risk if left unfixed\", "
              "\"fix_summary\": \"1 sentence explaining how the replacement code safely fixes it\", "
              "\"old_code\": \"the exact 1 to 5 buggy lines copied verbatim from the function (do NOT include unchanged lines)\", "
              "\"new_code\": \"the exact corrected replacement line(s) only, matching the same indentation\"}}\n\n"
              + textwrap.dedent(c["code"]))
    reply = complete([{"role": "system", "content": "You are a careful senior code & security reviewer. Reply with JSON only."},
                      {"role": "user", "content": prompt}])
    data = _parse_review_json(reply)
    if not data or not _is_valid_bug_item(data):
        return None
    return _review_payload(data, c.get("hints"))


def _make_batches(items, batch_size=BATCH_SIZE, max_chars=BATCH_CHARS):
    """Group (offset, candidate) items into character-bounded batches for LLM review."""
    batches, cur, cur_chars = [], [], 0
    for off, c in items:
        snippet_len = len(c["code"])
        if cur and (len(cur) >= batch_size or cur_chars + snippet_len > max_chars):
            batches.append(cur)
            cur, cur_chars = [], 0
        cur.append((off, c))
        cur_chars += snippet_len
    if cur:
        batches.append(cur)
    return batches


def _review_batch(candidates):
    """Review up to BATCH_SIZE functions in one LLM call. Returns list of (idx, review_dict)."""
    if len(candidates) == 1:
        res = _review(candidates[0])
        return [(0, res)] if res else []
    blocks = []
    for i, c in enumerate(candidates):
        hint = f" (Static check: {', '.join(c['hints'])})" if c["hints"] else ""
        blocks.append(f"### [{i}] {c['path']} :: {c['name']}{hint}\n{textwrap.dedent(c['code'])}")
    cat_list = ", ".join(CATEGORIES)
    prompt = (f"{REVIEW_CRITERIA}\n"
              "If none have a real bug or security flaw, reply with JSON only: {\"bugs\": []}.\n"
              "If one or more functions have real issues (prioritize High-risk Security bugs first, then Medium/Low Logic or Reliability bugs), "
              f"reply with JSON only listing up to {MAX_PROPOSALS} distinct buggy functions:\n"
              f"{{\"bugs\": [{{\"index\": <number>, \"category\": \"one of: {cat_list}\", "
              "\"risk\": \"High, Medium, or Low\", "
              "\"issue\": \"short one-sentence summary of the bug\", "
              "\"cause\": \"1 sentence explaining what is wrong in the code and why it fails\", "
              "\"impact\": \"1 sentence explaining the runtime, data, or security risk if left unfixed\", "
              "\"fix_summary\": \"1 sentence explaining how the replacement code safely fixes it\", "
              "\"old_code\": \"the exact 1 to 5 buggy lines copied verbatim from that function (do NOT include unchanged lines)\", "
              "\"new_code\": \"the exact corrected replacement line(s) only, matching the same indentation\"}}]}\n\n"
              + "\n\n".join(blocks))
    reply = complete([{"role": "system", "content": "You are a careful senior code & security reviewer. Reply with JSON only."},
                      {"role": "user", "content": prompt}])
    data = _parse_review_json(reply)
    if not data:
        return []
    raw_items = data["bugs"] if isinstance(data.get("bugs"), list) else [data]
    results = []
    seen = set()
    for item in raw_items:
        if not _is_valid_bug_item(item):
            continue
        idx = item.get("index")
        if not isinstance(idx, int) or not (0 <= idx < len(candidates)) or idx in seen:
            continue
        seen.add(idx)
        results.append((idx, _review_payload(item, candidates[idx].get("hints"))))
    return results


def _strip_fence(s):
    return re.sub(r"^```\w*\n|\n```$", "", (s or "").strip())


def _is_small_diff(old, new):
    changed = sum(
        1 for l in difflib.unified_diff(old.splitlines(), new.splitlines(), n=0)
        if l.startswith(("+", "-")) and not l.startswith(("+++", "---"))
    )
    return 0 < changed <= MAX_DIFF_CHANGED_LINES


def _validate_out(text, out, c):
    if c["lang"] == "python":
        try:
            ast.parse(out)
        except SyntaxError:
            return False
    else:
        if out.count("{") != out.count("}") or text.count("{") != text.count("}"):
            if abs((out.count("{") - out.count("}")) - (text.count("{") - text.count("}"))) > 0:
                return False
    return _is_small_diff(text, out)


def _apply_targeted_fix(text, c, old_code, new_code):
    """Replace only the exact buggy line(s) inside c['start']:c['end'], preserving all surrounding code."""
    old_clean = _strip_fence(old_code).strip("\n")
    new_clean = _strip_fence(new_code).strip("\n")
    if not old_clean.strip() or old_clean.strip() == new_clean.strip():
        return None
    lines = text.splitlines()
    fn_lines = lines[c["start"]:c["end"]]
    old_lines = textwrap.dedent(old_clean).splitlines()
    new_lines = textwrap.dedent(new_clean).splitlines()
    if not old_lines or not new_lines or len(old_lines) > 8:
        return None

    matches = [
        k for k in range(len(fn_lines) - len(old_lines) + 1)
        if [l.strip() for l in fn_lines[k:k + len(old_lines)]] == [l.strip() for l in old_lines]
    ]
    if len(matches) != 1:
        return None
    idx = matches[0]
    base_indent = fn_lines[idx][:len(fn_lines[idx]) - len(fn_lines[idx].lstrip())]
    indented_new = [base_indent + nl if nl.strip() else "" for nl in new_lines]
    fn_lines[idx:idx + len(old_lines)] = indented_new
    lines[c["start"]:c["end"]] = fn_lines
    out = "\n".join(lines) + ("\n" if text.endswith("\n") else "")
    return out if _validate_out(text, out, c) else None


def _apply_fix(text, c, fixed):
    """Replaces the function with the model's version, after checking it is a small, valid edit. None if not."""
    fixed = _strip_fence(fixed)
    original = textwrap.dedent(c["code"]).strip("\n")
    orig_lines, fixed_lines = original.splitlines(), fixed.splitlines()
    if fixed.strip() == original.strip() or difflib.SequenceMatcher(None, original, fixed).ratio() < 0.7:
        return None                                               # unchanged, or a rewrite/truncation rather than a fix
    if len(fixed_lines) < len(orig_lines) - 6:
        return None
    if c["lang"] == "python":
        try:
            new_fn, old_fn = ast.parse(fixed).body, ast.parse(original).body
            if len(new_fn) != 1 or not isinstance(new_fn[0], type(old_fn[0])) or new_fn[0].name != old_fn[0].name:
                return None
            if [a.arg for a in new_fn[0].args.args] != [a.arg for a in old_fn[0].args.args]:
                return None                                       # the signature must not change
        except SyntaxError:
            return None
    else:
        if fixed_lines[0].strip() != orig_lines[0].strip() or fixed.count("{") != fixed.count("}"):
            return None
    lines = text.splitlines()
    lines[c["start"]:c["end"]] = textwrap.indent(fixed, c["def_indent"]).splitlines()
    out = "\n".join(lines) + ("\n" if text.endswith("\n") else "")
    return out if _validate_out(text, out, c) else None


def _proposal(repo, c, kind, old, new, why, doc, title, next_skip=0, total=0, category=None, risk=None, explanation=None):
    diff = "".join(difflib.unified_diff(old.splitlines(True), new.splitlines(True),
                                        f"a/{c['path']}", f"b/{c['path']}", n=3))
    pid = uuid.uuid4().hex[:12]
    PROPOSALS[pid] = {"id": pid, "repo": repo, "path": c["path"], "old": old, "new": new, "doc": doc,
                      "kind": kind, "category": category, "risk": risk, "explanation": explanation,
                      "key": _key(repo, c, kind), "title": title,
                      "branch": f"codecompass/{'fix' if kind == 'fix' else 'doc'}-{c['name'].lower()}-{pid[:6]}"}
    out = {"id": pid, "kind": kind, "path": c["path"], "function": c["name"], "title": title,
           "branch": PROPOSALS[pid]["branch"], "doc": doc, "diff": diff, "why": why, "dry_run": dry_run(),
           "next_skip": next_skip, "total": total}
    if category:
        out["category"] = category
    if risk:
        out["risk"] = risk
    if explanation:
        out["explanation"] = explanation
    return out


def _try_apply_candidate(repo, base, c, review, nxt, total):
    old = (base / c["path"]).read_text(encoding="utf-8", errors="replace")
    new = None
    if review.get("old_code") and review.get("new_code"):
        new = _apply_targeted_fix(old, c, review["old_code"], review["new_code"])
    if not new and review.get("fixed_code"):
        try:
            new = _apply_fix(old, c, review["fixed_code"])
        except SyntaxError:
            new = None
    if new and new != old:
        category = review["category"]
        risk = review.get("risk") or _normalize_risk(None, category)
        issue = review["issue"]
        why = f"[{category}] Possible issue in `{c['name']}` in `{c['path']}`: {issue}"
        return _proposal(repo, c, "fix", old, new, why, issue,
                         f"fix({category.lower()}): resolve issue in {c['name']}", nxt, total,
                         category=category, risk=risk, explanation=review.get("explanation"))
    return None


def suggest(repo, skip=0, kind="docs"):
    """Returns a proposals dict, or {'error': ...}. kind is 'docs' or 'fix'."""
    kind = "fix" if kind == "fix" else "docs"
    base, found = find_candidates(repo, kind)
    if base is None:
        return {"error": "The cloned files were not found on disk. Index the repository again."}
    if not found:
        msg = ("Every function is already documented, or already has a change you approved. Nothing left to propose."
               if kind == "docs" else "No functions left to review: every one has already been fixed or approved.")
        return {"none": True, "message": msg, "more": False, "next_skip": 0}
    start = skip % len(found)
    window = found[start:][:DOC_WINDOW if kind == "docs" else FIX_WINDOW]
    total = len(found)
    if kind == "docs":
        for n, c in enumerate(window, 1):
            nxt = start + n
            old = (base / c["path"]).read_text(encoding="utf-8", errors="replace")
            doc = _write_doc(c)
            if not doc:
                continue
            try:
                new = _apply(old, c, doc)
            except SyntaxError:
                continue
            label = "docstring" if c["lang"] == "python" else "JSDoc comment"
            p = _proposal(repo, c, kind, old, new,
                          f"`{c['name']}` in `{c['path']}` is {c['size']} lines long and has no {label}. "
                          "A short description helps new contributors. The change adds comment lines only.",
                          doc, f"docs: add {label} to {c['name']}", nxt, total)
            return {"proposals": [p], "next_skip": nxt if nxt < total else 0,
                    "more": nxt < total, "checked": min(nxt, total), "total": total}
    else:
        proposals = []
        last_off = len(window) - 1
        for batch in _make_batches(list(enumerate(window))):
            for idx, review in _review_batch([c for _, c in batch]):
                off, c = batch[idx]
                nxt = start + off + 1
                proposal = _try_apply_candidate(repo, base, c, review, nxt, total)
                if not proposal and len(batch) > 1:
                    single = _review(c)
                    if single:
                        proposal = _try_apply_candidate(repo, base, c, single, nxt, total)
                if proposal:
                    proposals.append(proposal)
                    last_off = off
                    if len(proposals) >= MAX_PROPOSALS:
                        break
            if len(proposals) >= MAX_PROPOSALS:
                break
        if proposals:
            proposals.sort(key=lambda p: RISK_ORDER.get(p.get("risk"), 1))
            nxt = start + last_off + 1
            more = nxt < total
            return {
                "proposals": proposals,
                "next_skip": nxt if more else 0,
                "more": more,
                "checked": min(nxt, total),
                "total": total,
            }
    nxt, more = start + len(window), start + len(window) < total
    if kind == "fix":
        if start == 0 and not more:
            msg = f"No bugs found. I reviewed all {total} functions in this project and none has a bug I am confident about."
        elif not more:
            msg = f"Finished reviewing all {total} functions in this project — no clear bugs found in the remaining {len(window)} functions."
        else:
            msg = f"No clear bug in the {len(window)} functions I just reviewed ({min(nxt, total)} of {total} checked so far)."
    else:
        msg = f"I could not write documentation for the {len(window)} functions I tried ({min(nxt, total)} of {total} checked)."
    return {"none": True, "message": msg, "more": more, "next_skip": nxt if more else 0,
            "checked": min(nxt, total), "total": total}


def dry_run():
    return os.environ.get("PR_DRY_RUN") == "1" or not github_auth.token()


def _gh(method, path, token, body=None):
    req = Request("https://api.github.com" + path, method=method,
                  data=json.dumps(body).encode() if body is not None else None,
                  headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
                           "Content-Type": "application/json", "User-Agent": "codecompass"})
    with urlopen(req, timeout=30) as res:
        return json.load(res)


def approve(pid, url):
    """Called only when a person clicked Approve. Dry run returns what would happen and touches nothing."""
    p = PROPOSALS.get(pid)
    if not p:
        return {"error": "That proposal has expired. Suggest a new one."}
    cat_note = f" ({p['category']})" if p.get("category") else ""
    what = (f"corrects a possible bug{cat_note} (please review carefully before merging)" if p["kind"] == "fix"
            else "adds one documentation comment (comments only, no behaviour change)")
    exp = p.get("explanation") or {}
    details = []
    if exp.get("cause"):
        details.append(f"- Cause: {exp['cause']}")
    if exp.get("impact"):
        details.append(f"- Impact: {exp['impact']}")
    if exp.get("fix_summary"):
        details.append(f"- Fix: {exp['fix_summary']}")
    extra = ("\n" + "\n".join(details)) if details else f"\n\n> {p['doc']}"
    body = ("This pull request was drafted by CodeCompass and approved by a person before it was opened.\n\n"
            f"- File: `{p['path']}`\n- Change: {what}{extra}")
    if dry_run():
        _mark_done(p["key"], real=False)
        return {"dry_run": True, "title": p["title"], "branch": p["branch"], "body": body,
                "message": "Dry run: no branch or pull request was created. Set PR_DRY_RUN=0 and GITHUB_TOKEN to open a real one."}
    m = re.fullmatch(r"https://github\.com/([\w-]+)/([\w.-]+?)(?:\.git)?/?", (url or "").strip())
    if not m:
        return {"error": "I need the repository's GitHub URL to open the pull request."}
    owner, name, token = m.group(1), m.group(2), github_auth.token()
    try:
        info = _gh("GET", f"/repos/{owner}/{name}", token)
        base_branch = info["default_branch"]
        sha = _gh("GET", f"/repos/{owner}/{name}/git/ref/heads/{base_branch}", token)["object"]["sha"]
        cur = _gh("GET", f"/repos/{owner}/{name}/contents/{p['path']}?ref={base_branch}", token)
        if base64.b64decode(cur["content"]).decode("utf-8", "replace").replace("\r\n", "\n") != p["old"].replace("\r\n", "\n"):
            return {"error": "The file changed on GitHub since it was indexed. Re-index, then suggest again."}
        _gh("POST", f"/repos/{owner}/{name}/git/refs", token, {"ref": f"refs/heads/{p['branch']}", "sha": sha})
        _gh("PUT", f"/repos/{owner}/{name}/contents/{p['path']}", token,
            {"message": p["title"], "content": base64.b64encode(p["new"].encode()).decode(),
             "sha": cur["sha"], "branch": p["branch"]})
        pr = _gh("POST", f"/repos/{owner}/{name}/pulls", token,
                 {"title": p["title"], "head": p["branch"], "base": base_branch, "body": body})
    except HTTPError as e:
        hint = " (the token needs write access to this repository)" if e.code in (403, 404) else ""
        return {"error": f"GitHub refused the request: HTTP {e.code}{hint}."}
    except Exception as e:
        return {"error": f"Could not reach GitHub: {e}"}
    _mark_done(p["key"], real=True)
    PROPOSALS.pop(pid, None)
    return {"dry_run": False, "pr_url": pr["html_url"], "title": p["title"], "branch": p["branch"]}

# ---- scan the whole project in the background, with progress -----------------------------------------------

SCAN_WORKERS = 3          # reviews in flight at once: fast, but gentle on the free API limits
JOBS = {}


def _scan_worker(job, base, batch):
    if job["cancel"]:
        return
    _scan_job.set(job)
    cands = [c for _, c in batch]
    try:
        for idx, review in _review_batch(cands):
            c = cands[idx]
            prop = _try_apply_candidate(job["repo"], base, c, review, 0, job["total"])
            if not prop and len(cands) > 1 and not job["cancel"]:
                single = _review(c)
                if single:
                    prop = _try_apply_candidate(job["repo"], base, c, single, 0, job["total"])
            if prop:
                with job["lock"]:
                    job["proposals"].append(prop)
    except Exception:
        with job["lock"]:
            job["errors"] += 1
    finally:
        with job["lock"]:
            job["checked"] += len(cands)


def _scan_worker_docs(job, base, batch):
    if job["cancel"]:
        return
    _scan_job.set(job)
    cands = [c for _, c in batch]
    try:
        docs, answered = _write_docs_batch(cands)
        for i, c in enumerate(cands):
            if job["cancel"]:
                break
            doc = docs.get(i) or (_write_doc(c) if answered and len(cands) > 1 else "")   # one retry for a missed one
            if not doc:
                continue
            old = (base / c["path"]).read_text(encoding="utf-8", errors="replace")
            try:
                new = _apply(old, c, doc)
            except SyntaxError:
                continue
            label = "docstring" if c["lang"] == "python" else "JSDoc comment"
            prop = _proposal(job["repo"], c, "docs", old, new,
                             f"`{c['name']}` in `{c['path']}` is {c['size']} lines long and has no {label}. "
                             "A short description helps new contributors. The change adds comment lines only.",
                             doc, f"docs: add {label} to {c['name']}", 0, job["total"])
            with job["lock"]:
                job["proposals"].append(prop)
    except Exception:
        with job["lock"]:
            job["errors"] += 1
    finally:
        with job["lock"]:
            job["checked"] += len(cands)


def start_scan(repo, owner=None, kind="fix"):
    """Starts (or returns the running) background review of every function. Returns {'job_id', 'total', 'status'}."""
    for j in list(JOBS.values()):                                  # forget old jobs
        if j["ended"] and time.time() - j["ended"] > 3600:
            JOBS.pop(j["id"], None)
    for j in JOBS.values():
        if j["repo"] == repo and j["owner"] == owner and j["kind"] == kind and j["status"] == "running":
            return {"job_id": j["id"], "total": j["total"], "status": "running", "resumed": True}
    kind = "docs" if kind == "docs" else "fix"
    base, found = find_candidates(repo, kind)
    if base is None:
        return {"error": "The cloned files were not found on disk. Index the repository again."}
    job = {"id": uuid.uuid4().hex[:16], "repo": repo, "owner": owner, "kind": kind, "status": "running" if found else "done",
           "total": len(found), "checked": 0, "proposals": [], "failed": 0, "errors": 0, "cancel": False,
           "started": time.time(), "ended": None if found else time.time(), "lock": threading.Lock()}
    JOBS[job["id"]] = job
    if found:
        batches = _make_batches(list(enumerate(found)))            # hint-bearing functions come first
        ctx = copy_context()                                       # keeps the signed-in user's GitHub session

        def run():
            with ThreadPoolExecutor(SCAN_WORKERS) as pool:
                for f in [pool.submit(ctx.copy().run, _scan_worker_docs if kind == "docs" else _scan_worker, job, base, b) for b in batches]:
                    f.result()
            job["status"] = "cancelled" if job["cancel"] else "done"
            job["ended"] = time.time()

        threading.Thread(target=run, daemon=True).start()
    return {"job_id": job["id"], "total": job["total"], "status": job["status"]}


def scan_view(job_id, since=0, owner=None):
    """Progress for the page. Only proposals after `since` are sent, so each poll stays small."""
    job = JOBS.get(job_id)
    if not job or job["owner"] != owner:
        return None
    with job["lock"]:
        checked, total, failed = min(job["checked"], job["total"]), job["total"], job["failed"]
        new = job["proposals"][since:]
        count = len(job["proposals"])
    status = job["status"]
    eta = None
    if status == "running" and checked > 0:
        eta = int((time.time() - job["started"]) / checked * (total - checked))
    msg = ""
    docs = job["kind"] == "docs"
    if status != "running":
        warn = (f" {failed} model call(s) got no answer (rate limit or no connection), so some functions may "
                "not have been properly handled. Try again in a minute.") if failed else ""
        if status == "cancelled":
            msg = f"Scan stopped. Handled {checked} of {total} functions."
        elif total == 0:
            msg = ("Every function already has a doc comment, or you already approved one for it. Nothing left to document."
                   if docs else "No Python or JavaScript functions were found to review.")
        elif count == 0 and not failed and not docs:
            msg = f"No bugs found. I reviewed all {total} functions in this project and none has a bug I am confident about."
        elif count == 0:
            msg = "The scan finished without a result." + warn
        elif docs:
            msg = f"Finished: wrote documentation for {count} of {total} undocumented functions." + warn
        else:
            msg = f"Finished: reviewed all {total} functions and found {count} possible issue(s)." + warn
    return {"status": status, "kind": job["kind"], "total": total, "checked": checked, "found": count, "failed": failed,
            "eta_seconds": eta, "proposals": new, "next": since + len(new), "message": msg}


def cancel_scan(job_id, owner=None):
    job = JOBS.get(job_id)
    if not job or job["owner"] != owner:
        return False
    job["cancel"] = True
    return True