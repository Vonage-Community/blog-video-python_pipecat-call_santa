"""The line for Santa: order, turns, expiry, and wait estimates."""

from __future__ import annotations

import pytest

from app.lobby import CLAIM_SECONDS, MAX_LINE, STALE_SECONDS, Lobby, LobbyFullError


class World:
    """One call slot, a fake clock, and the calls running in it."""

    def __init__(self, capacity: int = 1):
        self.now = 1000.0
        self.capacity = capacity
        self.calls: list[tuple[float, float]] = []
        self.lengths: list[float] = []
        self.lobby = Lobby(
            capacity=lambda: self.capacity,
            busy_calls=lambda: self.calls,
            recent_call_lengths=lambda: self.lengths,
            clock=lambda: self.now,
        )

    def start_call(self, max_seconds: float = 300) -> None:
        self.calls.append((self.now, self.now + max_seconds))

    def end_call(self) -> None:
        started, _ = self.calls.pop(0)
        self.lengths.append(self.now - started)


def test_first_caller_is_called_at_once_when_santa_is_free():
    w = World()
    assert w.lobby.summary()["santaFree"] is True
    ticket = w.lobby.join()
    assert w.lobby.poll(ticket)["state"] == "your_turn"
    assert w.lobby.may_start_call(ticket)


def test_callers_wait_in_order_while_santa_is_busy():
    w = World()
    w.start_call()
    first, second = w.lobby.join(), w.lobby.join()
    assert w.lobby.poll(first) == {"state": "waiting", "position": 1, "waitSeconds": 150}
    assert w.lobby.poll(second)["position"] == 2
    assert not w.lobby.may_start_call(first)
    # Nobody may skip the line without a ticket.
    assert not w.lobby.may_start_call(None)

    w.end_call()
    assert w.lobby.poll(first)["state"] == "your_turn"
    assert w.lobby.poll(second)["state"] == "waiting"
    assert w.lobby.poll(second)["position"] == 1


def test_claiming_a_turn_leaves_the_line():
    w = World()
    ticket = w.lobby.join()
    w.lobby.claimed(ticket)
    w.start_call()
    assert w.lobby.summary() == {"santaFree": False, "waiting": 0, "waitSeconds": 150}


def test_a_closed_tab_drops_out_of_line():
    w = World()
    w.start_call()
    gone, stays = w.lobby.join(), w.lobby.join()
    w.now += STALE_SECONDS - 1
    w.lobby.poll(stays)
    w.now += 2
    assert w.lobby.poll(stays)["position"] == 1
    assert w.lobby.find(gone.id, gone.key) is None


def test_an_unclaimed_turn_passes_to_the_next_caller():
    w = World()
    w.start_call()
    slow, next_up = w.lobby.join(), w.lobby.join()
    w.end_call()
    assert w.lobby.poll(slow)["state"] == "your_turn"
    for _ in range(int(CLAIM_SECONDS // 5) + 1):  # next_up keeps polling; slow never starts
        w.now += 5
        w.lobby.poll(slow)
        status = w.lobby.poll(next_up)
    assert status["state"] == "your_turn"
    assert w.lobby.find(slow.id, slow.key) is None


def test_wait_uses_real_call_lengths_and_the_time_left_on_the_current_call():
    w = World()
    w.lengths = [60.0, 120.0]  # average 90 s
    w.start_call()
    w.now += 30
    first, second = w.lobby.join(), w.lobby.join()
    assert w.lobby.poll(first)["waitSeconds"] == 60  # 90 s average, 30 s in
    assert w.lobby.poll(second)["waitSeconds"] == 150  # then one more average call


def test_leaving_the_line_moves_everyone_up():
    w = World()
    w.start_call()
    first, second = w.lobby.join(), w.lobby.join()
    w.lobby.leave(first)
    assert w.lobby.poll(second)["position"] == 1


def test_the_key_must_match():
    w = World()
    ticket = w.lobby.join()
    assert w.lobby.find(ticket.id, "wrong") is None
    assert w.lobby.find(ticket.id, ticket.key) is ticket


def test_the_line_has_a_limit():
    w = World()
    w.start_call()
    for _ in range(MAX_LINE):
        w.lobby.join()
    with pytest.raises(LobbyFullError):
        w.lobby.join()


def test_two_slots_call_two_people():
    w = World(capacity=2)
    a, b, c = w.lobby.join(), w.lobby.join(), w.lobby.join()
    assert [w.lobby.poll(t)["state"] for t in (a, b, c)] == ["your_turn", "your_turn", "waiting"]


def test_one_caller_holds_at_most_two_places():
    w = World()
    w.start_call()
    w.lobby.join("203.0.113.7")
    w.lobby.join("203.0.113.7")
    with pytest.raises(LobbyFullError, match="already have a place"):
        w.lobby.join("203.0.113.7")
    # Someone else is still welcome.
    w.lobby.join("198.51.100.4")


def test_the_lobby_keeps_no_ip_addresses():
    w = World()
    ticket = w.lobby.join("203.0.113.7")
    assert "203.0.113.7" not in repr(ticket) and "203.0.113.7" not in ticket.owner
