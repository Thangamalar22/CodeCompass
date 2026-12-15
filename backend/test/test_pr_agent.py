import sys
import types

# pr_agent imports the model client from ask.py; the tests never call a model, so use a stand-in.
sys.modules["ask"] = types.SimpleNamespace(complete=lambda messages: "")
import pr_agent  # noqa: E402

PY = {"lang": "python"}
OLD = "def f(a, b):\n    return a / b\n"


def test_valid_small_python_fix_passes():
    new = "def f(a, b):\n    if b == 0:\n        return 0\n    return a / b\n"
    assert pr_agent._validate_out(OLD, new, PY)


def test_python_syntax_error_is_rejected():
    assert not pr_agent._validate_out(OLD, "def f(a, b:\n    return a / b\n", PY)


def test_unchanged_code_is_not_a_fix():
    assert not pr_agent._validate_out(OLD, OLD, PY)


def test_huge_rewrite_is_rejected():
    big = "def f(a, b):\n" + "".join(f"    x{i} = {i}\n" for i in range(200)) + "    return a / b\n"
    assert not pr_agent._validate_out(OLD, big, PY)


def test_unbalanced_js_braces_are_rejected():
    js = {"lang": "javascript"}
    assert not pr_agent._validate_out("function f(){ return 1; }", "function f(){ return 1; ", js)


def test_js_static_hints_find_eval_and_innerhtml():
    hints = pr_agent._js_static_issues("el.innerHTML = x; eval(y);")
    assert any("eval" in h for h in hints) and any("innerHTML" in h for h in hints)


def test_batches_respect_size():
    items = [(i, {"code": "x" * 100}) for i in range(20)]
    batches = pr_agent._make_batches(items, batch_size=8, max_chars=100000)
    assert all(len(b) <= 8 for b in batches)
    assert sum(len(b) for b in batches) == 20


def test_dry_run_when_not_signed_in(monkeypatch):
    monkeypatch.delenv("PR_DRY_RUN", raising=False)
    monkeypatch.setattr(pr_agent.github_auth, "token", lambda: None)
    assert pr_agent.dry_run()
