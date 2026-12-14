"""VCR entrypoint: start the local LLM server, then the app, on the port VCR gives us."""

import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import uvicorn

ROOT = Path(__file__).resolve().parent
LLM_PORT = int(os.environ.get("LLM_PORT", "8081"))


def start_local_llm() -> subprocess.Popen | None:
    """Run llama.cpp's OpenAI-compatible server on localhost, if the model is here."""
    server, model = ROOT / "bin" / "llama-server", ROOT / "models" / "llm.gguf"
    if os.environ.get("LOCAL_LLM", "true") != "true" or not model.exists():
        return None
    env = {**os.environ, "LD_LIBRARY_PATH": str(ROOT / "bin")}
    args = [str(server), "-m", str(model), "--host", "127.0.0.1", "--port", str(LLM_PORT),
            "-c", "8192", "--parallel", os.environ.get("MAX_ACTIVE_SESSIONS", "2"),
            "-t", os.environ.get("LLM_THREADS", "6")]  # fmt: skip
    process = subprocess.Popen(args, env=env, stdout=sys.stderr)  # noqa: S603
    for _ in range(120):  # loading a 2 GB model can take a while
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{LLM_PORT}/health", timeout=2)  # noqa: S310
            print("Local LLM is ready", file=sys.stderr)
            warm_up()
            return process
        except OSError:
            if process.poll() is not None:
                raise SystemExit(f"llama-server exited with code {process.returncode}") from None
            time.sleep(1)
    print("Local LLM still loading; starting the app anyway", file=sys.stderr)
    return process


def warm_up() -> None:
    """Process Santa's system prompt once per slot, so the first reply of a call is fast.

    llama.cpp keeps the prompt in its cache, and every call's prompt starts the same way.
    """
    import json

    from app import persona

    body = json.dumps({
        "messages": [{"role": "system", "content": persona.system_instruction("en")},
                     {"role": "user", "content": "Hello"}],
        "max_tokens": 1,
    }).encode()  # fmt: skip
    for _ in range(int(os.environ.get("MAX_ACTIVE_SESSIONS", "2"))):
        try:
            request = urllib.request.Request(  # noqa: S310
                f"http://127.0.0.1:{LLM_PORT}/v1/chat/completions",
                body,
                {"content-type": "application/json"},
            )
            urllib.request.urlopen(request, timeout=60).read()  # noqa: S310
        except OSError as exc:
            print(f"LLM warm-up failed: {exc}", file=sys.stderr)


if __name__ == "__main__":
    os.environ.setdefault("MOONSHINE_VOICE_CACHE", str(ROOT / "models" / "moonshine"))
    # Load the LLM in the background, so the page and health check answer right away
    # after a restart instead of waiting about 13 s for the model.
    import threading

    threading.Thread(target=start_local_llm, daemon=True).start()
    port = int(os.environ.get("VCR_PORT") or os.environ.get("PORT") or 8000)
    uvicorn.run("app.main:app", host="0.0.0.0", port=port, server_header=False)  # noqa: S104
