"""FastAPI server: serves the browser app and a small session API.

    GET  /api/health                 liveness, no secrets
    GET  /api/persona                who the agent plays: disclosure, portrait credit
    GET  /api/options                what the waiting room can offer (no secrets)
    GET  /api/lobby                  is Santa free, and how long is the line (public)
    POST /api/lobby                  join the line; returns a ticket and its key
    GET  /api/lobby/{id}             place in line, or your turn  (needs the ticket key)
    POST /api/lobby/{id}/leave       leave the line               (needs the ticket key)
    POST /api/sessions               create a session with the waiting room's choices
    GET  /api/sessions/{id}          session status            (needs the session key)
    POST /api/sessions/{id}/ready    browser can hear the agent (needs the session key)
    POST /api/sessions/{id}/end      stop the agent, idempotent (needs the session key)

The session key is a random capability returned once by POST /api/sessions. The
browser sends it as `Authorization: Bearer <key>`; a session ID alone grants nothing.
"""

from __future__ import annotations

import ipaddress
import os
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any

from fastapi import Body, FastAPI, Header, HTTPException, Request, Response
from fastapi.staticfiles import StaticFiles
from loguru import logger

from app import persona
from app.agent_process import ProcessAgent
from app.call_options import (
    INTERRUPT_WORDS_RANGE,
    LANGUAGES,
    MAX_KEYTERMS_PER_CALL,
    REPLY_PAUSES,
    SPEED_RANGE,
    CallOptions,
    CallOptionsError,
    parse_call_options,
)
from app.config import LOG_LEVELS, ConfigError, Settings, load_settings, setup_logging
from app.lobby import Lobby, LobbyFullError, Ticket
from app.session_manager import (
    AgentConnection,
    AgentFactory,
    DemoSession,
    EndReason,
    SessionFinishedError,
    SessionLimitError,
    SessionManager,
    VideoService,
)
from app.video_sessions import VideoApiError, VonageVideo

WEB_DIR = Path(__file__).resolve().parent.parent / "web"

# Module level on purpose: FastAPI resolves these (string) annotations against
# module globals, so a local alias would silently become a query parameter.
AuthHeader = Annotated[str | None, Header()]
# The browser's Vonage Video connection ID, so transcript signals go only to the browser.
ConnectionId = Annotated[
    str | None, Body(embed=True, alias="connectionId", pattern=r"^[A-Za-z0-9-]{1,64}$")
]


def default_agent_factory(
    settings: Settings, connection: AgentConnection, session: DemoSession
) -> ProcessAgent:
    # Each agent runs in its own process; see app/agent_process.py for why.
    return ProcessAgent(
        settings, connection, session, label=f"agent {session.id}", options=session.options
    )


def create_app(
    settings: Settings | None = None,
    video: VideoService | None = None,
    agent_factory: AgentFactory | None = None,
) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        env_level = os.environ.get("LOG_LEVEL", "INFO").upper()
        setup_logging(env_level if env_level in LOG_LEVELS else "INFO")
        manager: SessionManager | None = None
        try:
            loaded = settings or load_settings()
        except ConfigError as exc:
            app.state.config_problems = exc.problems
            logger.error(
                "The server started, but it cannot create sessions until these are fixed "
                "in .env (then restart):\n  - " + "\n  - ".join(exc.problems)
            )
        else:
            app.state.config_problems = []
            app.state.settings = loaded
            manager = SessionManager(
                loaded,
                video or VonageVideo(loaded.vonage_application_id, loaded.vonage_private_key.get()),
                agent_factory or default_agent_factory,
            )
            agent = (
                f"Deepgram {loaded.deepgram_model} -> LLM {loaded.openai_model} -> "
                f"{loaded.tts_provider} TTS (voice {loaded.elevenlabs_voice_id})"
                if loaded.agent_mode == "modular"
                else "echo diagnostic (no AI providers)"
            )
            logger.info(
                f"Ready: agent={agent}; max {loaded.max_active_sessions} session(s) of "
                f"{loaded.max_session_seconds}s; idle timeout {loaded.idle_timeout_seconds}s"
            )
        app.state.manager = manager
        app.state.lobby = None
        if manager is not None:
            running = manager  # bind for the lambda below
            app.state.lobby = Lobby(
                max_per_caller=int(os.environ.get("LOBBY_MAX_PER_CALLER", "2")),
                capacity=lambda: running.capacity,
                busy_calls=running.busy_calls,
                recent_call_lengths=running.recent_call_lengths,
            )
        yield
        if manager is not None:
            await manager.shutdown()

    app = FastAPI(title="Call Santa", lifespan=lifespan, docs_url=None)

    @app.middleware("http")
    async def security_headers(request: Request, call_next: Any) -> Response:
        response: Response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        if request.url.path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-store"  # responses carry tokens
        else:
            # The page, script, and styles: check with the server on every load (a quick
            # 304 when nothing changed), so a deploy reaches browsers straight away.
            response.headers["Cache-Control"] = "no-cache"
        return response

    def manager_of(request: Request) -> SessionManager:
        manager: SessionManager | None = request.app.state.manager
        if manager is None:
            problems = request.app.state.config_problems
            raise HTTPException(
                503,
                {"message": "The server is not configured yet.", "problems": problems},
            )
        return manager

    def authorized_session(request: Request, session_id: str, authorization: str | None):
        manager = manager_of(request)
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(401, "Missing session key", headers={"WWW-Authenticate": "Bearer"})
        session = manager.get(session_id)
        if session is None:
            raise HTTPException(404, "Unknown session")
        if not manager.key_matches(session, authorization.removeprefix("Bearer ").strip()):
            raise HTTPException(403, "Wrong session key")
        return manager, session

    @app.get("/api/health")
    @app.get("/_/health")  # Vonage Cloud Runtime checks this path
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    def caller_ip(request: Request) -> str:
        """The caller's address, for the lobby's per-caller limit.

        VCR's proxy appends the address it saw, then its own private hop:
        X-Forwarded-For: [anything the caller sent..., caller, private hop]. So the
        caller is the last public address. Entries before it can be faked.
        """
        for part in reversed(request.headers.get("x-forwarded-for", "").split(",")):
            try:
                address = ipaddress.ip_address(part.strip())
            except ValueError:
                continue
            if not address.is_private:
                return str(address)
        return request.client.host if request.client else ""

    def lobby_of(request: Request) -> Lobby:
        manager_of(request)  # same "not configured" error as the session API
        lobby: Lobby = request.app.state.lobby
        return lobby

    def bearer(authorization: str | None) -> str:
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(401, "Missing ticket key", headers={"WWW-Authenticate": "Bearer"})
        return authorization.removeprefix("Bearer ").strip()

    def authorized_ticket(request: Request, ticket_id: str, authorization: str | None) -> Ticket:
        ticket = lobby_of(request).find(ticket_id, bearer(authorization))
        if ticket is None:
            # Unknown, expired, or the wrong key: all look the same from outside.
            raise HTTPException(404, "This place in line has expired. Join the line again.")
        return ticket

    @app.get("/api/lobby")
    async def lobby_summary(request: Request) -> dict[str, Any]:
        """Is Santa free, and how long is the line? Public; no tickets or keys."""
        return lobby_of(request).summary()

    @app.post("/api/lobby", status_code=201)
    async def join_lobby(request: Request) -> dict[str, Any]:
        # JSON only, like POST /api/sessions, so other sites can't fill the line.
        if request.headers.get("content-type", "").split(";")[0].strip() != "application/json":
            raise HTTPException(415, "Send Content-Type: application/json")
        lobby = lobby_of(request)
        try:
            ticket = lobby.join(caller_ip(request))
        except LobbyFullError as exc:
            raise HTTPException(429, str(exc), headers={"Retry-After": "60"}) from exc
        return {"ticketId": ticket.id, "ticketKey": ticket.key, **lobby.poll(ticket)}

    @app.get("/api/lobby/{ticket_id}")
    async def lobby_status(
        request: Request,
        ticket_id: str,
        authorization: Annotated[str | None, Header()] = None,
    ) -> dict[str, Any]:
        ticket = authorized_ticket(request, ticket_id, authorization)
        return lobby_of(request).poll(ticket)

    @app.post("/api/lobby/{ticket_id}/leave")
    async def leave_lobby(
        request: Request,
        ticket_id: str,
        authorization: Annotated[str | None, Header()] = None,
    ) -> dict[str, str]:
        lobby_of(request).leave(authorized_ticket(request, ticket_id, authorization))
        return {"state": "left"}

    @app.get("/api/persona")
    async def persona_view() -> dict[str, object]:
        """The disclosure and credits the browser shows, from the same file the agent uses."""
        return persona.public_view()

    @app.post("/api/sessions", status_code=201)
    async def create_session(request: Request) -> dict[str, Any]:
        # Requiring JSON forces a CORS preflight, which this API never grants, so
        # other websites cannot start a (billable) session from your browser.
        if request.headers.get("content-type", "").split(";")[0].strip() != "application/json":
            raise HTTPException(415, "Send Content-Type: application/json")
        manager = manager_of(request)
        try:
            body = await request.json()
        except ValueError as exc:
            raise HTTPException(400, "The request body must be JSON") from exc
        settings: Settings = request.app.state.settings
        try:
            options = parse_call_options(
                body.get("options") if isinstance(body, dict) else None, settings
            )
        except CallOptionsError as exc:
            raise HTTPException(
                422, {"message": "Some call settings aren't valid.", "problems": exc.problems}
            ) from exc
        # Respect the line: a browser may start a call when its ticket has been called,
        # or, without a ticket, only when nobody is waiting.
        lobby = lobby_of(request)
        ticket: Ticket | None = None
        raw_ticket = body.get("ticket") if isinstance(body, dict) else None
        if raw_ticket is not None:
            if not isinstance(raw_ticket, dict):
                raise HTTPException(422, "ticket must be an object with id and key")
            ticket = lobby.find(str(raw_ticket.get("id", "")), str(raw_ticket.get("key", "")))
            if ticket is None:
                raise HTTPException(409, "This place in line has expired. Join the line again.")
        if not lobby.may_start_call(ticket):
            raise HTTPException(
                409, "Santa is on another call right now. Join the line and he'll be with you soon."
            )
        try:
            created = await manager.create_session(options)
        except SessionLimitError as exc:
            if exc.retry_after:
                raise HTTPException(
                    429, str(exc), headers={"Retry-After": str(exc.retry_after)}
                ) from exc
            raise HTTPException(409, str(exc)) from exc
        except VideoApiError as exc:
            logger.error(f"Vonage Video API error: {exc}")
            raise HTTPException(502, str(exc)) from exc

        if ticket is not None:
            lobby.claimed(ticket)
        session = created.session
        return {
            "id": session.id,
            "sessionKey": session.key,
            # Everything the Web SDK needs to join, and nothing else. The agent's token
            # and every API key stay on the server.
            "applicationId": created.application_id,
            "vonageSessionId": session.vonage_session_id,
            "token": created.browser_token,
            "agentMode": settings.agent_mode,
            "options": session.options.to_json(),
            **_timing(session),
        }

    @app.get("/api/options")
    async def call_options(request: Request) -> dict[str, Any]:
        """What the waiting room can offer. Contains no keys."""
        manager_of(request)  # 503 with the list of problems if .env isn't complete
        settings: Settings = request.app.state.settings
        voices = [{"id": settings.elevenlabs_voice_id, "name": "Santa's voice"}]
        voices += [
            {"id": voice_id, "name": name}
            for voice_id, name in settings.elevenlabs_voices
            if voice_id != settings.elevenlabs_voice_id
        ]
        return {
            "agentMode": settings.agent_mode,
            "defaults": CallOptions.defaults(settings).to_json(),
            "languages": [{"code": c, "name": n} for c, n in LANGUAGES.items()],
            "openaiModels": list(settings.openai_models),
            "voices": voices,
            "limits": {
                "maxKeyterms": MAX_KEYTERMS_PER_CALL,
                "voiceSpeed": list(SPEED_RANGE),
                "interruptMinWords": list(INTERRUPT_WORDS_RANGE),
                "replyPauses": REPLY_PAUSES,
            },
        }

    @app.get("/api/sessions/{session_id}")
    async def session_status(
        request: Request, session_id: str, authorization: AuthHeader = None
    ) -> dict[str, Any]:
        _, session = authorized_session(request, session_id, authorization)
        return session.status(time.time())

    @app.post("/api/sessions/{session_id}/ready")
    async def session_ready(
        request: Request,
        session_id: str,
        authorization: AuthHeader = None,
        connection_id: ConnectionId = None,
    ) -> dict[str, Any]:
        manager, session = authorized_session(request, session_id, authorization)
        try:
            started = await manager.mark_ready(session, connection_id)
        except SessionFinishedError as exc:
            raise HTTPException(409, "This session has already ended") from exc
        return {"started": started, **session.status(time.time())}

    @app.post("/api/sessions/{session_id}/goodbye")
    async def say_goodbye(
        request: Request,
        session_id: str,
        authorization: Annotated[str | None, Header()] = None,
    ) -> dict[str, Any]:
        """Hang up nicely: Santa says a quick goodbye, then the call ends by itself.
        If he can't (the call hasn't started), the browser should call /end."""
        manager, session = authorized_session(request, session_id, authorization)
        started = await manager.say_goodbye(session, EndReason.LEFT)
        return {"goodbye": started}

    @app.post("/api/sessions/{session_id}/end")
    async def session_end(
        request: Request, session_id: str, authorization: AuthHeader = None
    ) -> dict[str, Any]:
        manager, session = authorized_session(request, session_id, authorization)
        await manager.end_session(session, EndReason.LEFT)
        return session.status(time.time())

    # Everything else is the static browser app (index.html, app.js, styles.css).
    app.mount("/", StaticFiles(directory=WEB_DIR, html=True), name="web")
    return app


def _timing(session: DemoSession) -> dict[str, Any]:
    return {
        "maxSessionSeconds": int(session.expires_at - session.created_at),
        "expiresAt": session.status(session.created_at)["expiresAt"],
    }


app = create_app()
