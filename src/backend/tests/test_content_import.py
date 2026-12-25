"""
A content file imported as new content of an organization.

The file comes from outside, so every refusal is built by hand here, and after each one there is no new row
and no new object in the store.
"""

import asyncio
import hashlib
import io
import itertools
import json
import re
import stat
import string
import struct
import threading
import time
import tracemalloc
import warnings
import zipfile
import zlib
from collections.abc import Callable
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient, Response
from PIL import Image
from pydantic import ValidationError
from sqlalchemy import func, select, update
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.tokens import create_access_token
from app.config import settings
from app.exceptions import CodedHTTPException
from app.models.challenge import Challenge, ChallengeType
from app.models.rallye import Rallye
from app.models.rallye_station import RallyeStation
from app.models.rallye_station_challenge import RallyeStationChallenge
from app.models.station import Station
from app.models.user import UserRole
from app.routers import content_transfer as content_transfer_router
from app.schemas.content_transfer import MAX_JSON_VALUES, ContentDocument
from app.services import content_archive, content_import
from app.services.content_archive import MAX_JSON_DEPTH, ContentFile, holds_too_many_values
from app.services.image_variants import clean_image_upload
from app.storage import MAX_FILE_SIZE, ensure_bucket, get_minio_client
from tests.factories import (
    create_test_challenge,
    create_test_organization,
    create_test_rallye,
    create_test_station,
    create_test_user,
    link_challenge_to_rallye_station,
    link_station_to_rallye,
)

MB = 1024 * 1024


@pytest.fixture(autouse=True)
def _ensure_bucket() -> None:
    ensure_bucket()


@pytest.fixture
def audit_events(monkeypatch: pytest.MonkeyPatch) -> list[dict]:
    events: list[dict] = []

    def record(event: str, **kwargs) -> None:
        events.append({"event": event, **kwargs})

    monkeypatch.setattr(content_transfer_router, "record_audit_event", record)
    return events


class Target:
    """An organization with a creator. It keeps plain values, because a rollback expires the rows."""

    def __init__(self, org, user):
        self.org = org
        self.org_id: UUID = org.id
        self.slug: str = org.slug
        self.user_id: UUID = user.id
        token = create_access_token(user_id=user.id, role=user.role.value, organization_id=org.id)
        self.headers = {"Authorization": f"Bearer {token}"}


async def _target(db: AsyncSession, slug: str = "import-org", role: UserRole = UserRole.CREATOR) -> Target:
    org = await create_test_organization(db, name=f"Organisation {slug}", slug=slug, languages=["de"])
    user = await create_test_user(
        db, email=f"c-{slug}@example.com", display_name=f"Creator of {slug}", role=role, organization_id=org.id
    )
    return Target(org, user)


async def _post(client: AsyncClient, target: Target, data: bytes, *, preview: bool = False) -> Response:
    path = f"/api/orgs/{target.slug}/content/import" + ("/preview" if preview else "")
    return await client.post(path, files={"file": ("content.zip", data, "application/zip")}, headers=target.headers)


def _image(color: str = "red", image_format: str = "PNG", size: int = 8) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (size, size), color).save(buffer, format=image_format)
    return buffer.getvalue()


def _zip(entries: list[tuple[str | zipfile.ZipInfo, bytes]], compression: int = zipfile.ZIP_DEFLATED) -> bytes:
    buffer = io.BytesIO()
    with warnings.catch_warnings():
        # zipfile warns about a name that comes twice, which some tests want.
        warnings.simplefilter("ignore", UserWarning)
        with zipfile.ZipFile(buffer, "w", compression) as archive:
            for name, data in entries:
                archive.writestr(name, data)
    return buffer.getvalue()


def _challenge(**values) -> dict:
    return {
        "challenge_type": "text",
        "title": {"de": "Aufgabe"},
        "instructions": {"de": "<p>Text</p>"},
        "scoring_rules": {"max_points": 1},
        "time_estimate_minutes": None,
        "suggested_solution": None,
    } | values


def _quiz(**rules) -> dict:
    return _challenge(challenge_type="quiz", scoring_rules=rules)


def _station(**values) -> dict:
    return {
        "title": {"de": "Station"},
        "description": {"de": "<p>Ort</p>"},
        "address": None,
        "location_lat": None,
        "location_lng": None,
        "tips": None,
        "title_image": None,
        "challenges": [],
    } | values


def _rallye(stations: list[dict] | None = None, **values) -> dict:
    return {
        "title": {"de": "Rallye"},
        "description": {"de": "<p>Los</p>"},
        "stations": stations if stations is not None else [_station(challenges=[_challenge()])],
    } | values


def _document(kind: str, content: dict, /, **top) -> bytes:
    return json.dumps({"format": "clavis-content", "version": 1, "kind": kind, kind: content} | top).encode()


def _file(kind: str, content: dict, images: dict[str, bytes] | None = None) -> bytes:
    return _zip([("content.json", _document(kind, content)), *(images or {}).items()])


def _raw(document: bytes, *entries: tuple[str | zipfile.ZipInfo, bytes]) -> bytes:
    return _zip([("content.json", document), *entries])


GOOD = _document("challenge", _challenge())


def _patch_directory(data: bytes, offset: int, layout: str, value: int, entry: int = 0) -> bytes:
    """Change a field of one entry of the central directory."""
    position = -1
    for _ in range(entry + 1):
        position = data.index(b"PK\x01\x02", position + 1)
    start = position + offset
    return data[:start] + struct.pack(layout, value) + data[start + struct.calcsize(layout) :]


def _patch_end(data: bytes, **values: int) -> bytes:
    """Change fields of the end record."""
    layout = "<4s4H2LH"
    fields = dict(
        zip(
            ["signature", "disk", "start", "disk_entries", "entries", "size", "offset", "comment"],
            struct.unpack(layout, data[-22:]),
            strict=True,
        )
    )
    return data[:-22] + struct.pack(layout, *(fields | values).values())


def _declare(data: bytes, content: bytes, entry: int = 0) -> bytes:
    """Declare the checksum and the size of ``content`` for an entry, whatever its data holds."""
    data = _patch_directory(data, 16, "<L", zlib.crc32(content), entry)
    return _patch_directory(data, 24, "<L", len(content), entry)


def _by_hand(stream: bytes, content: bytes) -> bytes:
    """A deflated content.json with a stream that is built by hand and declares ``content``."""
    data = bytearray(_zip([("content.json", stream)], zipfile.ZIP_STORED))
    # The method in the local header and in the directory.
    struct.pack_into("<H", data, 8, zipfile.ZIP_DEFLATED)
    struct.pack_into("<H", data, data.index(b"PK\x01\x02") + 10, zipfile.ZIP_DEFLATED)
    return _declare(bytes(data), content)


def _deflate(data: bytes, flush: int = zlib.Z_FINISH) -> bytes:
    compressor = zlib.compressobj(wbits=-zlib.MAX_WBITS)
    return compressor.compress(data) + compressor.flush(flush)


def _patch_local(data: bytes, offset: int, layout: str, value: int) -> bytes:
    """Change a field of the first local header."""
    patched = bytearray(data)
    struct.pack_into(layout, patched, offset, value)
    return bytes(patched)


def _overlapping() -> bytes:
    """An unused image whose declared data reaches into the next entry."""
    data = _zip([("images/a.png", b"x"), ("content.json", GOOD)], zipfile.ZIP_STORED)
    return _patch_directory(_patch_directory(data, 20, "<L", 100), 24, "<L", 100)


async def _state(db: AsyncSession, target: Target) -> tuple:
    """The rows and the objects of the organization."""
    counts = []
    for model in (Rallye, Station, Challenge, RallyeStation, RallyeStationChallenge):
        counts.append(await db.scalar(select(func.count(model.id)).where(model.organization_id == target.org_id)))
    return (*counts, _objects(target.org_id))


def _objects(org_id: UUID) -> list[str]:
    listed = get_minio_client().list_objects(settings.storage.bucket, prefix=f"{org_id}/", recursive=True)
    return sorted(item.object_name for item in listed)


NOTHING = (0, 0, 0, 0, 0, [])


def _stored(key: str) -> tuple[bytes, str]:
    response = get_minio_client().get_object(settings.storage.bucket, key)
    try:
        return response.read(), response.headers["content-type"]
    finally:
        response.close()
        response.release_conn()


async def _refused(
    client: AsyncClient, db: AsyncSession, data: bytes, status_code: int, error_code: str, target: Target | None = None
) -> dict:
    """Both routes refuse the file alike, and nothing exists afterwards."""
    target = target or await _target(db)
    bodies = []
    for preview in (True, False):
        response = await _post(client, target, data, preview=preview)
        assert response.status_code == status_code, response.text
        assert response.json()["error_code"] == error_code, response.text
        assert len(response.json()["detail"]) <= 250
        bodies.append(response.json())
    assert bodies[0] == bodies[1]
    assert await _state(db, target) == NOTHING
    return bodies[0]


# The archive


def _link_entry(name: str) -> zipfile.ZipInfo:
    entry = zipfile.ZipInfo(name)
    entry.external_attr = (stat.S_IFLNK | 0o777) << 16
    return entry


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name",
    [
        "../outside.png",
        "/etc/passwd",
        "C:/bild.png",
        "images\\bild.png",
        "images/../bild.png",
        "images/a/bild.png",
        "images/",
        "images/bild.svg",
        "images/bild.PNG.exe",
        "readme.txt",
        "images/" + "a" * 65 + ".png",
    ],
)
async def test_a_name_outside_the_format_is_refused(client: AsyncClient, db_session: AsyncSession, name: str):
    await _refused(client, db_session, _raw(GOOD, (name, b"x")), 422, "CONTENT_FILE_UNSAFE")


@pytest.mark.asyncio
async def test_a_name_with_a_nul_is_refused(client: AsyncClient, db_session: AsyncSession):
    data = _raw(GOOD, ("images/aXb.png", b"x")).replace(b"aXb.png", b"a\x00b.png")

    await _refused(client, db_session, data, 422, "CONTENT_FILE_UNSAFE")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "data",
    [
        pytest.param(_raw(GOOD, (_link_entry("images/a.png"), b"/etc/passwd")), id="link"),
        pytest.param(_patch_directory(_raw(GOOD), 8, "<H", 0x1), id="encrypted"),
        pytest.param(_raw(GOOD, ("content.json", GOOD)), id="twice"),
        pytest.param(_raw(GOOD, ("images/a.png", b"x"), ("images/A.png", b"y")), id="twice-by-case"),
        pytest.param(_zip([("content.json", GOOD)], zipfile.ZIP_BZIP2), id="compression"),
        pytest.param(_patch_end(_raw(GOOD), disk=1), id="split"),
        pytest.param(_patch_end(_raw(GOOD), disk_entries=0xFFFF, entries=0xFFFF), id="zip64-count"),
        pytest.param(_patch_end(_raw(GOOD), offset=0xFFFFFFFF), id="zip64-offset"),
        pytest.param(_raw(GOOD)[:-22] + b"PK\x06\x07" + bytes(16) + _raw(GOOD)[-22:], id="zip64-locator"),
        pytest.param(_raw(b"[" * 100_000), id="deep"),
        pytest.param(_raw(b'{"a":' * 21 + b"1" + b"}" * 21), id="one-level-too-deep"),
    ],
)
async def test_an_unsafe_archive_is_refused(client: AsyncClient, db_session: AsyncSession, data: bytes):
    await _refused(client, db_session, data, 422, "CONTENT_FILE_UNSAFE")


@pytest.mark.asyncio
async def test_brackets_inside_a_text_are_no_nesting(client: AsyncClient, db_session: AsyncSession):
    target = await _target(db_session)
    content = _challenge(title={"de": "[" * 100 + '"\\' + "{" * 100})

    response = await _post(client, target, _file("challenge", content), preview=True)

    assert response.status_code == 200, response.text


@pytest.mark.asyncio
@pytest.mark.parametrize("data", [b"", b"just text", json.dumps({"format": "clavis-content"}).encode()])
async def test_a_file_that_is_no_zip_is_refused(client: AsyncClient, db_session: AsyncSession, data: bytes):
    await _refused(client, db_session, data, 415, "CONTENT_FILE_NOT_ZIP")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "data",
    [
        pytest.param(_raw(GOOD)[:-10], id="cut-off"),
        pytest.param(b"junk" + _raw(GOOD), id="data-in-front"),
        pytest.param(_patch_end(_raw(GOOD), comment=1) + b"x", id="comment"),
        pytest.param(_patch_end(_raw(GOOD, ("images/a.png", b"x")), disk_entries=1, entries=1), id="more-entries"),
        pytest.param(_patch_directory(_raw(GOOD), 0, "<L", 0), id="directory"),
        pytest.param(_patch_directory(_raw(GOOD), 16, "<L", 1), id="checksum"),
        pytest.param(_patch_directory(_raw(GOOD), 24, "<L", 10), id="declared-too-small"),
        pytest.param(_patch_directory(_raw(GOOD), 24, "<L", len(GOOD) + 10), id="declared-too-large"),
        pytest.param(_patch_directory(_raw(b" " * (50 * MB)), 24, "<L", 100), id="bomb-with-a-small-size"),
        pytest.param(_patch_directory(_raw(GOOD), 42, "<L", 5), id="header-position"),
        pytest.param(_declare(_raw(GOOD + b" more"), GOOD), id="stream-after-the-declared-part"),
        pytest.param(_by_hand(_deflate(GOOD) + b"more", GOOD), id="bytes-after-the-stream"),
        pytest.param(_by_hand(_deflate(GOOD, zlib.Z_SYNC_FLUSH), GOOD), id="stream-without-end"),
        pytest.param(
            _patch_directory(_zip([("content.json", GOOD)], zipfile.ZIP_STORED), 24, "<L", len(GOOD) - 1),
            id="stored-sizes-differ",
        ),
        pytest.param(_raw(GOOD).replace(b"content.json", b"content.jsoX", 1), id="header-name"),
        pytest.param(_patch_local(_raw(GOOD), 8, "<H", zipfile.ZIP_STORED), id="header-method"),
        pytest.param(_patch_local(_raw(GOOD), 6, "<H", 0x8), id="header-flags"),
        pytest.param(_overlapping(), id="overlapping-entries"),
    ],
)
async def test_a_broken_archive_is_refused(client: AsyncClient, db_session: AsyncSession, data: bytes):
    await _refused(client, db_session, data, 422, "CONTENT_FILE_INVALID")


@pytest.mark.asyncio
async def test_a_stream_built_by_hand_is_read(client: AsyncClient, db_session: AsyncSession):
    target = await _target(db_session)

    response = await _post(client, target, _by_hand(_deflate(GOOD), GOOD), preview=True)

    assert response.status_code == 200, response.text


@pytest.mark.asyncio
async def test_an_image_that_goes_on_after_its_declared_size_is_refused(client: AsyncClient, db_session: AsyncSession):
    content = _challenge(instructions={"de": '<img src="images/a.png">'})
    data = _file("challenge", content, {"images/a.png": _image() + bytes(100_000)})

    await _refused(client, db_session, _declare(data, _image(), entry=1), 422, "CONTENT_FILE_INVALID")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "data",
    [
        pytest.param(_patch_end(_raw(GOOD), disk_entries=60_000, entries=60_000), id="count-in-a-small-file"),
        pytest.param(_patch_end(_raw(GOOD), size=10 * MB), id="directory-size"),
        pytest.param(_raw(b" " * (6 * MB)), id="json-with-a-high-ratio"),
        pytest.param(_raw(GOOD, ("images/a.png", bytes(MAX_FILE_SIZE + 1))), id="one-image"),
    ],
)
async def test_a_file_above_a_limit_is_refused(client: AsyncClient, db_session: AsyncSession, data: bytes):
    await _refused(client, db_session, data, 413, "CONTENT_FILE_TOO_LARGE")


@pytest.mark.asyncio
@pytest.mark.parametrize(("limit", "value"), [("max_files", 2), ("max_unpacked_mb", 1), ("max_file_mb", 1)])
async def test_the_limits_are_settings(
    client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch, limit: str, value: int
):
    images = [(f"images/{number}.png", bytes(700 * 1024)) for number in range(2)]
    # Stored, so that the file itself is above one megabyte.
    data = _zip([("content.json", GOOD), *images], zipfile.ZIP_STORED)
    monkeypatch.setattr(settings.content_transfer, limit, value)

    await _refused(client, db_session, data, 413, "CONTENT_FILE_TOO_LARGE")


@pytest.mark.asyncio
async def test_the_copies_of_one_image_have_a_limit(
    client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
):
    noise = io.BytesIO()
    Image.effect_noise((600, 600), 100).save(noise, format="PNG")
    monkeypatch.setattr(settings.content_transfer, "max_unpacked_mb", 1)
    task = _challenge(instructions={"de": '<img src="images/a.png">'})
    data = _file("rallye", _rallye([_station(challenges=[task] * 40)]), {"images/a.png": noise.getvalue()})

    await _refused(client, db_session, data, 413, "CONTENT_FILE_TOO_LARGE")


# content.json


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "document",
    [
        pytest.param(b"{", id="cut-off"),
        pytest.param(b"\xff\xfe{}", id="not-utf-8"),
        pytest.param(b"[]", id="no-object"),
        pytest.param(GOOD.replace(b'"max_points": 1', b'"max_points": NaN'), id="nan"),
        pytest.param(GOOD.replace(b'"max_points": 1', b'"max_points": -Infinity'), id="infinity"),
        pytest.param(GOOD.replace(b'"max_points": 1', b'"max_points": 1e999'), id="too-large-number"),
        pytest.param(GOOD.replace(b'"max_points": 1', b'"max_points": ' + b"9" * 5000), id="too-long-number"),
        pytest.param(GOOD.replace(b"Aufgabe", b"a\\u0000b"), id="nul"),
        pytest.param(GOOD.replace(b"Aufgabe", b"a\\ud800b"), id="surrogate"),
    ],
)
async def test_broken_json_is_refused(client: AsyncClient, db_session: AsyncSession, document: bytes):
    await _refused(client, db_session, _raw(document), 422, "CONTENT_FILE_INVALID")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("top", "version"),
    [
        ({"format": "other"}, 1),
        ({"version": 2}, 2),
        ({"version": "1"}, "1"),
        ({"version": True}, None),
        ({"version": "x" * 500}, "x" * 20),
        ({"version": [1]}, None),
        ({"kind": "run"}, 1),
        ({"kind": []}, 1),
    ],
)
async def test_an_unknown_format_version_or_kind_is_told_apart(
    client: AsyncClient, db_session: AsyncSession, top: dict, version: object
):
    document = _document("challenge", _challenge(), **top)

    body = await _refused(client, db_session, _raw(document), 422, "CONTENT_FILE_UNKNOWN_FORMAT")

    assert body["version"] == version


@pytest.mark.asyncio
async def test_an_archive_without_content_json_is_no_content_file(client: AsyncClient, db_session: AsyncSession):
    data = _zip([("images/a.png", b"x")])

    await _refused(client, db_session, data, 422, "CONTENT_FILE_UNKNOWN_FORMAT")


_LINK = {"label": {"de": "Seite"}, "url": "https://example.com"}
_TIPS = {"header": {"de": "<p>Tipps</p>"}, "links": [_LINK]}
_DEEP_TABLES = "<table><tr><td>" * 25 + "x" + "</td></tr></table>" * 25
# Short in the file, and above the limit of the field with the address that the import writes.
_GROWS = "<p>" + "a" * 9_900 + '</p><img src="images/a.png">'


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "content", "path"),
    [
        ("challenge", _challenge(extra=1), "challenge.extra"),
        ("challenge", _challenge(time_estimate_minutes="5"), "challenge.time_estimate_minutes"),
        ("challenge", _challenge(time_estimate_minutes=601), "challenge.time_estimate_minutes"),
        ("challenge", _challenge(challenge_type="creative"), "challenge.challenge_type"),
        ("challenge", _challenge(challenge_type="dance"), "challenge.challenge_type"),
        ("challenge", _challenge(title={"de": 1}), "challenge.title.de"),
        ("challenge", _challenge(title={"deutsch": "x"}), "challenge.title.deutsch"),
        ("challenge", _challenge(title={f"d{a}{b}": "x" for a in "abcdefgh" for b in "abcdefgh"}), "challenge.title"),
        ("challenge", _challenge(instructions={"de": "a" * 50_001}), "challenge.instructions"),
        ("challenge", _challenge(instructions={"de": "<p>" + "&" * 20_000 + "</p>"}), "challenge.instructions.de"),
        ("challenge", _challenge(instructions={"de": _DEEP_TABLES}), "challenge.instructions.de"),
        ("challenge", _challenge(suggested_solution=_GROWS), "challenge.suggested_solution"),
        (
            "challenge",
            _challenge(challenge_type="quiz", scoring_rules={"auto_approve": True}),
            "challenge.scoring_rules",
        ),
        ("station", _station(address="Marktplatz 1"), "station"),
        ("station", _station(location_lat=91.0), "station.location_lat"),
        ("station", _station(location_lat="48.1"), "station.location_lat"),
        ("station", _station(challenges=[_challenge()]), "station.challenges"),
        ("station", _station(tips=_TIPS | {"links": []}), "station.tips.links"),
        ("station", _station(tips=_TIPS | {"links": [_LINK | {"url": "javascript:x"}]}), "station.tips.links.0.url"),
        ("station", _station(tips=_TIPS | {"header": {"de": "a" * 2_001}}), "station.tips.header"),
        ("station", _station(title_image="images/missing.png"), "station.title_image"),
        ("rallye", _rallye([_station()] * 201), "rallye.stations"),
        ("rallye", _rallye([_station(challenges=[_challenge()] * 201)]), "rallye.stations.0.challenges"),
        ("rallye", _rallye([_station(), _station(address="x" * 501)]), "rallye.stations.1.address"),
        ("challenge", _quiz(options="A"), "challenge.scoring_rules.options"),
        ("challenge", _quiz(options=["A", 2]), "challenge.scoring_rules.options.1"),
        ("challenge", _quiz(correct_option=1), "challenge.scoring_rules.correct_option"),
        ("challenge", _quiz(auto_approve="yes"), "challenge.scoring_rules.auto_approve"),
        ("challenge", _quiz(max_points="5"), "challenge.scoring_rules.max_points"),
        ("challenge", _quiz(max_points=-1), "challenge.scoring_rules.max_points"),
        ("challenge", _quiz(max_points=-0.5), "challenge.scoring_rules.max_points"),
        ("challenge", _quiz(max_points=10**400), "challenge.scoring_rules.max_points"),
        ("challenge", _quiz(max_points=True), "challenge.scoring_rules.max_points"),
        ("challenge", _quiz(max_points=2**31), "challenge.scoring_rules.max_points"),
        ("challenge", _quiz(max_points=None), "challenge.scoring_rules.max_points"),
        ("challenge", _quiz(time_bonus=-1), "challenge.scoring_rules.time_bonus"),
        ("challenge", _quiz(time_bonus=False), "challenge.scoring_rules.time_bonus"),
        # The score columns are integers.
        ("challenge", _quiz(max_points=2.5), "challenge.scoring_rules.max_points"),
        ("challenge", _quiz(time_bonus=0.5), "challenge.scoring_rules.time_bonus"),
        ("challenge", _challenge(challenge_type="riddle"), "challenge.challenge_type"),
        ("challenge", _challenge(challenge_type=["quiz"]), "challenge.challenge_type"),
        (
            "challenge",
            _challenge(challenge_type="qr_scan", scoring_rules={"auto_approve": True, "expected_value": 7}),
            "challenge.scoring_rules.expected_value",
        ),
        (
            "rallye",
            _rallye([_station(challenges=[_challenge(scoring_rules={"max_points": "1"})])]),
            "rallye.stations.0.challenges.0.scoring_rules.max_points",
        ),
    ],
)
async def test_a_field_against_the_rules_is_refused_with_its_place(
    client: AsyncClient, db_session: AsyncSession, kind: str, content: dict, path: str
):
    data = _file(kind, content, {"images/a.png": _image()} if content.get("suggested_solution") else None)

    body = await _refused(client, db_session, data, 422, "CONTENT_FILE_INVALID")

    assert body["path"] == path


# The work of the check is bounded


def _unreachable(*_args, **_kwargs):
    raise AssertionError("The schema must not see this file")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "content", "path"),
    [
        pytest.param("rallye", _rallye([0] * 201), "rallye.stations", id="stations"),
        pytest.param("rallye", _rallye([_station(challenges=[0] * 201)]), "rallye.stations.0.challenges", id="tasks"),
        pytest.param("station", _station(tips=_TIPS | {"links": [0] * 11}), "station.tips.links", id="links"),
        pytest.param("challenge", _challenge(title={f"k{n}": 0 for n in range(51)}), "challenge.title", id="languages"),
        pytest.param("challenge", {f"k{n}": 0 for n in range(51)}, "challenge", id="fields"),
        # Far more values than any content needs, in a file within the size limit.
        pytest.param("rallye", _rallye([0] * 1_000_000), "", id="values"),
    ],
)
async def test_a_file_with_too_many_items_is_refused_before_the_schema(
    client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
    content: dict,
    path: str,
):
    monkeypatch.setattr(ContentDocument, "model_validate", _unreachable)

    body = await _refused(client, db_session, _file(kind, content), 422, "CONTENT_FILE_INVALID")

    assert body["path"] == path


@pytest.mark.asyncio
async def test_the_schema_sees_a_repeated_key_once(
    client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
):
    real = ContentDocument.model_validate
    seen: list[dict] = []

    def validate(data: dict, **kwargs):
        seen.append(data)
        return real(data, **kwargs)

    monkeypatch.setattr(ContentDocument, "model_validate", validate)
    document = GOOD.replace(b'"kind"', b'"x": 1, ' * 1000 + b'"kind"')

    await _refused(client, db_session, _raw(document), 422, "CONTENT_FILE_INVALID")

    assert seen[0]["x"] == 1


def test_the_schema_stops_at_the_first_wrong_item():
    document = _document("rallye", _rallye([_station(challenges=[{}] * 200)] * 200))

    with pytest.raises(ValidationError) as refusal:
        ContentDocument.model_validate(json.loads(document), strict=True)

    # Only the fields of one task, and not of all 40,000.
    assert refusal.value.error_count() == len(_challenge())


def test_the_check_holds_no_second_copy_of_a_large_text(monkeypatch: pytest.MonkeyPatch):
    length = MB
    # One character outside the BMP makes Python use four bytes for each character of a text.
    title = "\U0001f600" + "a" * length
    document = json.dumps(json.loads(GOOD) | {"challenge": _challenge(title={"de": title})}, ensure_ascii=False)
    content_file = ContentFile(io.BytesIO(_raw(document.encode())))
    real = ContentDocument.model_validate
    held: list[int] = []

    def validate(data: dict, **kwargs):
        held.append(tracemalloc.get_traced_memory()[0])
        return real(data, **kwargs)

    monkeypatch.setattr(ContentDocument, "model_validate", validate)
    tracemalloc.start()
    try:
        content_file.read_document()
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()

    # At the schema only the parsed object is left. At most the text and the object exist together.
    assert held[0] < 5 * length
    assert peak < 10 * length


@pytest.mark.parametrize("escape", ["\\n", '\\"', "\\\\"], ids=["letter", "quote", "backslash"])
def test_a_text_full_of_escapes_is_scanned_with_little_memory(escape: str):
    text = '{"a": "' + escape * 500_000 + '[,{", "b": [1, 2]}'
    json.loads(text)

    tracemalloc.start()
    try:
        too_many = holds_too_many_values(text)
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()

    assert not too_many
    assert peak < 64 * 1024


@pytest.mark.parametrize(
    ("value", "count"),
    [
        # The brackets and the commas inside a text count for nothing, whatever stands before a quote.
        pytest.param(r'"a\"[,{"', 0, id="escaped-quote"),
        pytest.param(r'"a\\", [', 2, id="escaped-backslash"),
        pytest.param(r'"a\\\"[", [', 2, id="both"),
        pytest.param('"", [', 2, id="empty-text"),
        pytest.param('"[,{', 0, id="open-text"),
        pytest.param('"[,{\\', 0, id="open-text-with-a-last-backslash"),
        pytest.param('"[" "]": "," ["{" "}"', 1, id="texts-side-by-side"),
    ],
)
def test_the_scan_counts_only_outside_of_texts(monkeypatch: pytest.MonkeyPatch, value: str, count: int):
    monkeypatch.setattr(content_archive, "MAX_JSON_VALUES", count)
    assert not holds_too_many_values(value)
    if count:
        monkeypatch.setattr(content_archive, "MAX_JSON_VALUES", count - 1)
        assert holds_too_many_values(value)


def test_a_long_name_inside_the_scoring_rules_is_read():
    rules = {"max_points": 1, "x" * 1000: 1}
    data = _file("challenge", _challenge(scoring_rules=rules))

    assert ContentFile(io.BytesIO(data)).read_document().kind == "challenge"


# The peak of one check as a multiple of the size of content.json. The API container has 768 MB, and the
# largest allowed content.json has 10 MB, so even ten times the size leaves most of it to the app. A text takes four
# bytes for each character when one is outside the BMP, and the decoded file and the parsed values are such
# texts side by side.
_FEW_FORMS = 3
_WIDE_TEXT_WITH_ESCAPES = 7
_WIDE_TEXT = 9
# Memory that does not grow with the file. The parsed values cost a fixed amount each, and their limit caps the
# sum. An object with one field is the largest of them.
_SPARE_BYTES = 2 * MB
_VALUE_BYTES = MAX_JSON_VALUES * 160
# A check takes a few seconds at most. The rest is room for a busy machine.
_SECONDS = 30

_WIDE = "\U0001f600".encode()


def _repeated(unit: bytes, length: int) -> bytes:
    return unit * (length // len(unit))


def _station_list(entry: bytes, size: int) -> bytes:
    head = b'{"format":"clavis-content","version":1,"kind":"rallye","rallye":{"title":{},"description":{},"stations":['
    return head + _repeated(entry + b",", size - len(head) - 8) + entry + b"]}}"


def _long_title(unit: bytes, size: int, template: bytes = GOOD) -> bytes:
    """A document of ``size`` bytes whose title is ``unit`` again and again, after one wide character."""
    title = _WIDE + _repeated(unit, size - len(template) - len(_WIDE))
    return template.replace(b"Aufgabe", title)


def _many_objects(size: int) -> bytes:
    """A wide title together with almost as many objects as the limit of values allows."""
    # Sixteen objects inside each other, which is as deep as the scoring rules may go here.
    nested = b'{"a":' * 16 + b"0" + b"}" * 16
    options = b'{"options": [' + b",".join([nested] * (MAX_JSON_VALUES // 18)) + b"]}"
    return _long_title(b"a", size, GOOD.replace(b'{"max_points": 1}', options))


# An alphabet of 80 ASCII characters that need no escape inside a JSON text.
_KEY_ALPHABET = (string.ascii_letters + string.digits + "!#$%&()*+,-./:;<=>?@^_~")[:80]


def _distinct_keys(size: int) -> bytes:
    """As many nested objects as the limit of values allows, but each object has a key of its own."""
    # The parser shares equal keys of one document, so a shared key like "a" costs almost nothing. Three
    # characters from 80 give 512,000 keys, which is more than the 470,400 objects here.
    keys = ("".join(key) for key in itertools.product(_KEY_ALPHABET, repeat=3))
    chains = [
        "".join(f'{{"{next(keys)}":' for _ in range(16)) + "0" + "}" * 16 for _ in range(MAX_JSON_VALUES // 17 - 10)
    ]
    options = '{"options": [' + ",".join(chains) + "]}"
    return _long_title(b"a", size, GOOD.replace(b'{"max_points": 1}', options.encode()))


def _expanded_rich_text(size: int) -> bytes:
    """A valid rallye of five stations whose instructions are about 5 times longer once they are cleaned."""
    # Each ampersand becomes "&amp;", so about 9,900 of them make about 49,500 characters, just below the limit
    # of 50,000 for one text. One character outside the BMP makes Python use four bytes for each of them.
    text = "<p>\U0001f600" + "&" * 9_900 + "</p>"
    head = _document("rallye", _rallye([]))

    def build(tasks: int, filler: int) -> bytes:
        languages = {"de": text, "en": "a" * filler}
        task = _challenge(instructions=languages)
        stations = [_station(challenges=[task] * tasks) for _ in range(5)]
        return json.dumps(json.loads(head) | {"rallye": _rallye(stations)}, ensure_ascii=False).encode()

    per_row = len(build(1, 0)) - len(build(0, 0))
    tasks = min(200, (size - len(build(0, 0))) // (per_row + 5))
    # The rest of the size goes into a plain second language, so the file is as large as its limit.
    filler = (size - len(build(tasks, 0))) // (5 * tasks)
    return build(tasks, filler)


_CRAFTED = [
    pytest.param(lambda size: _station_list(b"0", size), _FEW_FORMS, "CONTENT_FILE_INVALID", id="zeros"),
    pytest.param(lambda size: _station_list(b"{}", size), _FEW_FORMS, "CONTENT_FILE_INVALID", id="empty-objects"),
    pytest.param(lambda size: _repeated(b'""', size), _FEW_FORMS, "CONTENT_FILE_INVALID", id="texts-side-by-side"),
    pytest.param(lambda size: _repeated(b"]", size), _FEW_FORMS, "CONTENT_FILE_INVALID", id="closing-brackets"),
    pytest.param(lambda size: _long_title(b"\\n", size), _WIDE_TEXT_WITH_ESCAPES, None, id="escaped-newlines"),
    pytest.param(lambda size: _long_title(b"\\u00e9", size), _WIDE_TEXT_WITH_ESCAPES, None, id="escaped-letters"),
    pytest.param(lambda size: _long_title(b'\\"', size), _WIDE_TEXT_WITH_ESCAPES, None, id="escaped-quotes"),
    pytest.param(lambda size: _long_title(b"a", size), _WIDE_TEXT, None, id="wide-title"),
    pytest.param(
        lambda size: GOOD.replace(b'"kind"', b'"' + _WIDE + b"a" * (size - len(GOOD) - 11) + b'": 1, "kind"'),
        _WIDE_TEXT,
        "CONTENT_FILE_INVALID",
        id="wide-name",
    ),
    pytest.param(_many_objects, _WIDE_TEXT, None, id="wide-title-and-many-objects"),
    pytest.param(_distinct_keys, _WIDE_TEXT, None, id="wide-title-and-distinct-keys"),
    pytest.param(_expanded_rich_text, _WIDE_TEXT, None, id="expanded-rich-text"),
]


# Two shapes have a bound of their own, in MiB, from a measurement at each limit. The check and the plan have one
# each, and the plan has its seconds too. A bound is about 1.25 times the peak and three times the seconds, so a
# busy machine passes. The API container has 768 MB, and a check that runs at the same time as others adds up.
# The memory trace makes the cleaner about ten times slower, so the plan of the rich text takes long here.
_MEASURED = {
    (_distinct_keys, 5): (180, 180, _SECONDS),
    (_distinct_keys, 10): (230, 230, _SECONDS),
    (_expanded_rich_text, 5): (50, 80, 160),
    (_expanded_rich_text, 10): (100, 150, 300),
}
# The plan refuses the rich text at its budget for cleaned text, after it has held the cleaned texts of the first
# tasks beside the parsed document.
_PLAN_REFUSALS = {_expanded_rich_text: "CONTENT_FILE_TOO_LARGE"}


def _bound(build: Callable[[int], bytes], factor: int, size: int, limit_mb: int, *, plan: bool = False) -> int:
    if (build, limit_mb) in _MEASURED:
        return _MEASURED[build, limit_mb][plan] * MB
    return factor * size + (_VALUE_BYTES if build is _many_objects else _SPARE_BYTES)


def _seconds(build: Callable[[int], bytes], limit_mb: int, *, plan: bool = False) -> int:
    return _MEASURED[build, limit_mb][2] if plan and (build, limit_mb) in _MEASURED else _SECONDS


def _measured(call: Callable[[], object]) -> tuple[str | None, int, float]:
    """The refusal code of ``call``, the peak of its memory in bytes and its seconds. Only the call is measured."""
    found = None
    tracemalloc.start()
    try:
        started = time.perf_counter()
        try:
            call()
        except CodedHTTPException as error:
            found = error.error_code
        seconds = time.perf_counter() - started
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    return found, peak, seconds


@pytest.mark.parametrize("limit_mb", [5, 10])
@pytest.mark.parametrize(("build", "factor", "refusal"), _CRAFTED)
def test_the_check_of_a_crafted_file_is_bounded(
    monkeypatch: pytest.MonkeyPatch,
    record_property: Callable[[str, object], None],
    build: Callable[[int], bytes],
    factor: int,
    refusal: str | None,
    limit_mb: int,
):
    monkeypatch.setattr(settings.content_transfer, "max_json_mb", limit_mb)
    document = build(limit_mb * MB)
    size = len(document)
    assert 0.99 * limit_mb * MB < size <= limit_mb * MB
    archive = io.BytesIO(_raw(document))
    del document

    found, peak, seconds = _measured(lambda: ContentFile(archive).read_document())

    record_property("peak_mb", round(peak / MB, 1))
    record_property("seconds", round(seconds, 2))
    assert found == refusal
    assert peak < _bound(build, factor, size, limit_mb)
    assert seconds < _seconds(build, limit_mb)


# The plan of an import builds the request schemas and the rows from the checked document. It must not copy
# the parsed values again, so its peak has the same bound as the check. The values are the larger part of the
# many objects, and a copy of them passes this bound at both sizes.
@pytest.mark.parametrize("limit_mb", [5, 10])
@pytest.mark.parametrize(("build", "factor", "refusal"), _CRAFTED)
def test_the_plan_of_a_crafted_file_is_bounded(
    monkeypatch: pytest.MonkeyPatch,
    record_property: Callable[[str, object], None],
    build: Callable[[int], bytes],
    factor: int,
    refusal: str | None,
    limit_mb: int,
):
    monkeypatch.setattr(settings.content_transfer, "max_json_mb", limit_mb)
    document = build(limit_mb * MB)
    size = len(document)
    archive = io.BytesIO(_raw(document))
    del document

    found, peak, seconds = _measured(lambda: content_import._open_and_plan(archive, uuid4(), "import-org", uuid4()))

    record_property("plan_peak_mb", round(peak / MB, 1))
    record_property("plan_seconds", round(seconds, 2))
    assert found == _PLAN_REFUSALS.get(build, refusal)
    assert peak < _bound(build, factor, size, limit_mb, plan=True)
    assert seconds < _seconds(build, limit_mb, plan=True)


# The cleaner repeats an unclosed link into each paragraph after it. So a text of 1.3 KB comes out as about
# 40,000 characters, and a file of such texts holds far more cleaned text than it has bytes. The plan keeps
# every cleaned text, so a budget of twice the limit of the file, in characters, stops it.
def _inflating_text(paragraphs: int = 37, link: int = 1000) -> str:
    return "\U0001f600" + '<p><a href="https://e.example/' + "a" * link + '">x</p>' + "<p>y</p>" * paragraphs


def _inflating_file(size: int) -> bytes:
    """A rallye of tasks with 50 languages of such texts each, as many tasks as fit into ``size`` bytes."""
    languages = {chr(97 + number // 26) + chr(97 + number % 26): _inflating_text() for number in range(50)}
    task = _challenge(instructions=languages)
    per_task = len(json.dumps(task, ensure_ascii=False).encode()) + 1
    head = _document("rallye", _rallye([_station(challenges=[])]))
    document = json.dumps(
        json.loads(head) | {"rallye": _rallye([_station(challenges=[task] * ((size - len(head)) // per_task))])},
        ensure_ascii=False,
    ).encode()
    assert 0.9 * size < len(document) <= size
    return document


def test_the_inflating_text_is_longer_when_it_is_cleaned():
    cleaned = content_import.sanitize_html(
        content_import.map_image_sources(_inflating_text(), lambda _src: None), "", max_length=10**6
    )

    assert 30_000 < len(cleaned) < 50_000
    assert len(cleaned) > 20 * len(_inflating_text())


# The API container has 768 MB. A file at the largest limit may take a quarter of it. Without the budget the
# file of 5 MB takes about 450 MB.
@pytest.mark.parametrize("limit_mb", [5, 10])
def test_the_cleaned_texts_of_a_file_have_a_budget(
    monkeypatch: pytest.MonkeyPatch, record_property: Callable[[str, object], None], limit_mb: int
):
    monkeypatch.setattr(settings.content_transfer, "max_json_mb", limit_mb)
    archive = io.BytesIO(_raw(_inflating_file(limit_mb * MB)))
    cleaned = []
    real = content_import.sanitize_html

    def watch(*args, **kwargs):
        cleaned.append(real(*args, **kwargs))
        return cleaned[-1]

    monkeypatch.setattr(content_import, "sanitize_html", watch)

    found, peak, seconds = _measured(lambda: content_import._open_and_plan(archive, uuid4(), "import-org", uuid4()))

    record_property("budget_peak_mb", round(peak / MB, 1))
    record_property("budget_seconds", round(seconds, 2))
    assert found == "CONTENT_FILE_TOO_LARGE"
    # The check stops at the first field that crosses the budget, not after the last one.
    budget = 2 * limit_mb * MB
    assert budget < sum(map(len, cleaned)) <= budget + max(map(len, cleaned))
    assert peak < 250 * MB
    assert seconds < _SECONDS


@pytest.mark.parametrize(
    ("text", "refusal"),
    [
        # One closing bracket lowers the depth, so the 21st opening bracket after it is too deep.
        pytest.param("]" + "[" * (MAX_JSON_DEPTH + 2), "CONTENT_FILE_UNSAFE", id="too-deep"),
        pytest.param("]]" + "[" * (MAX_JSON_DEPTH + 2), "CONTENT_FILE_INVALID", id="deep-enough"),
        pytest.param("]", "CONTENT_FILE_INVALID", id="alone"),
    ],
)
def test_closing_brackets_before_the_nesting_keep_their_refusal(text: str, refusal: str):
    with pytest.raises(CodedHTTPException) as error:
        ContentFile(io.BytesIO(_raw(text.encode()))).read_document()

    assert error.value.error_code == refusal


def test_closing_brackets_between_texts_cost_time_in_line_with_the_size(monkeypatch: pytest.MonkeyPatch):
    # No run to take in one step. Each text and each bracket is a step, as for the values. No memory is traced
    # here, because that makes each step several times slower.
    monkeypatch.setattr(settings.content_transfer, "max_json_mb", 10)
    text = '"a"]' * (10 * MB // 4)

    started = time.perf_counter()
    with pytest.raises(CodedHTTPException) as error:
        ContentFile(io.BytesIO(_raw(text.encode()))).read_document()
    seconds = time.perf_counter() - started

    assert error.value.error_code == "CONTENT_FILE_INVALID"
    assert seconds < _SECONDS


def test_a_run_of_closing_brackets_is_scanned_in_one_step():
    text = "]" * MB + " ]\n" * 1000 + "}" * MB

    tracemalloc.start()
    try:
        started = time.perf_counter()
        content_archive._check_shape(text)
        seconds = time.perf_counter() - started
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()

    assert peak < 64 * 1024
    assert seconds < 2


# Images


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "data",
    [
        pytest.param(b"<svg onload='x()'/>", id="svg"),
        pytest.param(_image(image_format="TIFF"), id="tiff"),
        pytest.param(_image(image_format="BMP"), id="bmp"),
        pytest.param(_image(size=64)[:60], id="cut-off"),
        pytest.param(b"", id="empty"),
    ],
)
async def test_an_image_that_cannot_be_used_is_refused_by_name(
    client: AsyncClient, db_session: AsyncSession, data: bytes
):
    content = _challenge(instructions={"de": '<img src="images/a.png"><img src="images/b.png">'})
    file = _file("challenge", content, {"images/a.png": _image(), "images/b.png": data})

    body = await _refused(client, db_session, file, 422, "CONTENT_FILE_IMAGE")

    assert body["image"] == "images/b.png"


@pytest.mark.asyncio
async def test_a_gif_is_no_title_image(client: AsyncClient, db_session: AsyncSession):
    file = _file("station", _station(title_image="images/a.gif"), {"images/a.gif": _image(image_format="GIF")})

    await _refused(client, db_session, file, 422, "CONTENT_FILE_IMAGE")


@pytest.mark.asyncio
@pytest.mark.parametrize("data", [_image(), b"no image at all"], ids=["image", "no-image"])
async def test_a_file_with_an_image_that_no_text_uses_is_refused(
    client: AsyncClient, db_session: AsyncSession, data: bytes
):
    content = _challenge(instructions={"de": '<img src="images/a.png">'})
    unused = "images/" + "b" * 64 + ".png"
    file = _file("challenge", content, {"images/a.png": _image(), unused: data})

    body = await _refused(client, db_session, file, 422, "CONTENT_FILE_INVALID")

    assert body["path"] == unused


@pytest.mark.asyncio
async def test_the_stored_type_is_the_type_of_the_bytes(client: AsyncClient, db_session: AsyncSession):
    target = await _target(db_session)
    content = _challenge(instructions={"de": '<img src="images/a.png"><img src="images/b.jpg">'})
    images = {"images/a.png": _image(image_format="JPEG"), "images/b.jpg": _image(image_format="GIF")}

    response = await _post(client, target, _file("challenge", content, images))

    assert response.status_code == 201, response.text
    keys = _objects(target.org_id)
    assert [_stored(key)[1] for key in keys] == ["image/jpeg", "image/gif"]
    for key in keys:
        assert re.fullmatch(rf"{target.org_id}/media/[0-9a-f-]{{36}}_(a\.png|b\.jpg)", key)


# The filter


@pytest.mark.asyncio
async def test_nothing_unsafe_or_foreign_survives(client: AsyncClient, db_session: AsyncSession):
    other = await _target(db_session, "other-org")
    target = await _target(db_session)
    foreign = f"/api/orgs/{other.slug}/media/{other.org_id}/media/{uuid4()}_bild"
    own = f"/api/orgs/{target.slug}/media/{target.org_id}/media/{uuid4()}_bild"
    bad = "".join(
        f'<figure><img src="{src}"><figcaption>weg</figcaption></figure>'
        for src in (foreign, own, "https://tracker.example.com/p.png", "images/missing.png", "data:image/png;base64,AA")
    )
    text = (
        '<p onclick="x()">Hallo<script>alert(1)</script></p>'
        '<p><a href="javascript:alert(1)">eins</a> <a href="/admin">zwei</a></p>'
        f'{bad}<img src=x onerror="alert(1)"><p>images/a.png bleibt Text</p>'
        '<figure data-width="50"><img src="images/a.png" alt="Turm"></figure>'
    )
    content = _station(description={"de": text}, tips=_TIPS | {"header": {"de": text[:900]}})
    challenge = _challenge(instructions={"de": text}, suggested_solution=text)
    data = _file(
        "rallye",
        _rallye([content | {"challenges": [challenge]}], description={"de": text}),
        {
            "images/a.png": _image(),
        },
    )

    response = await _post(client, target, data)

    assert response.status_code == 201, response.text
    rallye = await db_session.scalar(select(Rallye).where(Rallye.organization_id == target.org_id))
    station = await db_session.scalar(select(Station).where(Station.organization_id == target.org_id))
    task = await db_session.scalar(select(Challenge).where(Challenge.organization_id == target.org_id))
    texts = [
        rallye.description["de"],
        station.description["de"],
        station.tips["header"]["de"],
        task.instructions["de"],
        task.suggested_solution,
    ]
    for stored in texts:
        for gone in ("script", "onclick", "onerror", "javascript", "/admin", "weg", "tracker", "data:image", "missing"):
            assert gone not in stored
        assert other.slug not in stored and str(other.org_id) not in stored
        assert own not in stored
    keys = _objects(target.org_id)
    # One copy for the rallye, one for the station, one for the task. The cut header shows no image.
    assert len(keys) == 3
    shown = f'<figure data-width="50"><img src="/api/orgs/{target.slug}/media/'
    assert all(shown in text for text in (rallye.description["de"], station.description["de"], task.suggested_solution))
    assert "images/a.png bleibt Text" in station.description["de"]


# Creating


def _hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


async def _export(client: AsyncClient, target: Target, kind: str, entity_id) -> tuple[bytes, zipfile.ZipFile, dict]:
    response = await client.get(f"/api/orgs/{target.slug}/{kind}s/{entity_id}/export", headers=target.headers)
    assert response.status_code == 200, response.text
    archive = zipfile.ZipFile(io.BytesIO(response.content))
    return response.content, archive, json.loads(archive.read("content.json"))


def _with_image_hashes(content: dict, hashes: dict[str, str]) -> str:
    """The content with each image path replaced by the hash of its bytes."""
    return re.sub(r"images/\d{4}\.[a-z]+", lambda match: hashes[match.group()], json.dumps(content, sort_keys=True))


def _put_object(key: str, data: bytes, content_type: str) -> str:
    get_minio_client().put_object(settings.storage.bucket, key, io.BytesIO(data), len(data), content_type=content_type)
    return key


async def _source_rallye(db: AsyncSession, source: Target) -> Rallye:
    """A rallye with every field of the format, as the editor stores it."""

    def media(data: bytes, content_type: str) -> str:
        key = _put_object(f"{source.org_id}/media/{uuid4()}_bild", data, content_type)
        return f"/api/orgs/{source.slug}/media/{key}"

    png = media(_image("red"), "image/png")
    jpeg = media(_image("blue", "JPEG"), "image/jpeg")
    gif = media(_image("green", "GIF"), "image/gif")
    webp = _put_object(f"{source.org_id}/stations/{uuid4()}/cover.webp", _image("yellow", "WEBP"), "image/webp")
    link = '<a href="https://example.com" rel="noopener noreferrer">Seite</a>'
    rallye = await create_test_rallye(
        db,
        source.org,
        title={"de": "Rundgang", "en": "Walk", "uk": "Прогулянка"},
        description={"de": f'<h2>Los</h2><p>A &amp; B {link}</p><img src="{png}" alt="Turm">', "en": "Plain\ntext"},
    )
    first = await create_test_station(
        db, source.org, title={"de": "Erste"}, description={"de": f'<img src="{png}">'}, address="Marktplatz 1"
    )
    second = await create_test_station(
        db, source.org, title={"de": "Zweite", "ar": "محطة"}, location_lat=None, location_lng=None
    )
    tips = {"header": {"de": f'<p>Tipps</p><img src="{gif}">'}, "links": [_LINK]}
    await db.execute(update(Station).where(Station.id == first.id).values(tips=tips, title_image_key=webp))
    await db.commit()
    quiz = await create_test_challenge(
        db,
        source.org,
        challenge_type=ChallengeType.QUIZ,
        title={"de": "Fluss"},
        instructions={"de": f'<figure data-width="50"><img src="{jpeg}"><figcaption>Bild</figcaption></figure>'},
        scoring_rules={"max_points": 5, "options": ["A", "B"], "correct_option": "A", "auto_approve": True},
        time_estimate_minutes=4,
        suggested_solution=f'<p>A</p><img src="{png}">',
    )
    photo = await create_test_challenge(db, source.org, challenge_type=ChallengeType.PHOTO, title={"de": "Foto"})
    # The second station by creation comes first.
    second_link = await link_station_to_rallye(db, source.org, rallye, second, sort_order=0)
    first_link = await link_station_to_rallye(db, source.org, rallye, first, sort_order=1)
    await link_challenge_to_rallye_station(db, source.org, first_link, photo, sort_order=1)
    await link_challenge_to_rallye_station(db, source.org, first_link, quiz, sort_order=0)
    await link_challenge_to_rallye_station(db, source.org, second_link, photo, sort_order=0)
    return rallye


@pytest.mark.asyncio
async def test_a_round_trip_keeps_the_content_and_the_images(
    client: AsyncClient, db_session: AsyncSession, audit_events: list[dict]
):
    source = await _target(db_session, "source-org")
    target = await _target(db_session)
    rallye = await _source_rallye(db_session, source)
    data, archive, content = await _export(client, source, "rallye", rallye.id)
    expected_hashes = {}
    for name in archive.namelist():
        if name != "content.json":
            cleaned, _thumb, _display = await clean_image_upload(archive.read(name))
            expected_hashes[name] = _hash(cleaned)

    response = await _post(client, target, data)

    assert response.status_code == 201, response.text
    body = response.json()
    assert body["kind"] == "rallye" and sorted(body) == ["id", "kind"]
    new_id = UUID(body["id"])
    assert new_id != rallye.id
    _data, second_archive, second = await _export(client, target, "rallye", new_id)
    actual_hashes = {
        name: _hash(second_archive.read(name)) for name in second_archive.namelist() if name != "content.json"
    }
    assert _with_image_hashes(second, actual_hashes) == _with_image_hashes(content, expected_hashes)

    imported = await db_session.get(Rallye, new_id)
    assert imported.is_published is False
    assert imported.organization_id == target.org_id
    assert imported.created_by_user_id == target.user_id
    for model in (Station, Challenge):
        rows = (await db_session.scalars(select(model).where(model.organization_id == target.org_id))).all()
        assert len(rows) == (2 if model is Station else 3)
        assert {row.created_by_user_id for row in rows} == {target.user_id}
    # Each station and task has its own copies: rallye 1, stations 3 with the title image, tasks 2.
    keys = _objects(target.org_id)
    assert len(keys) == 6
    assert sum("/stations/" in key for key in keys) == 1
    (event,) = [event for event in audit_events if event["event"] == "content_imported"]
    assert event["target"] == {"entity": "rallye", "id": str(new_id)}
    assert event["counts"] == {"stations": 2, "challenges": 3, "images": 4}
    assert event["organization_id"] == target.org_id
    assert event["actor"]["user_id"] == str(target.user_id)


@pytest.mark.asyncio
async def test_the_preview_tells_what_would_be_created(
    client: AsyncClient, db_session: AsyncSession, audit_events: list[dict]
):
    source = await _target(db_session, "source-org")
    target = await _target(db_session)
    rallye = await _source_rallye(db_session, source)
    data, _archive, _content = await _export(client, source, "rallye", rallye.id)
    audit_events.clear()

    response = await _post(client, target, data, preview=True)

    assert response.status_code == 200, response.text
    assert response.json() == {
        "kind": "rallye",
        "title": {"de": "Rundgang", "en": "Walk", "uk": "Прогулянка"},
        "stations": 2,
        "challenges": 3,
        "images": 4,
        "languages": ["ar", "de", "en", "uk"],
        "languages_not_enabled": ["ar", "en", "uk"],
    }
    assert await _state(db_session, target) == NOTHING
    (event,) = audit_events
    # Counts only, and no text of the file.
    assert sorted(event) == ["actor", "counts", "event", "organization_id", "target"]
    assert event["event"] == "content_import_previewed"
    assert event["target"] == {"entity": "rallye"}
    assert event["counts"] == {"stations": 2, "challenges": 3, "images": 4}
    assert event["organization_id"] == target.org_id
    assert event["actor"]["user_id"] == str(target.user_id)


@pytest.mark.asyncio
async def test_scoring_fields_within_the_limits_are_kept(client: AsyncClient, db_session: AsyncSession):
    target = await _target(db_session)
    rules = {"max_points": 0, "time_bonus": 2**31 - 1, "options": ["A", ""], "correct_option": "A"}

    response = await _post(client, target, _file("challenge", _quiz(**rules)))

    assert response.status_code == 201, response.text
    created = await db_session.get(Challenge, UUID(response.json()["id"]))
    assert created.scoring_rules == rules


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "content", "model", "counts"),
    [
        ("station", _station(title={"fr": "Gare"}), Station, {"stations": 1, "challenges": 0, "images": 0}),
        ("challenge", _challenge(title={"fr": "Tâche"}), Challenge, {"stations": 0, "challenges": 1, "images": 0}),
        ("rallye", _rallye([], title={"fr": "Vide"}), Rallye, {"stations": 0, "challenges": 0, "images": 0}),
    ],
)
async def test_each_kind_is_created_with_its_languages(
    client: AsyncClient,
    db_session: AsyncSession,
    audit_events: list[dict],
    kind: str,
    content: dict,
    model: type,
    counts: dict,
):
    target = await _target(db_session, role=UserRole.ORG_ADMIN)

    response = await _post(client, target, _file(kind, content))

    assert response.status_code == 201, response.text
    assert response.json()["kind"] == kind
    created = await db_session.get(model, UUID(response.json()["id"]))
    # The language is not enabled in the organization, and it stays. The title stays as it is.
    assert created.title == content["title"]
    assert audit_events[0]["counts"] == counts


# All or nothing


def _two_images() -> bytes:
    content = _station(description={"de": '<img src="images/a.png"><img src="images/b.png">'})
    content["challenges"] = [_challenge()]
    return _file("rallye", _rallye([content]), {"images/a.png": _image("red"), "images/b.png": _image("blue")})


def _fail_at_second_put(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    real_put = content_import._put
    keys: list[str] = []

    def put(key: str, data: bytes, content_type: str) -> None:
        keys.append(key)
        real_put(key, data, content_type)
        # After the write, as when only the answer of the store is lost.
        if len(keys) == 2:
            raise RuntimeError("store down")

    monkeypatch.setattr(content_import, "_put", put)
    return keys


@pytest.mark.asyncio
async def test_a_failing_store_leaves_nothing(
    client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch, audit_events: list[dict]
):
    target = await _target(db_session)
    keys = _fail_at_second_put(monkeypatch)

    with pytest.raises(RuntimeError, match="store down"):
        await _post(client, target, _two_images())

    assert len(keys) == 2
    assert await _state(db_session, target) == NOTHING
    assert audit_events == []


@pytest.mark.asyncio
async def test_a_failing_cleanup_does_not_hide_the_first_error(
    client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
):
    target = await _target(db_session)
    _fail_at_second_put(monkeypatch)

    def delete(_key: str) -> bool:
        raise OSError("cleanup down")

    monkeypatch.setattr(content_import, "delete_file", delete)

    with pytest.raises(RuntimeError, match="store down"):
        await _post(client, target, _two_images())


@pytest.mark.asyncio
async def test_a_failing_commit_leaves_nothing(
    client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch, audit_events: list[dict]
):
    target = await _target(db_session)
    real_commit = db_session.commit

    async def commit() -> None:
        # Only the commit that would keep the new content fails.
        if await db_session.scalar(select(func.count(Rallye.id))):
            raise RuntimeError("commit failed")
        await real_commit()

    monkeypatch.setattr(db_session, "commit", commit)

    with pytest.raises(RuntimeError, match="commit failed"):
        await _post(client, target, _two_images())

    assert await _state(db_session, target) == NOTHING
    assert audit_events == []


def _commit_and_lose_the_answer(db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch, error: Exception) -> None:
    """The commit of the new content reaches the database, and the caller gets an error."""
    real_commit = db_session.commit

    async def commit() -> None:
        new_content = await db_session.scalar(select(func.count(Rallye.id)))
        await real_commit()
        if new_content:
            raise error

    monkeypatch.setattr(db_session, "commit", commit)


@pytest.mark.asyncio
async def test_a_commit_whose_answer_is_lost_keeps_the_content_and_its_images(
    client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch, audit_events: list[dict]
):
    target = await _target(db_session)
    lost = DBAPIError("COMMIT", {}, Exception("connection is closed"), connection_invalidated=True)
    _commit_and_lose_the_answer(db_session, monkeypatch, lost)

    response = await _post(client, target, _two_images())

    assert response.status_code == 201, response.text
    assert len(_objects(target.org_id)) == 2
    assert await db_session.scalar(select(func.count(Rallye.id))) == 1
    assert [event["event"] for event in audit_events] == ["content_imported"]


@pytest.mark.asyncio
@pytest.mark.parametrize("lookup_fails", [False, True])
async def test_the_images_stay_when_nobody_can_say_whether_the_commit_came_through(
    client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    audit_events: list[dict],
    lookup_fails: bool,
):
    """The connection is lost. The content is not there (yet), or the database does not answer the question."""
    target = await _target(db_session)
    real_commit = db_session.commit

    async def commit() -> None:
        if await db_session.scalar(select(func.count(Rallye.id))):
            raise DBAPIError("COMMIT", {}, Exception("connection is closed"), connection_invalidated=not lookup_fails)
        await real_commit()

    async def no_answer(*_args: object) -> bool:
        raise OSError("database down")

    monkeypatch.setattr(db_session, "commit", commit)
    if lookup_fails:
        monkeypatch.setattr(content_import, "_is_committed", no_answer)

    with pytest.raises(DBAPIError):
        await _post(client, target, _two_images())

    assert len(_objects(target.org_id)) == 2
    assert audit_events == []


@pytest.mark.asyncio
async def test_a_cancel_during_the_commit_keeps_what_was_committed(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
):
    target = await _target(db_session)
    real_commit = db_session.commit
    committing, release = asyncio.Event(), asyncio.Event()

    async def commit() -> None:
        committing.set()
        await release.wait()
        await real_commit()

    monkeypatch.setattr(db_session, "commit", commit)
    task = asyncio.create_task(
        content_import.import_content(db_session, io.BytesIO(_two_images()), target.org_id, target.slug, target.user_id)
    )
    await asyncio.wait_for(committing.wait(), timeout=30)

    try:
        await _cancel_while_blocked(task)
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert len(_objects(target.org_id)) == 2
    assert await db_session.scalar(select(func.count(Rallye.id))) == 1


@pytest.mark.asyncio
async def test_a_cancelled_import_leaves_nothing(db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch):
    target = await _target(db_session)
    real_images = content_import._images
    stored_all = asyncio.Event()

    async def images(*args) -> None:
        await real_images(*args)
        stored_all.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(content_import, "_images", images)
    task = asyncio.create_task(
        content_import.import_content(db_session, io.BytesIO(_two_images()), target.org_id, target.slug, target.user_id)
    )
    await asyncio.wait_for(stored_all.wait(), timeout=30)
    assert len(_objects(target.org_id)) == 2

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert await _state(db_session, target) == NOTHING


async def _cancel_while_blocked(task: asyncio.Task) -> None:
    """Cancel a task twice. It must not end while its work is blocked."""
    for _ in range(2):
        task.cancel()
        # A bound for the failing case only. A correct task never ends inside it.
        done, _pending = await asyncio.wait([task], timeout=0.5)
        assert not done


@pytest.mark.asyncio
async def test_a_cancel_during_a_write_waits_for_the_write(db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch):
    target = await _target(db_session)
    real_put = content_import._put
    loop = asyncio.get_running_loop()
    writing = asyncio.Event()
    release = threading.Event()
    written: list[str] = []

    def put(key: str, data: bytes, content_type: str) -> None:
        loop.call_soon_threadsafe(writing.set)
        assert release.wait(timeout=30)
        real_put(key, data, content_type)
        written.append(key)

    monkeypatch.setattr(content_import, "_put", put)
    task = asyncio.create_task(
        content_import.import_content(db_session, io.BytesIO(_two_images()), target.org_id, target.slug, target.user_id)
    )
    await asyncio.wait_for(writing.wait(), timeout=30)

    try:
        await _cancel_while_blocked(task)
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert len(written) == 1
    assert await _state(db_session, target) == NOTHING


@pytest.mark.asyncio
async def test_a_cancel_during_the_cleanup_does_not_stop_it(db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch):
    target = await _target(db_session)
    _fail_at_second_put(monkeypatch)
    real_rollback = db_session.rollback
    cleaning = asyncio.Event()
    release = asyncio.Event()

    async def rollback() -> None:
        cleaning.set()
        await release.wait()
        await real_rollback()

    monkeypatch.setattr(db_session, "rollback", rollback)
    task = asyncio.create_task(
        content_import.import_content(db_session, io.BytesIO(_two_images()), target.org_id, target.slug, target.user_id)
    )
    await asyncio.wait_for(cleaning.wait(), timeout=30)

    try:
        await _cancel_while_blocked(task)
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert await _state(db_session, target) == NOTHING


# Who may import


@pytest.mark.asyncio
@pytest.mark.parametrize("role", [UserRole.GUEST, UserRole.PARTICIPANT, UserRole.COORDINATOR])
async def test_the_import_needs_the_creator_role(client: AsyncClient, db_session: AsyncSession, role: UserRole):
    target = await _target(db_session, role=role)

    for preview in (True, False):
        response = await _post(client, target, _raw(GOOD), preview=preview)
        assert response.status_code == 403
    assert await _state(db_session, target) == NOTHING


@pytest.mark.asyncio
async def test_the_import_needs_a_session_of_the_organization(client: AsyncClient, db_session: AsyncSession):
    target = await _target(db_session)
    other = await _target(db_session, "other-org")
    files = {"file": ("content.zip", _raw(GOOD), "application/zip")}

    for suffix in ("", "/preview"):
        path = f"/api/orgs/{target.slug}/content/import{suffix}"
        assert (await client.post(path, files=files)).status_code == 401
        assert (await client.post(path, files=files, headers=other.headers)).status_code == 403
    assert await _state(db_session, target) == NOTHING
    assert await _state(db_session, other) == NOTHING


@pytest.mark.asyncio
@pytest.mark.parametrize(("preview", "limit"), [(True, 20), (False, 10)])
async def test_the_import_has_a_rate_limit(client: AsyncClient, db_session: AsyncSession, preview: bool, limit: int):
    target = await _target(db_session)

    codes = [(await _post(client, target, b"x", preview=preview)).status_code for _ in range(limit + 1)]

    assert codes == [415] * limit + [429]
