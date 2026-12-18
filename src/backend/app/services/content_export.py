"""
The content file of a rallye, a station or a task.

Two steps. The loaders read the content of one organization into the schema of ``content.json``, field by
field. ``write_archive`` then reads the images from the store, puts their paths into the texts and writes the
ZIP. The second step needs no database, and it blocks, so the caller runs it in the threadpool.

In a document from a loader, the texts still carry the addresses of the application, and ``title_image``
carries the object key. ``write_archive`` replaces both.
"""

from __future__ import annotations

import re
import unicodedata
import zipfile
from dataclasses import dataclass
from tempfile import SpooledTemporaryFile
from typing import IO, Any
from urllib.parse import unquote
from uuid import UUID

from fastapi import HTTPException, status
from minio.error import S3Error
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.exceptions import CodedHTTPException
from app.models.challenge import Challenge
from app.models.station import Station
from app.repositories.challenge import ChallengeRepository
from app.repositories.rallye import RallyeRepository
from app.repositories.rallye_station import RallyeStationRepository
from app.repositories.rallye_station_challenge import RallyeStationChallengeRepository
from app.repositories.station import StationRepository
from app.schemas.content_transfer import (
    CONTENT_FORMAT,
    CONTENT_JSON,
    CONTENT_VERSION,
    MAX_JSON_VALUES,
    MAX_LANGUAGES_PER_TEXT,
    MAX_LINKS_PER_STATION,
    MAX_STATIONS_PER_RALLYE,
    MAX_TASKS_PER_STATION,
    ContentChallenge,
    ContentDocument,
    ContentKind,
    ContentRallye,
    ContentStation,
    ContentTipLink,
    ContentTips,
    Texts,
    check_scoring_rules,
)
from app.services.content_archive import holds_too_many_values
from app.services.image_variants import bare_content_type
from app.services.richtext import media_prefix_for, rewrite_image_sources
from app.services.scoring_rules import prune_scoring_rules
from app.storage import STATION_IMAGE_SEGMENT, get_minio_client

CHUNK_SIZE = 64 * 1024
# A file above this size leaves the memory for the disk while it is written.
_SPOOL_MAX_BYTES = 8 * 1024 * 1024
_MB = 1024 * 1024

# The image types that the upload routes store.
_IMAGE_EXTENSIONS = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif"}
# The parts of the store with content images, below the id of the organization. Nothing else is ever read.
_CONTENT_SEGMENTS = ("media", STATION_IMAGE_SEGMENT)
_MAX_KEY_BYTES = 1024

_MAX_FILE_NAME_LENGTH = 80
_GERMAN_LETTERS = str.maketrans({"ä": "ae", "ö": "oe", "ü": "ue", "ß": "ss"})


def _too_large(what: str) -> CodedHTTPException:
    return CodedHTTPException(
        status_code=status.HTTP_413_CONTENT_TOO_LARGE,
        detail=f"The content file is too large: {what}",
        error_code="CONTENT_TRANSFER_TOO_LARGE",
    )


def _invalid(what: str) -> CodedHTTPException:
    return CodedHTTPException(
        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
        detail=f"The content cannot be exported: {what}",
        error_code="CONTENT_TRANSFER_INVALID",
    )


# From the database to the schema


def _texts(value: Any) -> Texts:
    if not isinstance(value, dict):
        return {}
    texts = {language: text for language, text in value.items() if isinstance(text, str)}
    if len(texts) > MAX_LANGUAGES_PER_TEXT:
        raise _too_large(f"a text in more than {MAX_LANGUAGES_PER_TEXT} languages")
    return texts


def _tips(value: dict[str, Any] | None) -> ContentTips | None:
    if not value:
        return None
    links = [
        ContentTipLink(label=_texts(link.get("label")), url=link["url"])
        for link in value.get("links") or []
        if isinstance(link, dict) and isinstance(link.get("url"), str)
    ]
    if len(links) > MAX_LINKS_PER_STATION:
        raise _too_large(f"a station with more than {MAX_LINKS_PER_STATION} links")
    return ContentTips(header=_texts(value.get("header")), links=links)


def _challenge_content(challenge: Challenge) -> ContentChallenge:
    # Only the rules that mean something for the type, so no other stored key goes out.
    scoring_rules = prune_scoring_rules(challenge.challenge_type, dict(challenge.scoring_rules or {}))
    try:
        check_scoring_rules(challenge.challenge_type, scoring_rules)
    except (ValidationError, HTTPException):
        # The editor routes let some of these values through, and the import refuses them.
        raise _invalid("a task has scoring rules that are not valid") from None
    return ContentChallenge(
        challenge_type=challenge.challenge_type,
        title=_texts(challenge.title),
        instructions=_texts(challenge.instructions),
        scoring_rules=scoring_rules,
        time_estimate_minutes=challenge.time_estimate_minutes,
        suggested_solution=challenge.suggested_solution,
    )


def _station_content(station: Station, challenges: list[ContentChallenge]) -> ContentStation:
    return ContentStation(
        title=_texts(station.title),
        description=_texts(station.description),
        address=station.address,
        location_lat=station.location_lat,
        location_lng=station.location_lng,
        tips=_tips(station.tips),
        title_image=station.title_image_key,
        challenges=challenges,
    )


def _document(kind: ContentKind, **content: Any) -> ContentDocument:
    return ContentDocument(format=CONTENT_FORMAT, version=CONTENT_VERSION, kind=kind, **content)


async def load_rallye(db: AsyncSession, org_id: UUID, rallye_id: UUID) -> ContentDocument | None:
    """The rallye with its stations and their tasks in their order. None when the organization has no such rallye."""
    rallye = await RallyeRepository(db, organization_id=org_id).get_by_id(rallye_id)
    if rallye is None:
        return None
    challenge_links = RallyeStationChallengeRepository(db, organization_id=org_id)
    stations = []
    station_links = await RallyeStationRepository(db, organization_id=org_id).list_by_rallye(rallye_id)
    if len(station_links) > MAX_STATIONS_PER_RALLYE:
        raise _too_large(f"more than {MAX_STATIONS_PER_RALLYE} stations")
    for link in station_links:
        tasks = await challenge_links.list_by_rallye_station(link.id)
        if len(tasks) > MAX_TASKS_PER_STATION:
            raise _too_large(f"a station with more than {MAX_TASKS_PER_STATION} tasks")
        challenges = [_challenge_content(task.challenge) for task in tasks]
        stations.append(_station_content(link.station, challenges))
    content = ContentRallye(title=_texts(rallye.title), description=_texts(rallye.description), stations=stations)
    return _document("rallye", rallye=content)


async def load_station(db: AsyncSession, org_id: UUID, station_id: UUID) -> ContentDocument | None:
    """One library station. None when the organization has no such station."""
    station = await StationRepository(db, organization_id=org_id).get_by_id(station_id)
    if station is None:
        return None
    return _document("station", station=_station_content(station, []))


async def load_challenge(db: AsyncSession, org_id: UUID, challenge_id: UUID) -> ContentDocument | None:
    """One library task. None when the organization has no such task."""
    challenge = await ChallengeRepository(db, organization_id=org_id).get_by_id(challenge_id)
    if challenge is None:
        return None
    return _document("challenge", challenge=_challenge_content(challenge))


# The archive


def _entry(name: str, compression: int) -> zipfile.ZipInfo:
    # A ZipInfo of its own keeps the fixed date 1980, so the file tells no time.
    entry = zipfile.ZipInfo(name)
    entry.compress_type = compression
    return entry


class _ImageWriter:
    """Copies each image that the texts show into the archive, once, and answers its path there."""

    def __init__(self, archive: zipfile.ZipFile, file: IO[bytes], org_id: UUID, media_prefix: str) -> None:
        self._archive = archive
        self._file = file
        self._org_id = str(org_id)
        self._media_prefix = media_prefix
        self._paths: dict[str, str | None] = {}
        self.count = 0
        self.bytes = 0

    def path_for_source(self, src: str) -> str | None:
        """The path of the image at an address under the media route of the organization."""
        return self.path_for_key(unquote(src[len(self._media_prefix) :]))

    def path_for_key(self, key: str) -> str | None:
        """The path of the image of an object, or None when the file cannot hold it."""
        if key not in self._paths:
            self._paths[key] = self._copy(key) if self._may_read(key) else None
        return self._paths[key]

    def _may_read(self, key: str) -> bool:
        parts = key.split("/")
        return (
            len(parts) >= 3
            and parts[0] == self._org_id
            and parts[1] in _CONTENT_SEGMENTS
            and not any(part in ("", ".", "..") for part in parts)
            and "\\" not in key
            and key.isprintable()
            and len(key.encode()) <= _MAX_KEY_BYTES
        )

    def _copy(self, key: str) -> str | None:
        try:
            stored = get_minio_client().get_object(bucket_name=settings.storage.bucket, object_name=key)
        except S3Error as error:
            if error.code == "NoSuchKey":
                return None
            raise
        try:
            extension = _IMAGE_EXTENSIONS.get(bare_content_type(stored.headers.get("content-type")))
            if extension is None:
                return None
            limits = settings.content_transfer
            # One entry more than the images: content.json.
            if self.count + 2 > limits.max_files:
                raise _too_large(f"more than {limits.max_files} files")
            self.count += 1
            path = f"images/{self.count:04d}.{extension}"
            # Images are compressed already.
            with self._archive.open(_entry(path, zipfile.ZIP_STORED), "w") as target:
                for chunk in stored.stream(CHUNK_SIZE):
                    self.bytes += len(chunk)
                    if self.bytes > limits.max_unpacked_mb * _MB:
                        raise _too_large(f"more than {limits.max_unpacked_mb} MB unpacked")
                    target.write(chunk)
            # Checked for each image, so that a file far too large is not written to its end.
            if self._file.tell() > limits.max_file_mb * _MB:
                raise _too_large(f"more than {limits.max_file_mb} MB")
            return path
        finally:
            stored.close()
            stored.release_conn()


def _move_images(document: ContentDocument, images: _ImageWriter, media_prefix: str) -> None:
    """Replace every image address and title image key of the document by a path in the archive."""

    def rich(text: str) -> str:
        return rewrite_image_sources(text, media_prefix, images.path_for_source)

    def rich_texts(texts: Texts) -> Texts:
        return {language: rich(text) for language, text in texts.items()}

    def challenge(content: ContentChallenge) -> None:
        content.instructions = rich_texts(content.instructions)
        if content.suggested_solution is not None:
            content.suggested_solution = rich(content.suggested_solution)

    def station(content: ContentStation) -> None:
        if content.title_image is not None:
            content.title_image = images.path_for_key(content.title_image)
        content.description = rich_texts(content.description)
        if content.tips is not None:
            content.tips.header = rich_texts(content.tips.header)
        for task in content.challenges:
            challenge(task)

    if document.rallye is not None:
        document.rallye.description = rich_texts(document.rallye.description)
        for item in document.rallye.stations:
            station(item)
    if document.station is not None:
        station(document.station)
    if document.challenge is not None:
        challenge(document.challenge)


@dataclass
class ContentArchive:
    """A written content file, at its start. The caller closes ``file``."""

    file: IO[bytes]
    size: int
    images: int


def write_archive(document: ContentDocument, org_id: UUID, org_slug: str) -> ContentArchive:
    """Write the ZIP of a document from a loader into a temporary file. Changes the texts of ``document``.

    A file above a limit of ``ContentTransferSettings`` is refused with 413, so the app writes no file that
    it would not read.
    """
    limits = settings.content_transfer
    media_prefix = media_prefix_for(org_slug)
    # It outlives this function: the caller streams it and closes it.
    file = SpooledTemporaryFile(max_size=_SPOOL_MAX_BYTES)  # noqa: SIM115
    try:
        with zipfile.ZipFile(file, "w") as archive:
            images = _ImageWriter(archive, file, org_id, media_prefix)
            _move_images(document, images, media_prefix)
            data = document.to_json().encode("utf-8")
            if len(data) > limits.max_json_mb * _MB:
                raise _too_large(f"{CONTENT_JSON} is more than {limits.max_json_mb} MB")
            if holds_too_many_values(data.decode("utf-8")):
                raise _too_large(f"more than {MAX_JSON_VALUES} values")
            if images.bytes + len(data) > limits.max_unpacked_mb * _MB:
                raise _too_large(f"more than {limits.max_unpacked_mb} MB unpacked")
            archive.writestr(_entry(CONTENT_JSON, zipfile.ZIP_DEFLATED), data)
        size = file.seek(0, 2)
        if size > limits.max_file_mb * _MB:
            raise _too_large(f"more than {limits.max_file_mb} MB")
        file.seek(0)
    except BaseException:
        file.close()
        raise
    return ContentArchive(file=file, size=size, images=images.count)


def _slug(title: str, max_length: int) -> str:
    """The ASCII form of a title for a file name, or an empty text when it has no usable letter."""
    text = unicodedata.normalize("NFC", title).lower().translate(_GERMAN_LETTERS)
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")
    slug = re.sub(r"[^a-z0-9]+", "-", text).strip("-")[:max_length].rstrip("-")
    return slug if re.search("[a-z]", slug) else ""


def archive_file_name(document: ContentDocument, languages: list[str]) -> str:
    """``clavis-<kind>-<title>.zip``, from the title in the first language that gives a usable one."""
    content = document.rallye or document.station or document.challenge
    assert content is not None  # the schema holds exactly one object
    prefix = f"clavis-{document.kind}-"
    room = _MAX_FILE_NAME_LENGTH - len(prefix) - len(".zip")
    slugs = (_slug(content.title.get(language, ""), room) for language in [*languages, "de", "en", *content.title])
    return f"{prefix}{next((slug for slug in slugs if slug), 'export')}.zip"
