"""Run once, in the folder that holds pr_agent.py:  python patch_pr_agent.py
Makes pr_agent use the signed-in user's GitHub token instead of the GITHUB_TOKEN terminal variable.
Real pull requests are now the default when someone is signed in; set PR_DRY_RUN=1 to force dry run."""
import re
from pathlib import Path

p = Path(__file__).with_name("pr_agent.py")
s = p.read_text(encoding="utf-8")
if "github_auth" in s:
    raise SystemExit("pr_agent.py is already patched.")

s, n1 = re.subn(r'(def dry_run\(\):\n)(?:[ \t]+.*\n)+?(?=\n|\S)',
                r'\1    return os.environ.get("PR_DRY_RUN") == "1" or not github_auth.token()\n', s, count=1)
s, n2 = re.subn(r'os\.environ\["GITHUB_TOKEN"\]', 'github_auth.token()', s)
s, n3 = re.subn(r'^(from ask import complete)$', r'import github_auth\n\1', s, count=1, flags=re.M)
if not (n1 and n2 and n3):
    raise SystemExit(f"Could not patch automatically (dry_run:{n1} token:{n2} import:{n3}). "
                     "Make these three edits by hand in pr_agent.py:\n"
                     "1. add `import github_auth` at the top\n"
                     "2. dry_run() should return: os.environ.get(\"PR_DRY_RUN\") == \"1\" or not github_auth.token()\n"
                     "3. replace os.environ[\"GITHUB_TOKEN\"] with github_auth.token()")
p.write_text(s, encoding="utf-8")
print("pr_agent.py patched.")