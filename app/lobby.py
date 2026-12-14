"""The line for Santa: who is waiting, and whose turn it is.

Santa takes one call at a time (MAX_ACTIVE_SESSIONS), so everyone else waits here.
The line lives in this process's memory, which is why the app runs exactly one
replica. If the server restarts, the line is lost and people rejoin.

- POST /api/lobby joins the line and returns a ticket and its key.
- The browser polls its ticket every couple of seconds. A ticket that stops polling
  (the tab closed) leaves the line after STALE_SECONDS.
- When a call slot is free, the first ticket in line is called. It then has
  CLAIM_SECONDS to start its call with POST /api/sessions, or it loses its turn.
"""

from __future__ import annotations

import hashlib
import secrets
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass, field
from statistics import mean
from typing import Any

from loguru import logger

# Chrome can slow timers in a background tab to once a minute, so both windows are
# longer than that. A closed tab normally leaves at once (the page sends "leave").
STALE_SECONDS = 90.0  # no poll for this long: the tab is gone, drop the ticket
CLAIM_SECONDS = 75.0  # a called ticket must start its call within this time
DEFAULT_CALL_SECONDS = 150.0  # used for wait estimates until real calls are timed
MAX_LINE = 40  # stop accepting new tickets beyond this
MAX_PER_CALLER = 2  # places in line one caller (IP address) may hold; 0 = no limit


class LobbyFullError(Exception):
    pass


@dataclass
class Ticket:
    id: str
    key: str = field(repr=False)
    joined_at: float
    last_seen: float
    called_at: float | None = None
    # Who holds it: a short hash of the caller's IP address, never the address itself.
    owner: str = ""

    @property
    def called(self) -> bool:
        return self.called_at is not None


class Lobby:
    def __init__(
        self,
        capacity: Callable[[], int],
        busy_calls: Callable[[], list[tuple[float, float]]],
        recent_call_lengths: Callable[[], list[float]],
        clock: Callable[[], float] = time.time,
        max_per_caller: int = MAX_PER_CALLER,
    ):
        """
        Args:
            capacity: how many calls can run at once.
            busy_calls: (started, ends_at) for each call running now.
            recent_call_lengths: seconds each recent finished call lasted.
        """
        self._capacity = capacity
        self._busy_calls = busy_calls
        self._recent_call_lengths = recent_call_lengths
        self._clock = clock
        self._max_per_caller = max_per_caller
        self._tickets: OrderedDict[str, Ticket] = OrderedDict()
        # Hashes of IP addresses only mean something within this process's lifetime.
        self._salt = secrets.token_hex(16)

    # --- The browser's side -------------------------------------------------------

    def join(self, caller: str = "") -> Ticket:
        """caller: who is joining (their IP address). Only a hash of it is kept."""
        self._tidy()
        if len(self._tickets) >= MAX_LINE:
            raise LobbyFullError("The line for Santa is full right now. Try again soon!")
        owner = hashlib.sha256(f"{self._salt}:{caller}".encode()).hexdigest()[:16]
        held = sum(1 for t in self._tickets.values() if t.owner == owner)
        if caller and self._max_per_caller and held >= self._max_per_caller:
            raise LobbyFullError("You already have a place in line for Santa. Keep that page open!")
        now = self._clock()
        ticket = Ticket(
            id=secrets.token_urlsafe(9),
            key=secrets.token_urlsafe(24),
            joined_at=now,
            last_seen=now,
            owner=owner,
        )
        self._tickets[ticket.id] = ticket
        logger.info(f"Lobby: ticket {ticket.id} joined ({len(self._tickets)} in line)")
        self._call_next()
        return ticket

    def find(self, ticket_id: str, key: str) -> Ticket | None:
        ticket = self._tickets.get(ticket_id)
        if ticket is None or not secrets.compare_digest(ticket.key.encode(), key.encode()):
            return None
        return ticket

    def poll(self, ticket: Ticket) -> dict[str, Any]:
        ticket.last_seen = self._clock()
        self._tidy()
        self._call_next()
        if ticket.id not in self._tickets:
            return {"state": "expired"}
        return self._status(ticket)

    def leave(self, ticket: Ticket) -> None:
        if self._tickets.pop(ticket.id, None) is not None:
            logger.info(f"Lobby: ticket {ticket.id} left the line")
            self._call_next()

    # --- The session API's side ---------------------------------------------------

    def may_start_call(self, ticket: Ticket | None) -> bool:
        """Can this browser start a call now? A called ticket can; without a ticket,
        only when nobody is waiting and a slot is free (scripts and the old flow)."""
        self._tidy()
        if ticket is not None:
            return ticket.called and ticket.id in self._tickets
        return not self._tickets and self._free_slots() > 0

    def claimed(self, ticket: Ticket) -> None:
        """The ticket's call started: it leaves the line."""
        self._tickets.pop(ticket.id, None)
        logger.info(f"Lobby: ticket {ticket.id} started its call")

    def summary(self) -> dict[str, Any]:
        """Public, for the start screen: is Santa free, and how long is the line?"""
        self._tidy()
        self._call_next()
        waiting = sum(1 for t in self._tickets.values() if not t.called)
        busy = self._free_slots() <= 0 or waiting > 0
        return {
            "santaFree": not busy,
            "waiting": waiting,
            "waitSeconds": round(self._wait_for_position(waiting + 1)) if busy else 0,
        }

    # --- Internals ------------------------------------------------------------------

    def _free_slots(self) -> int:
        called = sum(1 for t in self._tickets.values() if t.called)
        return self._capacity() - len(self._busy_calls()) - called

    def _call_next(self) -> None:
        free = self._free_slots()
        now = self._clock()
        for ticket in self._tickets.values():
            if free <= 0:
                break
            if not ticket.called:
                ticket.called_at = now
                free -= 1
                logger.info(f"Lobby: ticket {ticket.id} is called")

    def _tidy(self) -> None:
        now = self._clock()
        for ticket in list(self._tickets.values()):
            stale = now - ticket.last_seen > STALE_SECONDS
            unclaimed = ticket.called_at is not None and now - ticket.called_at > CLAIM_SECONDS
            if stale or unclaimed:
                del self._tickets[ticket.id]
                why = "stopped polling" if stale else "didn't start its call in time"
                logger.info(f"Lobby: ticket {ticket.id} dropped ({why})")

    def _average_call(self) -> float:
        lengths = self._recent_call_lengths()[-10:]
        return mean(lengths) if lengths else DEFAULT_CALL_SECONDS

    def _wait_for_position(self, position: int) -> float:
        """Rough seconds until the person at `position` (1 = next) is called."""
        capacity = max(1, self._capacity())
        now = self._clock()
        average = self._average_call()
        # When each running call is likely to end: the average length, or its hard
        # limit if that comes first.
        frees = sorted(
            max(0.0, min(started + average, ends_at) - now)
            for started, ends_at in self._busy_calls()
        )
        frees += [0.0] * (capacity - len(frees))
        rounds, slot = divmod(position - 1, capacity)
        return frees[slot] + rounds * average

    def _status(self, ticket: Ticket) -> dict[str, Any]:
        if ticket.called:
            assert ticket.called_at is not None
            left = CLAIM_SECONDS - (self._clock() - ticket.called_at)
            return {"state": "your_turn", "claimSeconds": max(0, round(left))}
        waiting = [t for t in self._tickets.values() if not t.called]
        position = waiting.index(ticket) + 1
        return {
            "state": "waiting",
            "position": position,
            "waitSeconds": round(self._wait_for_position(position)),
        }
