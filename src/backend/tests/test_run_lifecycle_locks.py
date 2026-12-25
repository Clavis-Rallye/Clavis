"""
Every change of a run decides on the state that the change before it left.

Update, schedule, pause, resume, end and deletion of a run take the row lock of the run
(``RunRepository.lock_row``) before they read it, as the start does. The automatic start
(``services/run_start.py``) takes the same lock with ``SKIP LOCKED``. A new team or an answer
points to the run and does not wait for it.

The tests use two database connections (``concurrent_client`` gives every request its own session,
the automatic start opens its own). They are ordered by an event, never by a sleep.
"""

import asyncio
from collections.abc import AsyncGenerator, Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

import pytest
from httpx import AsyncClient, Response
from sqlalchemy import select
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.database import get_db
from app.main import app
from app.models.organization import Organization
from app.models.run import Run, RunState
from app.models.run_challenge import RunChallenge
from app.models.submission import Submission
from app.models.user import UserRole
from app.repositories.run import RunRepository
from app.services import run_start
from tests.factories import (
    create_test_challenge,
    create_test_rallye,
    create_test_station,
    create_test_user_with_org,
    get_auth_headers,
    link_challenge_to_rallye_station,
    link_station_to_rallye,
)

# A join or an answer that waits for the automatic start fails after this, in place of a hang.
LOCK_TIMEOUT = "3s"


class _Env:
    def __init__(self, org: Organization, headers: dict[str, str], rallye_id: UUID) -> None:
        self.org = org
        self.headers = headers
        self.rallye_id = rallye_id

    def url(self, run_id: str, action: str = "") -> str:
        return f"/api/orgs/{self.org.slug}/runs/{run_id}/{action}".rstrip("/")


async def _env(db_session: AsyncSession, slug: str) -> _Env:
    """A coordinator and a rallye with one station and one challenge, committed for the other connections."""
    user, org = await create_test_user_with_org(db_session, role=UserRole.COORDINATOR, org_slug=slug)
    rallye = await create_test_rallye(db_session, org, title={"de": "Sperr-Rallye"})
    station = await create_test_station(db_session, org, title={"de": "Station 1"})
    rallye_station = await link_station_to_rallye(db_session, org, rallye, station)
    challenge = await create_test_challenge(db_session, org)
    await link_challenge_to_rallye_station(db_session, org, rallye_station, challenge)
    await db_session.commit()
    return _Env(org, get_auth_headers(user), rallye.id)


async def _create_run(client: AsyncClient, env: _Env, scheduled_for: datetime | None = None) -> str:
    body: dict[str, Any] = {"rallye_id": str(env.rallye_id), "name": "Sperr-Lauf"}
    if scheduled_for is not None:
        body["scheduled_for"] = scheduled_for.isoformat()
    response = await client.post(f"/api/orgs/{env.org.slug}/runs/", headers=env.headers, json=body)
    assert response.status_code == 201, response.text
    run_id: str = response.json()["id"]
    return run_id


async def _act(client: AsyncClient, env: _Env, run_id: str, action: str) -> None:
    response = await client.post(env.url(run_id, action), headers=env.headers)
    assert response.status_code == 200, (action, response.text)


async def _run(db_session: AsyncSession, run_id: str) -> Run:
    """The run as committed."""
    return (
        await db_session.execute(select(Run).where(Run.id == run_id).execution_options(populate_existing=True))
    ).scalar_one()


def _other_side_after_the_first_read(
    monkeypatch: pytest.MonkeyPatch, other: Callable[[], Awaitable[Any]]
) -> list["asyncio.Task[Any]"]:
    """Run ``other`` once, right after the first read of a run (``RunRepository.get_by_id``) returned.

    When the reader asked for the row lock of the run (``RunRepository.lock_row``) before that read,
    it holds the lock: it waits until ``other`` has ended or asks for the same lock, which then
    waits for the reader's commit. When the reader holds no lock, it waits until ``other`` has
    ended. Returns the list that receives the task of ``other``, for the test to await after the
    first side.
    """
    original_read = RunRepository.get_by_id
    original_lock = RunRepository.lock_row
    fired = False
    reader_holds_the_lock = False
    asks_for_the_lock = asyncio.Event()
    tasks: list[asyncio.Task[Any]] = []

    async def lock_row(self: RunRepository, run_id: UUID) -> None:
        nonlocal reader_holds_the_lock
        if fired:
            asks_for_the_lock.set()
        else:
            reader_holds_the_lock = True
        await original_lock(self, run_id)

    async def read(self: RunRepository, *args: Any, **kwargs: Any) -> Run | None:
        nonlocal fired
        result = await original_read(self, *args, **kwargs)
        if not fired:
            fired = True
            task = asyncio.create_task(other())
            tasks.append(task)
            if reader_holds_the_lock:
                waiter = asyncio.create_task(asks_for_the_lock.wait())
                # The timeout orders nothing. It ends the test when the other route waits at a lock it did not ask for.
                await asyncio.wait({task, waiter}, return_when=asyncio.FIRST_COMPLETED, timeout=5)
                waiter.cancel()
            else:
                await asyncio.wait({task})
        return result

    monkeypatch.setattr(RunRepository, "get_by_id", read)
    monkeypatch.setattr(RunRepository, "lock_row", lock_row)
    return tasks


# ============================================================================
# Each change decides on the state under the lock
# ============================================================================

_SCHEDULE = {"scheduled_for": "2099-01-01T10:00:00Z"}
_REQUESTS: dict[str, tuple[str, str, dict[str, Any] | None]] = {
    "start": ("POST", "start", None),
    "schedule": ("POST", "schedule", _SCHEDULE),
    "pause": ("POST", "pause", None),
    "resume": ("POST", "resume", None),
    "end": ("POST", "end", None),
    "update": ("PUT", "", {"name": "Neuer Name"}),
    "delete": ("DELETE", "", None),
}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "before,first,second,state,first_status,second_status",
    [
        (["start", "pause"], "resume", "end", RunState.ENDED, 200, 200),
        (["start"], "pause", "end", RunState.ENDED, 200, 200),
        (["start"], "end", "pause", RunState.ENDED, 200, 422),
        (["start", "pause"], "end", "resume", RunState.ENDED, 200, 422),
        ([], "start", "update", RunState.ACTIVE, 200, 422),
        ([], "start", "schedule", RunState.ACTIVE, 200, 422),
        ([], "start", "delete", RunState.ACTIVE, 200, 422),
        ([], "schedule", "start", RunState.ACTIVE, 200, 200),
        ([], "update", "start", RunState.ACTIVE, 200, 200),
        ([], "delete", "start", RunState.CONFIGURED, 204, 404),
    ],
)
async def test_the_second_change_sees_the_state_that_the_first_one_left(
    concurrent_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    before: list[str],
    first: str,
    second: str,
    state: RunState,
    first_status: int,
    second_status: int,
):
    """The second request comes in right after the first one has read the run."""
    env = await _env(db_session, "lock-order")
    run_id = await _create_run(concurrent_client, env)
    for action in before:
        await _act(concurrent_client, env, run_id, action)

    async def send(action: str) -> Response:
        method, path, body = _REQUESTS[action]
        return await concurrent_client.request(method, env.url(run_id, path), headers=env.headers, json=body)

    others = _other_side_after_the_first_read(monkeypatch, lambda: send(second))
    first_response = await send(first)
    (second_response,) = await asyncio.gather(*others)

    assert first_response.status_code == first_status, first_response.text
    assert second_response.status_code == second_status, second_response.text
    run = await _run(db_session, run_id)
    assert run.state == state
    assert run.is_deleted is (first == "delete")
    assert (run.ended_at is not None) is (state == RunState.ENDED)
    if "start" in (first, second) and state == RunState.ACTIVE:
        assert run.started_at is not None
    assert run.name == ("Neuer Name" if first == "update" else "Sperr-Lauf")


@pytest.mark.asyncio
async def test_two_updates_keep_both_changes(
    concurrent_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
):
    """A new time and new settings at once: the update of the time writes no settings it read before the other."""
    env = await _env(db_session, "lock-updates")
    run_id = await _create_run(concurrent_client, env)

    async def send(body: dict[str, Any]) -> Response:
        return await concurrent_client.put(env.url(run_id), headers=env.headers, json=body)

    others = _other_side_after_the_first_read(monkeypatch, lambda: send({"settings": {"a": 1}}))
    first = await send(_SCHEDULE)
    (second,) = await asyncio.gather(*others)

    assert (first.status_code, second.status_code) == (200, 200), (first.text, second.text)
    run = await _run(db_session, run_id)
    assert run.state == RunState.SCHEDULED
    assert run.settings == {"a": 1}


# ============================================================================
# A join and an answer do not wait for the automatic start
# ============================================================================


class _AutoStartHold:
    """What happened while the automatic start held its lock."""

    def __init__(self) -> None:
        self.fired = False
        self.outcome: Any = None
        self.lock_held_after: bool | None = None


def _hold_the_automatic_start(
    monkeypatch: pytest.MonkeyPatch,
    test_engine: AsyncEngine,
    run_id: str,
    other: Callable[[], Awaitable[Any]],
) -> _AutoStartHold:
    """Run ``other`` inside the automatic start, right after its locking statement returned.

    The automatic start opens its sessions from ``run_start.async_session_maker``. Its first
    statement with ``SKIP LOCKED`` locks the run row; ``other`` runs to its end before that
    statement returns to the automatic start. Then a third connection asks for the row lock of the
    run with ``NOWAIT``, to show that the automatic start still held its lock.
    """
    hold = _AutoStartHold()

    class _HeldSession(AsyncSession):
        async def execute(self, statement: Any, *args: Any, **kwargs: Any) -> Any:
            result = await super().execute(statement, *args, **kwargs)
            for_update = getattr(statement, "_for_update_arg", None)
            if not hold.fired and for_update is not None and for_update.skip_locked:
                hold.fired = True
                try:
                    hold.outcome = await other()
                except Exception as error:  # the join or the answer waited and timed out
                    hold.outcome = error
                hold.lock_held_after = await _row_lock_is_held(test_engine, run_id)
            return result

    monkeypatch.setattr(
        run_start,
        "async_session_maker",
        async_sessionmaker(bind=test_engine, class_=_HeldSession, expire_on_commit=False),
    )
    return hold


async def _row_lock_is_held(test_engine: AsyncEngine, run_id: str) -> bool:
    """Whether another transaction holds a lock on the run row that excludes ``lock_row``."""
    async with AsyncSession(test_engine) as probe:
        try:
            await probe.execute(select(Run.id).where(Run.id == run_id).with_for_update(key_share=True, nowait=True))
        except DBAPIError:
            return True
        finally:
            await probe.rollback()
    return False


@pytest.fixture
async def impatient_engine(test_engine: AsyncEngine) -> AsyncGenerator[AsyncEngine, None]:
    """An engine on the test database whose connections wait ``LOCK_TIMEOUT`` at most for a row lock."""
    engine = create_async_engine(
        test_engine.url,
        poolclass=NullPool,
        connect_args={"server_settings": {"lock_timeout": LOCK_TIMEOUT}},
    )
    yield engine
    await engine.dispose()


async def _started_run_with_a_team(
    client: AsyncClient, env: _Env, scheduled_for: datetime
) -> tuple[str, str, dict[str, Any]]:
    """A run planned for ``scheduled_for``, started by hand, with one guest team. Returns run id, join code, join."""
    run_id = await _create_run(client, env, scheduled_for)
    await _act(client, env, run_id, "start")
    join_code = (await client.get(env.url(run_id), headers=env.headers)).json()["join_code"]
    joined = await client.post(
        f"/api/join/{join_code}", json={"mode": "create", "display_name": "Gast 1", "team_name": "Team 1"}
    )
    assert joined.status_code == 201, joined.text
    client.cookies.clear()
    return run_id, join_code, joined.json()


@pytest.mark.asyncio
async def test_a_guest_join_does_not_wait_for_the_automatic_start(
    concurrent_client: AsyncClient,
    db_session: AsyncSession,
    test_engine: AsyncEngine,
    impatient_engine: AsyncEngine,
    monkeypatch: pytest.MonkeyPatch,
):
    """A guest join completes while the automatic start holds the row lock of the same run.

    The automatic start listed the run as due, and a manual start came first. The automatic start
    then locks the run row, reads ``active`` and passes the run. While it holds the lock, a guest
    creates a team in the run: the insert of the team points to the run and must not wait.
    """
    env = await _env(db_session, "lock-auto-join")
    scheduled_for = datetime.now(UTC) + timedelta(minutes=30)
    run_id, join_code, _ = await _started_run_with_a_team(concurrent_client, env, scheduled_for)

    impatient = async_sessionmaker(bind=impatient_engine, class_=AsyncSession, expire_on_commit=False)

    async def impatient_db() -> AsyncGenerator[AsyncSession, None]:
        async with impatient() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    async def join() -> Response:
        previous = app.dependency_overrides.get(get_db)
        app.dependency_overrides[get_db] = impatient_db
        try:
            return await concurrent_client.post(
                f"/api/join/{join_code}", json={"mode": "create", "display_name": "Gast 2", "team_name": "Team 2"}
            )
        finally:
            if previous is not None:
                app.dependency_overrides[get_db] = previous
            concurrent_client.cookies.clear()

    hold = _hold_the_automatic_start(monkeypatch, test_engine, run_id, join)
    outcome = await run_start._start_one(UUID(run_id), scheduled_for + timedelta(seconds=10))

    assert hold.fired
    assert isinstance(hold.outcome, Response), hold.outcome
    assert hold.outcome.status_code == 201, hold.outcome.text
    assert hold.lock_held_after is True
    assert outcome == "not_due"


@pytest.mark.asyncio
async def test_an_answer_does_not_wait_for_the_automatic_start(
    concurrent_client: AsyncClient,
    db_session: AsyncSession,
    test_engine: AsyncEngine,
    impatient_engine: AsyncEngine,
    monkeypatch: pytest.MonkeyPatch,
):
    """The insert of an answer completes while the automatic start holds the row lock of the same run.

    The run is as in the join test. The answer is written as its row, in its own transaction: the
    answer route takes the shared lock of the run first (``RunRepository.share_row``), which waits
    for every holder of the update lock by design (the lock inventory of
    ``services/team_dissolution.py``). The row points to the run and must not wait.
    """
    env = await _env(db_session, "lock-auto-answer")
    scheduled_for = datetime.now(UTC) + timedelta(minutes=30)
    run_id, _, joined = await _started_run_with_a_team(concurrent_client, env, scheduled_for)
    run_challenge_id = (
        await db_session.execute(select(RunChallenge.id).where(RunChallenge.run_id == run_id))
    ).scalar_one()

    async def answer() -> UUID:
        async with AsyncSession(impatient_engine, expire_on_commit=False) as session:
            submission = Submission(
                organization_id=env.org.id,
                run_id=UUID(run_id),
                team_id=UUID(joined["team_id"]),
                run_challenge_id=run_challenge_id,
                content={"text": "Antwort"},
            )
            session.add(submission)
            await session.commit()
            return submission.id

    hold = _hold_the_automatic_start(monkeypatch, test_engine, run_id, answer)
    outcome = await run_start._start_one(UUID(run_id), scheduled_for + timedelta(seconds=10))

    assert hold.fired
    assert not isinstance(hold.outcome, Exception), hold.outcome
    assert hold.lock_held_after is True
    assert outcome == "not_due"
    stored = (await db_session.execute(select(Submission.id).where(Submission.run_id == run_id))).scalars().all()
    assert [str(submission_id) for submission_id in stored] == [str(hold.outcome)]
