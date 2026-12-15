import sys
p = "api.py"
s = open(p, encoding="utf-8").read()
if "ratelimit" in s:
    print("api.py is already patched."); sys.exit()

s = s.replace("from fastapi import FastAPI, HTTPException, Request", "from fastapi import Depends, FastAPI, HTTPException, Request", 1)
s = s.replace("import github_auth\n", "import github_auth\nimport ratelimit\n", 1)

routes = {'@app.post("/index")': "index", '@app.post("/ask")': "ask", '@app.post("/pr/suggest")': "scan",
          '@app.post("/pr/scan/start")': "scan", '@app.post("/pr/approve")': "write", '@app.post("/draft-doc")': "write"}
for deco, kind in routes.items():
    if deco not in s:
        print("not found, skipped:", deco); continue
    s = s.replace(deco, deco[:-1] + f', dependencies=[Depends(ratelimit.limiter("{kind}"))])', 1)

s = s.replace("""    except (URLError, TimeoutError):
        raise HTTPException(503, "Could not get a reply from any model. Check your API keys, or that Ollama is running.")""",
"""    except (URLError, TimeoutError):
        raise HTTPException(503, "Could not get a reply from any model. Check your API keys, or that Ollama is running.")
    except HTTPException:
        raise
    except Exception as e:
        if ratelimit.is_quota_error(e):
            raise HTTPException(503, ratelimit.quota_message())
        raise""", 1)
open(p, "w", encoding="utf-8").write(s)
print("api.py patched. Restart the backend.")