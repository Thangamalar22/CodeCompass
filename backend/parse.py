import json
import os
import sys
from pathlib import Path

from tree_sitter_language_pack import get_parser

from clone import SKIP, clone

SKIP_FILES = {
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "poetry.lock",
    "Pipfile.lock",
    "composer.lock",
    "Cargo.lock",
    "go.sum",
}
SKIP_SUFFIXES = (".min.js", ".min.css", ".map", ".bundle.js", ".snap")
KEEP_ROOT_FILES = {"package.json", "requirements.txt", "pyproject.toml"}
MAX_JSON_BYTES = 100 * 1024
MAX_TEXT_BYTES = 300 * 1024
GENERATED_SCAN_BYTES = 2048
GENERATED_MARKERS = ("@generated", "do not edit")
MAX_SKIPPED_EXAMPLES = 5

EXT_TO_LANG = {
    ".py": "python",
    ".ts": "typescript",
    ".tsx": "tsx",
    ".js": "javascript",
    ".jsx": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".go": "go",
    ".java": "java",
    ".rs": "rust",
    ".rb": "ruby",
    ".php": "php",
    ".c": "c",
    ".h": "c",
    ".cpp": "cpp",
    ".hpp": "cpp",
    ".cs": "csharp",
    ".md": "markdown",
    ".json": "json",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".toml": "toml",
}

DOC_EXTS = {".md"}
CONFIG_EXTS = {".json", ".yaml", ".yml", ".toml"}

EXACT_KINDS = {
    "function_definition": "function",
    "function_declaration": "function",
    "function_item": "function",
    "method_definition": "function",
    "method_declaration": "function",
    "constructor_declaration": "function",
    "class_definition": "class",
    "class_declaration": "class",
    "class_specifier": "class",
    "interface_declaration": "class",
    "type_alias_declaration": "class",
    "type_spec": "class",
    "type_item": "class",
    "struct_item": "class",
    "enum_declaration": "class",
    "enum_item": "class",
}

# --- Chunking Settings ---
MAX_LINES = 80        # If a function is longer than this, we split it
CHUNK_LINES = 40      # Size of each split piece
OVERLAP_LINES = 10    # How many lines to repeat between chunks so context isn't lost


def classify_node(node_type: str) -> str | None:
    """Map language-specific or generic AST node types to 'function' or 'class'."""
    if node_type in EXACT_KINDS:
        return EXACT_KINDS[node_type]
    if (
        any(tok in node_type for tok in ("function", "method"))
        and not any(bad in node_type for bad in ("type", "call", "expression", "arrow"))
    ):
        return "function"
    if (
        any(tok in node_type for tok in ("class", "interface", "type_alias"))
        and any(suffix in node_type for suffix in ("definition", "declaration", "spec", "item"))
    ):
        return "class"
    return None


def _node_name(node) -> str | None:
    name_node = node.child_by_field_name("name")
    if name_node:
        return name_node.text.decode("utf-8", "replace")
    if node.type == "arrow_function" and node.parent and node.parent.type == "variable_declarator":
        parent_name = node.parent.child_by_field_name("name")
        if parent_name:
            return parent_name.text.decode("utf-8", "replace")
    return None


def _outer_node(node):
    outer = node
    if node.type == "arrow_function" and node.parent and node.parent.type == "variable_declarator":
        outer = node.parent
        if outer.parent and outer.parent.type in ("lexical_declaration", "variable_declaration"):
            outer = outer.parent
    if outer.parent and outer.parent.type in ("decorated_definition", "export_statement"):
        outer = outer.parent
    return outer


def walk(node, source, path, parents, chunks):
    kind = classify_node(node.type)
    if not kind and node.type == "arrow_function":
        kind = "function"

    if kind:
        name = _node_name(node)
        if not name:
            return
        outer = _outer_node(node)
        parents = parents + [name]

        start_line = outer.start_point[0] + 1
        end_line = outer.end_point[0] + 1
        total_lines = end_line - start_line + 1

        full_code = source[outer.start_byte:outer.end_byte].decode("utf-8", "replace")
        code_lines = full_code.splitlines(keepends=True)

        # Split large functions/classes into overlapping slices
        if total_lines > MAX_LINES:
            step = CHUNK_LINES - OVERLAP_LINES
            for i in range(0, total_lines, step):
                chunk_lines = code_lines[i : i + CHUNK_LINES]
                chunk_code = "".join(chunk_lines)

                chunk_start = start_line + i
                chunk_end = chunk_start + len(chunk_lines) - 1

                chunks.append({
                    "path": path,
                    "symbol": ".".join(parents) + f"_part{i // step + 1}",
                    "kind": kind,
                    "start_line": chunk_start,
                    "end_line": chunk_end,
                    "code": chunk_code,
                })
        else:
            chunks.append({
                "path": path,
                "symbol": ".".join(parents),
                "kind": kind,
                "start_line": start_line,
                "end_line": end_line,
                "code": full_code,
            })

    for child in node.children:
        walk(child, source, path, parents, chunks)


def _whole_file_chunk(source: bytes, path: str, kind: str) -> list[dict]:
    text = source.decode("utf-8", "replace")
    if not text.strip():
        return []
    lines = text.splitlines()
    return [{
        "path": path,
        "symbol": path.rsplit("/", 1)[-1],
        "kind": kind,
        "start_line": 1,
        "end_line": max(len(lines), 1),
        "code": text,
    }]


def parse_file(file: Path, repo: Path):
    ext = file.suffix.lower()
    lang_name = EXT_TO_LANG.get(ext)
    if not lang_name:
        return []

    source = file.read_bytes()
    rel = file.relative_to(repo).as_posix()
    if not source.strip():
        return []

    parser = get_parser(lang_name)

    if ext in DOC_EXTS:
        return _whole_file_chunk(source, rel, "doc")
    if ext in CONFIG_EXTS:
        return _whole_file_chunk(source, rel, "config")

    chunks = []
    walk(parser.parse(source).root_node, source, rel, [], chunks)
    if not chunks:
        return _whole_file_chunk(source, rel, "config")
    return chunks


def _is_kept_root_file(rel: str) -> bool:
    return rel in KEEP_ROOT_FILES or rel.lower().startswith("readme")


def _has_generated_marker(path: Path) -> bool:
    try:
        with path.open("rb") as fh:
            head = fh.read(GENERATED_SCAN_BYTES).decode("utf-8", "replace").lower()
    except OSError:
        return False
    return any(marker in head for marker in GENERATED_MARKERS)


def scan_files(repo: Path):
    """Return (indexed_files, skipped_count, skipped_examples) after filtering junk folders and files."""
    files = []
    skipped = 0
    examples = []

    def record_skip(rel: str):
        nonlocal skipped
        skipped += 1
        if len(examples) < MAX_SKIPPED_EXAMPLES:
            examples.append(rel)

    for root, dirs, filenames in os.walk(repo):
        # Never walk into .git internals; skip other junk folders while counting their files.
        dirs[:] = sorted(d for d in dirs if d != ".git")
        root_path = Path(root)
        rel_dir = root_path.relative_to(repo)
        in_skipped_dir = bool(SKIP.intersection(rel_dir.parts))

        for fname in sorted(filenames):
            path = root_path / fname
            if path.is_symlink() or not path.is_file():
                continue
            rel = path.relative_to(repo).as_posix()

            if in_skipped_dir:
                record_skip(rel)
                continue

            if _is_kept_root_file(rel):
                if path.suffix.lower() in EXT_TO_LANG:
                    files.append(path)
                continue

            lower_name = fname.lower()
            if fname in SKIP_FILES or lower_name in SKIP_FILES or lower_name.endswith(SKIP_SUFFIXES):
                record_skip(rel)
                continue

            ext = path.suffix.lower()
            if ext not in EXT_TO_LANG:
                continue

            try:
                size = path.stat().st_size
            except OSError:
                continue

            if (ext == ".json" and size > MAX_JSON_BYTES) or size > MAX_TEXT_BYTES:
                record_skip(rel)
                continue

            if _has_generated_marker(path):
                record_skip(rel)
                continue

            files.append(path)

    return files, skipped, examples


def supported_files(repo: Path):
    files, _, _ = scan_files(repo)
    return iter(files)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: python parse.py <repo-url>")
    repo = clone(sys.argv[1])
    chunks = [c for f in supported_files(repo) for c in parse_file(f, repo)]
    out = Path("output") / f"{repo.name}.json"
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps(chunks, indent=2), encoding="utf-8")
    print(f"{len(chunks)} chunks written to {out}")