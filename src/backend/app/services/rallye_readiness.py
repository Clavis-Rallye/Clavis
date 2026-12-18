"""
What a rallye needs before it is published or a run of it starts.

A team that arrives at a station without a task has nothing to do there, so each
station needs at least one. The publish route (``routers/rallyes.py``) and the start
of a run (``services/run_start.py``) both ask here, so the rule is written once.
"""

from uuid import UUID

from sqlalchemy import exists, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.challenge import Challenge
from app.models.rallye import Rallye
from app.models.rallye_station import RallyeStation
from app.models.rallye_station_challenge import RallyeStationChallenge
from app.models.station import Station

# Stable error codes, the clients word the message by them.
NO_STATIONS = "RALLYE_HAS_NO_STATIONS"
STATION_WITHOUT_CHALLENGE = "RALLYE_STATION_WITHOUT_CHALLENGE"


class StationsWithoutChallengeError(ValueError):
    """A run cannot start because stations of its rallye have no task."""

    def __init__(self, station_ids: list[UUID]) -> None:
        super().__init__("The rallye has stations without a challenge")
        self.station_ids = station_ids


async def stations_without_challenge(session: AsyncSession, rallye_id: UUID, organization_id: UUID) -> list[UUID]:
    """
    The library stations of the rallye that have no task, in route order.

    Archived stations do not count, and an archived challenge is no task. An archived
    or unknown rallye gives an empty list, so the caller reports that case itself.
    """
    has_task = exists(
        select(RallyeStationChallenge.id)
        .join(Challenge, Challenge.id == RallyeStationChallenge.challenge_id)
        .where(RallyeStationChallenge.organization_id == organization_id)
        .where(RallyeStationChallenge.rallye_station_id == RallyeStation.id)
        .where(Challenge.is_deleted == False)  # noqa: E712
    )
    stmt = (
        select(Station.id)
        .join(RallyeStation, RallyeStation.station_id == Station.id)
        .join(Rallye, Rallye.id == RallyeStation.rallye_id)
        .where(RallyeStation.organization_id == organization_id)
        .where(RallyeStation.rallye_id == rallye_id)
        .where(Rallye.is_deleted == False)  # noqa: E712
        .where(Station.is_deleted == False)  # noqa: E712
        .where(~has_task)
        .order_by(RallyeStation.sort_order.asc())
    )
    return list((await session.scalars(stmt)).all())
