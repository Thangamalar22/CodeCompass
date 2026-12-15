"""One-time: adds the saved-conversations routes to api.py. Safe to run twice.
Run in the backend folder:  python patch_chats.py"""
import sys
p = "api.py"
s = open(p, encoding="utf-8").read()
if "chats.router" in s:
    print("Already patched."); sys.exit()
anchor = "import ratelimit\n" if "import ratelimit\n" in s else "import github_auth\n"
s = s.replace(anchor, anchor + "import chats\n", 1)
if "app.include_router(github_auth.router)" not in s:
    print("Could not find app.include_router(github_auth.router). Send me the lines around app = FastAPI(...)."); sys.exit(1)
s = s.replace("app.include_router(github_auth.router)", "app.include_router(github_auth.router)\napp.include_router(chats.router)", 1)
open(p, "w", encoding="utf-8").write(s)
print("Chat routes added. Restart the backend.")
