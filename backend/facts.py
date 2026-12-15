"""Facts that are read straight from files, with no LLM involved."""
import ast
import json
import re
import sys

try:
    import tomllib
except ImportError:  # Python < 3.11
    tomllib = None

DEP_FILES = ("requirements.txt", "requirements-dev.txt", "pyproject.toml", "package.json")
SPLIT = r"[<>=!~;\[ ]"


def dep_names(path: str, text: str):
    name = path.rsplit("/", 1)[-1]
    if name.endswith(".txt"):
        out = []
        for line in text.splitlines():
            line = line.split("#")[0].strip()
            if line and not line.startswith("-"):
                out.append(re.split(SPLIT, line, maxsplit=1)[0])
        return [o for o in out if o]
    if name == "package.json":
        try:
            d = json.loads(text)
        except ValueError:
            return []
        return list(d.get("dependencies", {})) + list(d.get("devDependencies", {}))
    if name == "pyproject.toml" and tomllib:
        try:
            d = tomllib.loads(text)
        except ValueError:
            return []
        deps = list(d.get("project", {}).get("dependencies", []))
        deps += list(d.get("tool", {}).get("poetry", {}).get("dependencies", {}))
        return [re.split(SPLIT, x, maxsplit=1)[0] for x in deps if x != "python"]
    return []


def third_party_imports(files, repo):
    """Top-level modules imported by the repo that are neither stdlib nor the repo's own."""
    local = {f.stem for f in files} | {f.parent.name for f in files}
    stdlib = getattr(sys, "stdlib_module_names", set())
    found = set()
    for f in files:
        try:
            tree = ast.parse(f.read_text(encoding="utf-8", errors="replace"))
        except SyntaxError:
            continue
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                found |= {a.name.split(".")[0] for a in node.names}
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                found.add(node.module.split(".")[0])
    return sorted(found - stdlib - local)