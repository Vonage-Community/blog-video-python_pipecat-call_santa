# CLAUDE.md

Maintainer notes for **Call Santa** (`~/code/santa-vcr`): an AI Santa on a Vonage Video
call, hosted on Vonage Cloud Runtime with free, local models. See README.md.

- Everything about Santa lives in `app/persona.py`. Keep it safe for young children:
  no personal details, no promised presents, honest if sincerely asked whether he's real.
- The goodbye lines are fixed text (`fixed_speech`), never model output.
- One call at a time (`MAX_ACTIVE_SESSIONS=1`): the LLM, Kokoro, Moonshine, and Simli's
  video encoding share the instance's CPU. Measure on VCR before raising it.
- The lobby lives in memory, so the app runs exactly one replica (`scaling` in vcr.yml).
- `pace_audio_to_real_time`, `MicrophoneGate`, and the VAD-on-aggregator rules from the
  da Vinci sample still apply; see the comments in `app/modular_agent.py`.
- Check the real Pipecat 1.16 source before using a new API.
- Mocked tests don't prove audio, model behavior, or turn-taking: test in a real call.
- Don't push, create remotes, or deploy to other accounts without the maintainer's OK.
