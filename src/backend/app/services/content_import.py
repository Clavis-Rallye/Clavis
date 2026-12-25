"""
Creating a rallye, a station or a task from a content file.

Two steps. The plan reads ``content.json`` and checks every field with the request schemas, the write
filter and the limits of the normal routes. It builds the new rows and the new object keys, and it writes
nothing. The import then cleans and stores the images one at a time, adds the rows and commits once. When
anything fails on that way, the transaction is rolled back and every object of the request is deleted.
A cancelled request does not stop a write or the cleanup half way.
"""

from __future__ import annotations

import asyncio
import io
import re
from collections.abc import Awaitable, Callable, Iterable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import IO, Any
from uuid import UUID, uuid4

import anyio
import structlog
from fastapi import HTTPException, status
from pydantic import BaseModel, ValidationError
from sqlalchemy import select
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool
from uuid_utils import uuid7

from app.config import settings
from app.exceptions import CodedHTTPException
from app.models.challenge import Challenge
from app.models.rallye import Rallye
from app.models.rallye_station import RallyeStation
from app.models.rallye_station_challenge import RallyeStationChallenge
from app.models.station import Station
from app.routers.schemas import ChallengeCreateRequest, RallyeCreateRequest, StationCreateRequest
from app.schemas.content_transfer import (
    ContentChallenge,
    ContentDocument,
    ContentKind,
    ContentPreview,
    ContentRallye,
    ContentStation,
    Texts,
    check_scoring_rules,
)
from app.services.content_archive import ContentFile, invalid, too_large, unused_entry
from app.services.image_variants import clean_image_upload, image_content_type
from app.services.richtext import (
    REFERENCE_ANSWER_MAX_LENGTH,
    RICH_TEXT_MAX_LENGTH,
    TIPS_HEADER_MAX_LENGTH,
    RichTextTooLongError,
    RichTextTooNestedError,
    image_sources,
    map_image_sources,
    media_prefix_for,
    sanitize_html,
    sanitize_optional_html,
)
from app.services.scoring_rules import prune_scoring_rules
from app.storage import STATION_IMAGE_SEGMENT, delete_file, get_minio_client

logger = structlog.get_logger("app")

# Each station and task gets its own copy of an image. So a small file that shows one image in many tasks
# would fill the store. All copies together may take this many times the unpacked limit.
_MAX_COPIES_FACTOR = 4

_MB = 1024 * 1024
# The cleaned texts of one file may have this many characters for each character of the limit of content.json.
_BUDGET_FACTOR = 2
_LANGUAGE_CODE = re.compile(r"[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8}){0,3}")
# The types that the upload of a title image and of an inline image accept.
_TITLE_IMAGE_TYPES = frozenset({"image/png", "image/jpeg", "image/webp"})
_INLINE_IMAGE_TYPES = _TITLE_IMAGE_TYPES | {"image/gif"}


@dataclass
class _Copy:
    """One object to store for an image of the file."""

    key: str
    allowed_types: frozenset[str]


@dataclass
class ImportPlan:
    """What an import creates. The rows are not in a session yet, and no object is stored."""

    kind: ContentKind
    id: UUID
    title: Texts
    contents: list[Rallye | Station | Challenge] = field(default_factory=list)
    station_links: list[RallyeStation] = field(default_factory=list)
    task_links: list[RallyeStationChallenge] = field(default_factory=list)
    # The path of each image that a text or a title image shows, with its copies.
    images: dict[str, list[_Copy]] = field(default_factory=dict)
    languages: set[str] = field(default_factory=set)
    stations: int = 0
    challenges: int = 0

    @property
    def counts(self) -> dict[str, int]:
        return {"stations": self.stations, "challenges": self.challenges, "images": len(self.images)}


def _new_id() -> UUID:
    # The ids of the models are time-ordered. They are set here because the object keys need them.
    return UUID(str(uuid7()))


@contextmanager
def _at(*path: Any) -> Iterator[None]:
    """Turn a refusal of a request schema or of the write filter into the refusal of the file, with the place."""
    try:
        yield
    except ValidationError as error:
        first = error.errors(include_url=False, include_input=False, include_context=False)[0]
        raise invalid(first["msg"][:200], *path, *first["loc"]) from None
    except (RichTextTooLongError, RichTextTooNestedError) as error:
        raise invalid(error.detail()["msg"], *path, *error.loc) from None


def _request[T: BaseModel](schema: type[T], path: tuple[Any, ...], **values: Any) -> T:
    with _at(*path):
        return schema(**values)


class _Planner:
    def __init__(self, image_names: frozenset[str], org_id: UUID, org_slug: str, user_id: UUID) -> None:
        self._names = image_names
        self._org_id = org_id
        self._user_id = user_id
        self._prefix = media_prefix_for(org_slug)
        self._plan: ImportPlan
        # The cleaner can make a text far longer than it was, and the plan keeps every cleaned text. So the
        # sum of them has a budget, in characters, that grows with the limit of the file and not with its texts.
        self._limit = _BUDGET_FACTOR * settings.content_transfer.max_json_mb * _MB
        self._budget = self._limit

    def plan(self, document: ContentDocument) -> ImportPlan:
        if document.rallye is not None:
            self._plan = ImportPlan(kind="rallye", id=_new_id(), title=document.rallye.title)
            self._rallye(document.rallye, self._plan.id)
        elif document.station is not None:
            self._plan = ImportPlan(kind="station", id=_new_id(), title=document.station.title)
            if document.station.challenges:
                raise invalid("A station alone holds no tasks", "station", "challenges")
            self._station(document.station, self._plan.id, ("station",))
        else:
            assert document.challenge is not None  # the schema holds exactly one object
            self._plan = ImportPlan(kind="challenge", id=_new_id(), title=document.challenge.title)
            self._challenge(document.challenge, self._plan.id, ("challenge",))
        return self._plan

    # Texts and images

    def _languages(self, texts: Mapping[str, str], *path: Any) -> None:
        for code in texts:
            if not _LANGUAGE_CODE.fullmatch(code):
                raise invalid("A key of a text is no language code", *path, code)
        self._plan.languages.update(texts)

    def _source(self, owner: dict[str, str]) -> Callable[[str], str | None]:
        """The new address of an image source. ``owner`` collects the keys of one station, task or rallye."""

        def address(src: str) -> str | None:
            if src not in self._names:
                return None
            if src not in owner:
                owner[src] = f"{self._org_id}/media/{uuid7()}_{src.removeprefix('images/')}"
            return self._prefix + owner[src]

        return address

    def _spend(self, text: str | None) -> None:
        """Take a cleaned text from the budget. It is called for each text, so the plan stops at the first overrun."""
        self._budget -= len(text or "")
        if self._budget < 0:
            raise too_large(f"The texts of the file are longer than {self._limit} characters after the cleaning")

    def _cleaned(self, texts: Mapping[str, str], owner: dict[str, str], max_length: int, *loc: str) -> dict[str, str]:
        """Each language of a text, with its image sources mapped and then cleaned, one language at a time."""
        rewrite = self._source(owner)
        cleaned: dict[str, str] = {}
        for language, text in texts.items():
            path = (*loc, language)
            cleaned[language] = sanitize_html(
                map_image_sources(text, rewrite, loc=path), self._prefix, max_length=max_length, loc=path
            )
            self._spend(cleaned[language])
        return cleaned

    def _keep_shown(self, owner: dict[str, str], texts: Iterable[str | None]) -> None:
        """Plan a copy for each image that the final texts still show."""
        shown = {src for text in texts for src in image_sources(text)}
        for name, key in owner.items():
            if self._prefix + key in shown:
                self._plan.images.setdefault(name, []).append(_Copy(key, _INLINE_IMAGE_TYPES))

    # The three kinds of content

    def _rallye(self, content: ContentRallye, rallye_id: UUID) -> None:
        self._languages(content.title, "rallye", "title")
        self._languages(content.description, "rallye", "description")
        body = _request(RallyeCreateRequest, ("rallye",), title=content.title, description=content.description)
        owner: dict[str, str] = {}
        with _at("rallye"):
            description = self._cleaned(body.description, owner, RICH_TEXT_MAX_LENGTH, "description")
        self._keep_shown(owner, description.values())
        self._plan.contents.append(
            Rallye(
                id=rallye_id,
                organization_id=self._org_id,
                title=body.title,
                description=description,
                is_published=False,
                created_by_user_id=self._user_id,
            )
        )

        for index, station in enumerate(content.stations):
            station_id, link_id = _new_id(), _new_id()
            path = ("rallye", "stations", index)
            self._station(station, station_id, path)
            self._plan.station_links.append(
                RallyeStation(
                    id=link_id,
                    organization_id=self._org_id,
                    rallye_id=rallye_id,
                    station_id=station_id,
                    sort_order=index,
                )
            )
            for position, task in enumerate(station.challenges):
                challenge_id = _new_id()
                self._challenge(task, challenge_id, (*path, "challenges", position))
                self._plan.task_links.append(
                    RallyeStationChallenge(
                        id=_new_id(),
                        organization_id=self._org_id,
                        rallye_station_id=link_id,
                        challenge_id=challenge_id,
                        sort_order=position,
                    )
                )

    def _station(self, content: ContentStation, station_id: UUID, path: tuple[Any, ...]) -> None:
        self._languages(content.title, *path, "title")
        self._languages(content.description, *path, "description")
        if content.tips is not None:
            self._languages(content.tips.header, *path, "tips", "header")
            for number, link in enumerate(content.tips.links):
                self._languages(link.label, *path, "tips", "links", number, "label")
        body = _request(
            StationCreateRequest,
            path,
            title=content.title,
            description=content.description,
            address=content.address,
            location_lat=content.location_lat,
            location_lng=content.location_lng,
            tips=content.tips.model_dump() if content.tips is not None else None,
        )

        owner: dict[str, str] = {}
        with _at(*path):
            description = self._cleaned(body.description, owner, RICH_TEXT_MAX_LENGTH, "description")
            tips = body.tips.model_dump() if body.tips is not None else None
            if tips is not None:
                tips["header"] = self._cleaned(tips["header"], owner, TIPS_HEADER_MAX_LENGTH, "tips", "header")
        self._keep_shown(owner, [*description.values(), *(tips["header"].values() if tips else [])])

        title_image_key = None
        if content.title_image is not None:
            if content.title_image not in self._names:
                raise invalid("The title image is not in the file", *path, "title_image")
            name = content.title_image.removeprefix("images/")
            title_image_key = f"{self._org_id}/{STATION_IMAGE_SEGMENT}/{station_id}/{uuid4().hex[:8]}_{name}"
            self._plan.images.setdefault(content.title_image, []).append(_Copy(title_image_key, _TITLE_IMAGE_TYPES))

        self._plan.stations += 1
        self._plan.contents.append(
            Station(
                id=station_id,
                organization_id=self._org_id,
                title=body.title,
                description=description,
                address=body.address,
                location_lat=body.location_lat,
                location_lng=body.location_lng,
                tips=tips,
                title_image_key=title_image_key,
                created_by_user_id=self._user_id,
            )
        )

    def _challenge(self, content: ContentChallenge, challenge_id: UUID, path: tuple[Any, ...]) -> None:
        self._languages(content.title, *path, "title")
        self._languages(content.instructions, *path, "instructions")
        # The fields go one by one. A recursive dump would copy every object of the scoring rules.
        body = _request(
            ChallengeCreateRequest,
            path,
            challenge_type=content.challenge_type,
            title=content.title,
            instructions=content.instructions,
            scoring_rules=content.scoring_rules,
            time_estimate_minutes=content.time_estimate_minutes,
            suggested_solution=content.suggested_solution,
        )
        scoring_rules = prune_scoring_rules(body.challenge_type, body.scoring_rules)
        with _at(*path, "scoring_rules"):
            try:
                check_scoring_rules(body.challenge_type, scoring_rules)
            except HTTPException as refusal:
                raise invalid(str(refusal.detail), *path, "scoring_rules") from None

        owner: dict[str, str] = {}
        with _at(*path):
            instructions = self._cleaned(body.instructions, owner, RICH_TEXT_MAX_LENGTH, "instructions")
            solution = body.suggested_solution
            if solution is not None:
                solution = map_image_sources(solution, self._source(owner), loc=("suggested_solution",))
            solution = sanitize_optional_html(
                solution, self._prefix, max_length=REFERENCE_ANSWER_MAX_LENGTH, loc=("suggested_solution",)
            )
            self._spend(solution)
        self._keep_shown(owner, [*instructions.values(), solution])

        self._plan.challenges += 1
        self._plan.contents.append(
            Challenge(
                id=challenge_id,
                organization_id=self._org_id,
                challenge_type=body.challenge_type,
                title=body.title,
                instructions=instructions,
                scoring_rules=scoring_rules,
                time_estimate_minutes=body.time_estimate_minutes,
                suggested_solution=solution,
                created_by_user_id=self._user_id,
            )
        )


def _open_and_plan(file: IO[bytes], org_id: UUID, org_slug: str, user_id: UUID) -> tuple[ContentFile, ImportPlan]:
    content_file = ContentFile(file)
    planner = _Planner(content_file.image_names, org_id, org_slug, user_id)
    plan = planner.plan(content_file.read_document())
    # An entry that is never read is never checked, so the file is refused.
    unused = content_file.image_names - plan.images.keys()
    if unused:
        raise unused_entry(min(unused))
    return content_file, plan


def _unusable_image(name: str) -> CodedHTTPException:
    return CodedHTTPException(
        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
        detail="An image of the file cannot be used",
        error_code="CONTENT_FILE_IMAGE",
        extra={"image": name},
    )


async def _clean(name: str, data: bytes, copies: list[_Copy]) -> tuple[bytes, str]:
    """The image as an upload would store it, with the type that the image library finds."""
    # The type is checked before the decode, so no other format reaches its decoder.
    found = await run_in_threadpool(image_content_type, data)
    if found is None or any(found not in copy.allowed_types for copy in copies):
        raise _unusable_image(name)
    try:
        cleaned, _thumb, _display = await clean_image_upload(data)
    except CodedHTTPException:
        raise _unusable_image(name) from None
    content_type = await run_in_threadpool(image_content_type, cleaned)
    if content_type is None:
        raise _unusable_image(name)
    return cleaned, content_type


def _put(key: str, data: bytes, content_type: str) -> None:
    get_minio_client().put_object(
        bucket_name=settings.storage.bucket,
        object_name=key,
        data=io.BytesIO(data),
        length=len(data),
        content_type=content_type,
    )


async def _to_end(work: Awaitable[object]) -> None:
    """Wait until the work has ended, also when the task is cancelled, even twice. The cancel is raised then.

    A cancel does not stop a worker thread. Without this wait, the cleanup could delete an object before the
    thread has written it.
    """
    running = asyncio.ensure_future(work)
    cancel: asyncio.CancelledError | None = None
    # The shield stops the repeated cancel of an anyio scope. A cancel of the task itself still arrives.
    with anyio.CancelScope(shield=True):
        while not running.done():
            try:
                await asyncio.wait([running])
            except asyncio.CancelledError as error:
                cancel = error
    if cancel is not None:
        if not running.cancelled() and (failure := running.exception()) is not None:
            logger.error("content_import_work_failed_on_cancel", exc_info=failure)
        raise cancel
    running.result()


async def _images(content_file: ContentFile, plan: ImportPlan, stored: list[str] | None) -> None:
    """Check each image of the plan, one at a time. With ``stored``, store its copies and note their keys there."""
    limit_mb = _MAX_COPIES_FACTOR * settings.content_transfer.max_unpacked_mb
    total = 0
    for name, copies in plan.images.items():
        data = await run_in_threadpool(content_file.read_image, name)
        data, content_type = await _clean(name, data, copies)
        total += len(data) * len(copies)
        if total > limit_mb * _MB:
            raise too_large(f"The copies of the images are larger than {limit_mb} MB")
        if stored is None:
            continue
        for copy in copies:
            # Noted before the write, so that a write that fails half way is cleaned up too.
            stored.append(copy.key)
            await _to_end(run_in_threadpool(_put, copy.key, data, content_type))


def _delete_objects(keys: list[str]) -> None:
    for key in keys:
        try:
            delete_file(key)
        except Exception:
            # The sweep of unused content images takes what stays. The first error must reach the caller.
            logger.exception("content_import_cleanup_failed", object_key=key)


async def _roll_back(db: AsyncSession) -> None:
    try:
        await db.rollback()
    except Exception:
        logger.exception("content_import_rollback_failed")


async def _clean_up(db: AsyncSession, keys: list[str]) -> None:
    await _roll_back(db)
    await run_in_threadpool(_delete_objects, keys)


_MODELS: dict[ContentKind, type[Rallye | Station | Challenge]] = {
    "rallye": Rallye,
    "station": Station,
    "challenge": Challenge,
}


async def _is_committed(db: AsyncSession, plan: ImportPlan) -> bool:
    """Whether the new content is in the database, asked in a session of its own."""
    model = _MODELS[plan.kind]
    async with AsyncSession(bind=db.bind) as fresh:
        return await fresh.scalar(select(model.id).where(model.id == plan.id)) is not None


async def _commit(db: AsyncSession, plan: ImportPlan, keys: list[str]) -> None:
    """Commit the import. After an error, delete its images only when the content is surely not there.

    An error of the commit does not prove that nothing was committed: the database can commit and the
    answer get lost. Then the content stays and needs its images, and the import has succeeded.
    """
    try:
        await db.commit()
    except Exception as error:
        await _roll_back(db)
        try:
            committed = await _is_committed(db, plan)
        except Exception:
            logger.exception("content_import_commit_unknown", content_id=str(plan.id))
            raise error from None
        if committed:
            logger.warning("content_import_commit_answer_lost", content_id=str(plan.id), exc_info=error)
            return
        if isinstance(error, DBAPIError) and error.connection_invalidated:
            # The database may still be at the commit. The sweep of unused content images takes
            # the images when it was not.
            logger.warning("content_import_commit_unknown", content_id=str(plan.id))
            raise
        await run_in_threadpool(_delete_objects, keys)
        raise


async def preview_content(
    file: IO[bytes], org_id: UUID, org_slug: str, enabled_languages: list[str], user_id: UUID
) -> ContentPreview:
    """Read and check the whole file, and tell what an import would create. Writes nothing."""
    content_file, plan = await run_in_threadpool(_open_and_plan, file, org_id, org_slug, user_id)
    await _images(content_file, plan, None)
    languages = sorted(plan.languages)
    return ContentPreview(
        kind=plan.kind,
        title=plan.title,
        languages=languages,
        languages_not_enabled=[code for code in languages if code not in enabled_languages],
        **plan.counts,
    )


async def import_content(db: AsyncSession, file: IO[bytes], org_id: UUID, org_slug: str, user_id: UUID) -> ImportPlan:
    """Create the content of a file in an organization and commit. Either everything exists afterwards or nothing."""
    content_file, plan = await run_in_threadpool(_open_and_plan, file, org_id, org_slug, user_id)
    stored: list[str] = []
    try:
        await _images(content_file, plan, stored)
        # Contents first, then the links that point to them.
        for rows in (plan.contents, plan.station_links, plan.task_links):
            db.add_all(rows)
            await db.flush()
    except BaseException:
        # Also a cancelled request cleans up.
        await _to_end(_clean_up(db, stored))
        raise
    # A cancel waits for the commit too. Else nobody would know how it ended.
    await _to_end(_commit(db, plan, stored))
    return plan
