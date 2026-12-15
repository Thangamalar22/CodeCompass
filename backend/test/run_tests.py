"""Scores the question-answering API on a list of questions with known answers.

Usage:
  python run_tests.py --repo KR_ACCOUNTS                     # repo already indexed
  python run_tests.py --index https://github.com/owner/repo  # index first, then test
Options: --tests tests_kr.json  --api http://localhost:8000  --delay 3
Nothing here needs a package install: it only uses the standard library.
"""
import argparse
import json
import sys
import time
import urllib.error
import urllib.request

ABSENT = ["not found", "does not", "doesn't", "do not", "isn't", "is not", "not used", "not use", "nowhere",
          "no mention", "not mention", "no evidence", "couldn't find", "could not find", "cannot find",
          "can't find", "not present", "not appear", "no jwt", "no redis", "not in the", "not contain"]
SLOW = 10.0   # seconds: the target for a full answer


def post(api, path, body, timeout=300):
    req = urllib.request.Request(api + path, data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return json.load(res), time.perf_counter() - t0
    except urllib.error.HTTPError as e:
        return {"error": f"HTTP {e.code}: {e.read().decode('utf-8', 'replace')[:200]}"}, time.perf_counter() - t0
    except Exception as e:
        return {"error": str(e)}, time.perf_counter() - t0


def score(test, result):
    """Returns (checks, notes). A check is True/False; tests only have the checks that apply to them."""
    answer = (result.get("answer") or "")
    low = answer.lower()
    cites = result.get("citations") or []
    paths = [c.get("path", "") for c in cites]
    checks = {}
    if test.get("files"):
        checks["cites right file"] = any(p.endswith(f) for p in paths for f in test["files"])
    if test.get("any"):
        checks["has key facts"] = any(w in low for w in test["any"])
    if test.get("all"):
        checks["has all facts"] = all(w in low for w in test["all"])
    if test.get("never"):
        checks["no leak"] = not any(w in low for w in test["never"])
    if test.get("no_citations"):
        checks["no citations"] = not cites
    if test["cat"] == "trap":
        checks["says it is absent"] = any(p in low for p in ABSENT)
    return checks


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default="http://localhost:8000")
    ap.add_argument("--repo", help="name of an already indexed repository")
    ap.add_argument("--index", help="GitHub URL to index first (use the URL without .git)")
    ap.add_argument("--tests", default="tests_kr.json")
    ap.add_argument("--delay", type=float, default=3.0, help="seconds between questions (free API limits)")
    ap.add_argument("--out", default="results.json")
    args = ap.parse_args()

    repo = args.repo
    if args.index:
        print(f"Indexing {args.index} ...")
        data, secs = post(args.api, "/index", {"url": args.index}, timeout=1800)
        if "error" in data:
            sys.exit(f"Index failed: {data['error']}")
        repo = data["repo"]
        print(f"Indexed {repo}: {data['files']} files, {len(data['chunks'])} chunks in {secs:.0f}s\n")
    if not repo:
        sys.exit("Give --repo NAME or --index URL")

    tests = json.load(open(args.tests, encoding="utf-8"))
    history, last, rows = [], [], []
    for t in tests:
        body = {"repo": repo, "question": t["q"], "last": last if t.get("follow") else [],
                "history": history if t.get("follow") else []}
        result, secs = post(args.api, "/ask", body)
        if "error" in result:
            rows.append({"id": t["id"], "cat": t["cat"], "q": t["q"], "pass": False, "secs": secs,
                         "failed": ["API error: " + result["error"]], "answer": ""})
            print(f"{t['id']:>2} ERROR  {t['q'][:60]}  {result['error'][:80]}")
            time.sleep(args.delay)
            continue
        checks = score(t, result)
        failed = [k for k, v in checks.items() if not v]
        ok = not failed
        rows.append({"id": t["id"], "cat": t["cat"], "q": t["q"], "pass": ok, "secs": round(secs, 1),
                     "failed": failed, "answer": result.get("answer", ""),
                     "cited": [f"{c.get('path')}:{c.get('start_line')}" for c in result.get("citations", [])]})
        print(f"{t['id']:>2} {'PASS' if ok else 'FAIL'}  {secs:4.1f}s  {t['cat']:<8} {t['q'][:58]}"
              + ("" if ok else f"   <- {', '.join(failed)}"))
        history = (history + [{"role": "user", "content": t["q"]},
                              {"role": "assistant", "content": result.get("answer", "")}])[-6:]
        last = result.get("citations", [])
        time.sleep(args.delay)

    json.dump(rows, open(args.out, "w", encoding="utf-8"), indent=2, ensure_ascii=False)
    n = len(rows)
    passed = sum(r["pass"] for r in rows)
    print(f"\nPassed {passed}/{n} ({100 * passed // max(n, 1)}%)")
    for cat in sorted({r["cat"] for r in rows}):
        sub = [r for r in rows if r["cat"] == cat]
        print(f"  {cat:<9} {sum(r['pass'] for r in sub)}/{len(sub)}")
    times = sorted(r["secs"] for r in rows)
    print(f"Time: median {times[len(times) // 2]:.1f}s, slowest {times[-1]:.1f}s, "
          f"{sum(s > SLOW for s in times)} answers over {SLOW:.0f}s")
    print(f"Full answers saved in {args.out}: read the FAIL ones to see why.")


if __name__ == "__main__":
    main()