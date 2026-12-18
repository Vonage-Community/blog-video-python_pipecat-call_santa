# Call Santa: a demo AI Santa on a Vonage Video call, on Vonage Cloud Runtime

A developer demo: open a web page, press **Call Santa**, and talk to an AI Santa over a
Vonage Video call. Everything that listens, thinks, and speaks runs on the Vonage Cloud Runtime
(VCR) instance itself, using open-source models, so a call costs nothing beyond Vonage
Video. Only the optional talking face (Simli) is a paid outside service.

> This is a sample for developers, not a product or a service for children. An app aimed at
> kids would need more than this one has, such as parental consent and a legal review.

Live demo (DevRel account): https://neru-b6ae7ba7-call-santa-dev.use1.runtime.vonage.cloud
Add `?debug` to the URL to see the developer panels (pipeline settings and transcript).

This started as a copy of the *Dinner With da Vinci* sample
(`blog-video-python_pipecat-dinner_with_da_vinci`), which it doesn't depend on. Files under
`docs/`, `Dockerfile`, `compose.yaml`, and `CHANGELOG.md` still describe that sample.

## How it works

```text
Browser (Vonage Video Web SDK) ⇄ Vonage Video routed session ⇄ Pipecat agent (on VCR)
  mic → Silero VAD + Smart Turn → Moonshine (speech-to-text)
      → Llama 3.2 3B on llama.cpp (the LLM, on localhost)
      → Kokoro "am_santa" (voice) → optional Simli talking face → back to the call
```

| Piece | Where | Notes |
|---|---|---|
| Santa's persona, greeting, goodbyes | `app/persona.py` | Family-friendly rules; varied openers; no personal details |
| Pipeline | `app/modular_agent.py` | Providers chosen by `STT_PROVIDER`, `TTS_PROVIDER`, `OPENAI_BASE_URL` |
| The line for Santa (lobby) | `app/lobby.py` | One call at a time; up to 40 waiting; 2 places per caller |
| Session API | `app/main.py`, `app/session_manager.py` | Tokens, limits, goodbye, time-up warning |
| Web page | `web/` | Start screen, line, call, background picker |
| VCR packaging | `vcr.yml`, `build.sh`, `run.py` | `run.py` starts llama.cpp, then the server |

### The call

- **Greeting:** Santa speaks first, as soon as the call connects.
- **Hang up:** Santa says "Merry Christmas, goodbye!", then the call ends. A second
  click hangs up at once.
- **Time limit:** 20 seconds before `MAX_SESSION_SECONDS`, he says he has to get the
  sleigh ready, and the call ends when he's done.
- **Quiet caller:** after `IDLE_TIMEOUT_SECONDS` of silence he says goodbye.

### The line

Santa takes `MAX_ACTIVE_SESSIONS` calls at once (1: every model shares one CPU). Others
wait in line, see their place and an estimated wait, and are rung when it's their turn.
A place is lost if the tab stops checking in for 90 s, or isn't claimed within 75 s.
`LOBBY_MAX_PER_CALLER` (default 2) limits places per IP address; only a salted hash of
the address is kept, in memory. The line lives in memory, so the app runs exactly one
replica (`scaling` in `vcr.yml`).

### Backgrounds

With the camera on, the caller can pick a background (`web/images/bg-*.jpg`). The Vonage
Video SDK replaces it in the caller's own browser; the server never receives their video.

## Deploy

Requirements: the [VCR CLI](https://developer.vonage.com/en/vonage-cloud-runtime/getting-started/technical-details)
configured for the account, and the [Vonage CLI](https://github.com/Vonage/vonage-cli) to
turn on Video for the application.

```bash
vcr app create --name call-santa -y            # then put its ID in vcr.yml
vonage apps capabilities update <APPLICATION_ID> video > /dev/null
vcr secret create -n SANTA_SIMLI_API_KEY -f <file with the key>   # only for the talking face
vcr deploy
```

The build downloads about 2.3 GB of models (Llama, Kokoro, Moonshine) and takes several
minutes. VCR injects the application ID and private key; nothing else is needed for the
free setup.

VCR CLI 2.6.0 returns no logs for this instance; version 3.x does:
`vcr instance log -p call-santa -n dev --history 2000`.

## Settings (`vcr.yml`)

| Variable | Default | Meaning |
|---|---|---|
| `STT_PROVIDER` | `moonshine` | Or `deepgram` (needs `DEEPGRAM_API_KEY`) |
| `MOONSHINE_MODEL` | `base` | `small-streaming` is more accurate and slower |
| `TTS_PROVIDER` | `kokoro` | Or `deepgram`, `elevenlabs` |
| `KOKORO_VOICE` | `am_santa` | Any Kokoro voice |
| `OPENAI_BASE_URL` | local llama.cpp | Any OpenAI-compatible API |
| `OPENAI_MODEL` | `llama-3.2-3b` | Name passed to that API |
| `LLM_MAX_TOKENS` | `70` | Caps each reply (about three short sentences) |
| `LLM_THREADS`, `KOKORO_THREADS` | `6`, `8` | CPU budget, measured on VCR |
| `TURN_MAX_WAIT_SECS` | `1.5` | Silence before replying when Smart Turn thinks you're mid-sentence |
| `SIMLI_API_KEY`, `SIMLI_FACE_ID` | (set) | Talking face; remove both for the still picture |
| `MAX_ACTIVE_SESSIONS` | `1` | Calls at once |
| `MAX_SESSION_SECONDS` | `300` | Call length limit |
| `IDLE_TIMEOUT_SECONDS` | `90` | Silence before Santa says goodbye |
| `LOBBY_MAX_PER_CALLER` | `2` | Places in line per IP address (0 = no limit) |

## Develop and test

```bash
uv sync
uv run pytest -q                  # Linux-only tests skip on macOS
uv run ruff check app tests && uv run ruff format --check app tests
uv run mypy
```

The tests use fakes: they don't prove WebRTC audio, model quality, or how well Santa
follows his rules. Test those in a real call.

## Data

What the caller says is transcribed, answered, and spoken on the VCR instance; nothing is
stored after the call. With Simli on, Santa's generated voice (not the caller's) goes to
Simli to make the talking face. The caller's camera never leaves their browser for the
server.
