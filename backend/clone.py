import base64
import os
import shutil
import stat
import subprocess
import sys
import time
from pathlib import Path

SKIP = {
    ".git", ".venv", "venv", "node_modules", "__pycache__",
    "dist", "build", ".next", ".nuxt", "out", "target", "coverage",
    "vendor", ".idea", ".vscode", ".gradle", "bin", "obj",
    ".cache", ".pytest_cache", "site-packages",
}
REPOS_DIR = Path(__file__).resolve().parent / "repos"
POLL_INTERVAL = 0.2
CHECK_TIMEOUT = 20
CLONE_TIMEOUT = 300


class IndexingCancelled(Exception):
    """Raised when the user cancels an indexing operation."""


def _git_env(token):
    """Never ask for a password in the terminal. A token is passed as a one-off header, so it is not
    written into .git/config, the URL or the command line."""
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
    if token:
        basic = base64.b64encode(f"x-access-token:{token}".encode()).decode()
        env.update({"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "http.https://github.com/.extraheader",
                    "GIT_CONFIG_VALUE_0": f"Authorization: Basic {basic}"})
    return env


def _force_rmtree(path: Path):
    def _on_error(func, p, _exc):
        try:
            os.chmod(p, stat.S_IWRITE)
            func(p)
        except OSError:
            pass

    if sys.version_info >= (3, 12):
        shutil.rmtree(path, onexc=_on_error)
    else:
        shutil.rmtree(path, onerror=_on_error)


def _stop_proc(proc):
    try:
        proc.terminate()
    except OSError:
        pass
    try:
        proc.wait(timeout=2)
    except subprocess.TimeoutExpired:
        try:
            proc.kill()
        except OSError:
            pass
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass


def _run_git(cmd, env, timeout: float, cancelled=None):
    if cancelled and cancelled():
        raise IndexingCancelled()
    proc = subprocess.Popen(cmd, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    deadline = time.monotonic() + timeout
    try:
        while True:
            rc = proc.poll()
            if rc is not None:
                if rc != 0:
                    raise subprocess.CalledProcessError(rc, cmd)
                return
            if cancelled and cancelled():
                _stop_proc(proc)
                raise IndexingCancelled()
            if time.monotonic() >= deadline:
                _stop_proc(proc)
                raise subprocess.TimeoutExpired(cmd, timeout)
            time.sleep(POLL_INTERVAL)
    except BaseException:
        if proc.poll() is None:
            _stop_proc(proc)
        raise


def check_remote(url: str, token: str | None = None, cancelled=None):
    """Fast check that the remote repository exists and is accessible."""
    _run_git(["git", "ls-remote", "--exit-code", "--", url, "HEAD"],
             env=_git_env(token), timeout=CHECK_TIMEOUT, cancelled=cancelled)


def clone(url: str, token: str | None = None, cancelled=None) -> Path:
    name = url.rstrip("/").split("/")[-1].removesuffix(".git")
    dest = REPOS_DIR / name
    REPOS_DIR.mkdir(parents=True, exist_ok=True)
    env = _git_env(token)
    existed_before = dest.exists()
    if not existed_before:
        try:
            _run_git(["git", "clone", "--depth", "1", "--", url, str(dest)],
                     env=env, timeout=CLONE_TIMEOUT, cancelled=cancelled)
        except BaseException:
            if not existed_before and dest.exists():
                _force_rmtree(dest)
            raise
    elif (dest / ".git").exists():
        _run_git(["git", "-C", str(dest), "fetch", "--depth", "1", "--", url],
                 env=env, timeout=CLONE_TIMEOUT, cancelled=cancelled)
        if cancelled and cancelled():
            raise IndexingCancelled()
        _run_git(["git", "-C", str(dest), "reset", "--hard", "FETCH_HEAD"],
                 env=env, timeout=CLONE_TIMEOUT, cancelled=cancelled)
    return dest


def head_commit(repo: Path) -> str | None:
    """Return the current HEAD commit SHA for a cloned repository, or None."""
    if not (repo / ".git").exists():
        return None
    res = subprocess.run(
        ["git", "-C", str(repo), "rev-parse", "HEAD"],
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        return None
    return res.stdout.strip() or None


def origin_url(name: str) -> str | None:
    """Return the GitHub origin URL for an already-cloned repository, or None."""
    repo = REPOS_DIR / name
    if not (repo / ".git").exists():
        return None
    res = subprocess.run(
        ["git", "-C", str(repo), "remote", "get-url", "origin"],
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        return None
    remote = res.stdout.strip().removesuffix(".git")
    return remote if remote.startswith("https://github.com/") else None

def python_files(repo: Path):
    for path in repo.rglob("*.py"):
        if SKIP.intersection(path.relative_to(repo).parts):
            continue
        if path.is_symlink() or path.stat().st_size > 500_000:
            continue
        yield path

if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: python clone.py <repo-url>")
    repo = clone(sys.argv[1])
    files = list(python_files(repo))
    for f in files:
        print(f.relative_to(repo))
    print(f"{len(files)} Python files")