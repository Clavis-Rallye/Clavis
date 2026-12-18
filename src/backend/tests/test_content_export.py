"""
A rallye, a station or a task exported as one file.

The file is a ZIP with ``content.json`` and the images of the texts. It moves
content between organizations and installations, so it holds the content and
nothing else: no id, no organization, no person, no run.
"""

import io
import json
import os
import zipfile
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.tokens import create_access_token
from app.config import settings
from app.models.challenge import ChallengeType
from app.models.station import Station
from app.models.user import UserRole
from app.repositories.challenge import ChallengeRepository
from app.repositories.rallye import RallyeRepository
from app.repositories.station import StationRepository
from app.routers import content_transfer as content_transfer_router
from app.schemas.content_transfer import ContentDocument
from app.storage import ensure_bucket, get_minio_client
from tests.factories import (
    create_test_challenge,
    create_test_organization,
    create_test_rallye,
    create_test_station,
    create_test_user,
    link_challenge_to_rallye_station,
    link_station_to_rallye,
)

# The export copies the stored bytes and never decodes them, so a few bytes stand for an image.
PNG = b"\x89PNG\r\n\x1a\n" + b"png-bytes"
JPEG = b"\xff\xd8\xff" + b"jpeg-bytes"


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


async def _creator(db: AsyncSession, slug: str = "export-org"):
    org = await create_test_organization(db, name=f"Organisation {slug}", slug=slug, languages=["de"])
    creator = await create_test_user(
        db,
        email=f"c-{slug}@example.com",
        display_name=f"Creator of {slug}",
        role=UserRole.CREATOR,
        organization_id=org.id,
    )
    token = create_access_token(user_id=creator.id, role=creator.role.value, organization_id=org.id)
    return org, creator, {"access_token": token}


def _store(key: str, data: bytes, content_type: str = "image/png") -> str:
    get_minio_client().put_object(
        bucket_name=settings.storage.bucket,
        object_name=key,
        data=io.BytesIO(data),
        length=len(data),
        content_type=content_type,
    )
    return key


def _media(org, data: bytes = PNG, content_type: str = "image/png") -> str:
    """Store an image of a rich text and return the address a text carries."""
    key = _store(f"{org.id}/media/{uuid4()}_bild", data, content_type)
    return f"/api/orgs/{org.slug}/media/{key}"


def _open(response) -> tuple[zipfile.ZipFile, dict]:
    assert response.status_code == 200, response.text
    archive = zipfile.ZipFile(io.BytesIO(response.content))
    return archive, json.loads(archive.read("content.json").decode("utf-8"))


async def _export(client: AsyncClient, org, cookies, kind: str, entity_id):
    return await client.get(f"/api/orgs/{org.slug}/{kind}s/{entity_id}/export", cookies=cookies)


async def _set_station(db: AsyncSession, station, **values) -> None:
    await db.execute(update(Station).where(Station.id == station.id).values(**values))
    await db.commit()


async def _full_rallye(db: AsyncSession, org, creator):
    """A rallye with two stations in an order unlike their creation, and two tasks in the first of them."""
    rallye = await create_test_rallye(
        db,
        org,
        title={"de": "Stadtrundgang", "en": "City walk", "uk": "Прогулянка"},
        description={"de": "<p>Beschreibung</p>", "en": "<p>Description</p>"},
    )
    second = await create_test_station(db, org, title={"de": "Zweite"}, created_by_user_id=creator.id)
    first = await create_test_station(
        db,
        org,
        title={"de": "Erste", "en": "First"},
        description={"de": "<p>Ort</p>", "en": "<p>Place</p>"},
        address="Marktplatz 1",
        created_by_user_id=creator.id,
    )
    tips = {
        "header": {"de": "<p>Tipps</p>", "en": "<p>Tips</p>"},
        "links": [{"label": {"de": "Seite", "en": "Page"}, "url": "https://example.com/page"}],
    }
    await _set_station(db, first, tips=tips)
    quiz = await create_test_challenge(
        db,
        org,
        challenge_type=ChallengeType.QUIZ,
        title={"de": "Fluss", "en": "River"},
        instructions={"de": "<p>Welcher?</p>", "en": "<p>Which?</p>"},
        scoring_rules={"max_points": 5, "options": ["A", "B"], "correct_option": "A", "auto_approve": True},
        time_estimate_minutes=4,
        suggested_solution="<p>A</p>",
        created_by_user_id=creator.id,
    )
    photo = await create_test_challenge(db, org, challenge_type=ChallengeType.PHOTO, title={"de": "Foto"})
    first_link = await link_station_to_rallye(db, org, rallye, first, sort_order=0)
    await link_station_to_rallye(db, org, rallye, second, sort_order=1)
    await link_challenge_to_rallye_station(db, org, first_link, photo, sort_order=1)
    await link_challenge_to_rallye_station(db, org, first_link, quiz, sort_order=0)
    return rallye, [first, second], [quiz, photo]


@pytest.mark.asyncio
async def test_a_rallye_export_holds_every_field_in_its_order(client: AsyncClient, db_session: AsyncSession):
    org, creator, cookies = await _creator(db_session)
    rallye, _stations, _challenges = await _full_rallye(db_session, org, creator)

    archive, content = _open(await _export(client, org, cookies, "rallye", rallye.id))

    assert archive.namelist() == ["content.json"]
    ContentDocument.model_validate(content)
    assert sorted(content) == ["format", "kind", "rallye", "version"]
    assert (content["format"], content["version"], content["kind"]) == ("clavis-content", 1, "rallye")
    exported = content["rallye"]
    assert sorted(exported) == ["description", "stations", "title"]
    assert exported["title"] == {"de": "Stadtrundgang", "en": "City walk", "uk": "Прогулянка"}
    assert exported["description"] == {"de": "<p>Beschreibung</p>", "en": "<p>Description</p>"}
    first, second = exported["stations"]
    assert first == {
        "title": {"de": "Erste", "en": "First"},
        "description": {"de": "<p>Ort</p>", "en": "<p>Place</p>"},
        "address": "Marktplatz 1",
        "location_lat": 48.3705,
        "location_lng": 10.8978,
        "tips": {
            "header": {"de": "<p>Tipps</p>", "en": "<p>Tips</p>"},
            "links": [{"label": {"de": "Seite", "en": "Page"}, "url": "https://example.com/page"}],
        },
        "title_image": None,
        "challenges": first["challenges"],
    }
    assert second["title"] == {"de": "Zweite"}
    assert second["tips"] is None
    assert second["challenges"] == []
    quiz, photo = first["challenges"]
    assert quiz == {
        "challenge_type": "quiz",
        "title": {"de": "Fluss", "en": "River"},
        "instructions": {"de": "<p>Welcher?</p>", "en": "<p>Which?</p>"},
        "scoring_rules": {"max_points": 5, "options": ["A", "B"], "correct_option": "A", "auto_approve": True},
        "time_estimate_minutes": 4,
        "suggested_solution": "<p>A</p>",
    }
    assert photo["title"] == {"de": "Foto"}


@pytest.mark.asyncio
async def test_a_station_export_has_no_tasks(client: AsyncClient, db_session: AsyncSession):
    org, creator, cookies = await _creator(db_session)
    _rallye, stations, _challenges = await _full_rallye(db_session, org, creator)

    _archive, content = _open(await _export(client, org, cookies, "station", stations[0].id))

    assert sorted(content) == ["format", "kind", "station", "version"]
    assert content["kind"] == "station"
    assert content["station"]["title"] == {"de": "Erste", "en": "First"}
    assert content["station"]["tips"]["links"][0]["url"] == "https://example.com/page"
    assert content["station"]["challenges"] == []


@pytest.mark.asyncio
async def test_a_task_export(client: AsyncClient, db_session: AsyncSession):
    org, creator, cookies = await _creator(db_session)
    _rallye, _stations, challenges = await _full_rallye(db_session, org, creator)

    _archive, content = _open(await _export(client, org, cookies, "challenge", challenges[0].id))

    assert sorted(content) == ["challenge", "format", "kind", "version"]
    assert content["kind"] == "challenge"
    assert content["challenge"]["title"] == {"de": "Fluss", "en": "River"}
    assert content["challenge"]["suggested_solution"] == "<p>A</p>"


@pytest.mark.asyncio
async def test_only_scoring_rules_of_the_type_go_out(client: AsyncClient, db_session: AsyncSession):
    org, _creator_user, cookies = await _creator(db_session)
    challenge = await create_test_challenge(
        db_session, org, scoring_rules={"max_points": 3, "reviewer_id": str(org.id)}
    )

    _archive, content = _open(await _export(client, org, cookies, "challenge", challenge.id))

    assert content["challenge"]["scoring_rules"] == {"max_points": 3}


@pytest.mark.asyncio
async def test_whole_points_go_out_and_come_back(client: AsyncClient, db_session: AsyncSession):
    org, _creator_user, cookies = await _creator(db_session)
    rules = {"max_points": 3, "time_bonus": 1}
    challenge = await create_test_challenge(db_session, org, scoring_rules=rules)

    response = await _export(client, org, cookies, "challenge", challenge.id)
    _archive, content = _open(response)
    imported = await client.post(
        f"/api/orgs/{org.slug}/content/import",
        files={"file": ("content.zip", response.content, "application/zip")},
        cookies=cookies,
    )

    assert content["challenge"]["scoring_rules"] == rules
    assert imported.status_code == 201, imported.text
    created = await ChallengeRepository(db_session, org.id).get_by_id(UUID(imported.json()["id"]))
    assert created.scoring_rules == rules


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["rallye", "challenge"])
@pytest.mark.parametrize(
    ("challenge_type", "rules"),
    [
        pytest.param(ChallengeType.TEXT, {"max_points": "5"}, id="text-as-points"),
        pytest.param(ChallengeType.TEXT, {"time_bonus": None}, id="no-bonus-value"),
        pytest.param(ChallengeType.TEXT, {"max_points": 2.5}, id="decimal-points"),
        pytest.param(ChallengeType.TEXT, {"time_bonus": 0.5}, id="decimal-bonus"),
        pytest.param(ChallengeType.QUIZ, {"max_points": 1, "options": "A"}, id="options-as-text"),
        pytest.param(ChallengeType.QUIZ, {"auto_approve": True}, id="no-correct-option"),
    ],
)
async def test_scoring_rules_that_the_import_would_refuse_are_refused(
    client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    audit_events: list[dict],
    kind: str,
    challenge_type: ChallengeType,
    rules: dict,
):
    org, _creator_user, cookies = await _creator(db_session)
    rallye = await create_test_rallye(db_session, org)
    station = await create_test_station(db_session, org)
    challenge = await create_test_challenge(db_session, org, challenge_type=challenge_type, scoring_rules=rules)
    link = await link_station_to_rallye(db_session, org, rallye, station)
    await link_challenge_to_rallye_station(db_session, org, link, challenge)

    def no_archive(*_args, **_kwargs):
        raise AssertionError("No ZIP is written for this content")

    monkeypatch.setattr(content_transfer_router, "write_archive", no_archive)

    response = await _export(client, org, cookies, kind, rallye.id if kind == "rallye" else challenge.id)

    assert response.status_code == 422, response.text
    assert response.json()["error_code"] == "CONTENT_TRANSFER_INVALID"
    assert audit_events == []


@pytest.mark.asyncio
async def test_images_go_into_the_file(client: AsyncClient, db_session: AsyncSession):
    org, creator, cookies = await _creator(db_session)
    shared = _media(org)
    second = _media(org, JPEG, "image/jpeg")
    title_key = _store(f"{org.id}/stations/{uuid4()}/cover.png", PNG + b"-title")
    rallye = await create_test_rallye(db_session, org, description={"de": f'<p>A</p><img src="{shared}">'})
    station = await create_test_station(db_session, org, description={"de": f'<img src="{shared}" alt="Turm">'})
    await _set_station(db_session, station, title_image_key=title_key, tips={"header": {"de": f'<img src="{second}">'}})
    challenge = await create_test_challenge(
        db_session,
        org,
        instructions={"de": f'<figure data-width="50"><img src="{second}"><figcaption>Bild</figcaption></figure>'},
        suggested_solution=f'<p>Siehe</p><img src="{shared}">',
    )
    link = await link_station_to_rallye(db_session, org, rallye, station)
    await link_challenge_to_rallye_station(db_session, org, link, challenge)

    archive, content = _open(await _export(client, org, cookies, "rallye", rallye.id))

    exported = content["rallye"]
    exported_station = exported["stations"][0]
    exported_challenge = exported_station["challenges"][0]
    images = sorted(name for name in archive.namelist() if name != "content.json")
    assert len(images) == 3
    by_bytes = {archive.read(name): name for name in images}
    shared_path, second_path, title_path = by_bytes[PNG], by_bytes[JPEG], by_bytes[PNG + b"-title"]
    assert all(name.startswith("images/000") for name in images)
    assert shared_path.endswith(".png") and second_path.endswith(".jpg") and title_path.endswith(".png")
    assert exported["description"] == {"de": f'<p>A</p><img src="{shared_path}">'}
    assert exported_station["description"] == {"de": f'<img src="{shared_path}" alt="Turm">'}
    assert exported_station["title_image"] == title_path
    assert exported_station["tips"]["header"] == {"de": f'<img src="{second_path}">'}
    assert exported_challenge["instructions"] == {
        "de": f'<figure data-width="50"><img src="{second_path}"><figcaption>Bild</figcaption></figure>'
    }
    assert exported_challenge["suggested_solution"] == f'<p>Siehe</p><img src="{shared_path}">'
    for name in images:
        assert archive.getinfo(name).compress_type == zipfile.ZIP_STORED


@pytest.mark.asyncio
async def test_an_image_that_cannot_be_read_is_dropped(client: AsyncClient, db_session: AsyncSession):
    org, _creator_user, cookies = await _creator(db_session)
    other, _other_user, _ = await _creator(db_session, "other-org")
    foreign = _media(other)
    foreign_key = foreign.split("/media/", 1)[1]
    submission_key = _store(f"{org.id}/submissions/{uuid4()}_photo.png", PNG)
    gone = f"/api/orgs/{org.slug}/media/{org.id}/media/{uuid4()}_gone"
    # Each of these addresses names no image that this export may read.
    addresses = [
        gone,
        foreign,
        f"/api/orgs/{org.slug}/media/{foreign_key}",
        f"/api/orgs/{org.slug}/media/{submission_key}",
        "https://tracker.example.com/pixel.png",
    ]
    visible = f"<p>Adresse: /api/orgs/{org.slug}/media/</p>"
    text = visible + "".join(f'<figure><img src="{src}"><figcaption>weg</figcaption></figure>' for src in addresses)
    challenge = await create_test_challenge(db_session, org, instructions={"de": text, "en": "Plain\ntext"})

    archive, content = _open(await _export(client, org, cookies, "challenge", challenge.id))

    assert archive.namelist() == ["content.json"]
    assert content["challenge"]["instructions"] == {"de": visible, "en": "Plain\ntext"}


@pytest.mark.asyncio
async def test_a_missing_title_image_is_null(client: AsyncClient, db_session: AsyncSession):
    org, _creator_user, cookies = await _creator(db_session)
    station = await create_test_station(db_session, org)
    await _set_station(db_session, station, title_image_key=f"{org.id}/stations/{station.id}/gone.png")

    archive, content = _open(await _export(client, org, cookies, "station", station.id))

    assert archive.namelist() == ["content.json"]
    assert content["station"]["title_image"] is None


@pytest.mark.asyncio
async def test_nothing_internal_goes_out(client: AsyncClient, db_session: AsyncSession):
    org, creator, cookies = await _creator(db_session, "secret-slug")
    rallye, stations, challenges = await _full_rallye(db_session, org, creator)
    image = _media(org)
    title_key = _store(f"{org.id}/stations/{stations[0].id}/cover.png", PNG + b"-title")
    await _set_station(db_session, stations[0], title_image_key=title_key, description={"de": f'<img src="{image}">'})

    archive, _content = _open(await _export(client, org, cookies, "rallye", rallye.id))

    raw = archive.read("content.json").decode("utf-8")
    ids = [org.id, creator.id, rallye.id, *(s.id for s in stations), *(c.id for c in challenges)]
    for internal in [*map(str, ids), org.slug, org.name, creator.display_name, creator.email]:
        assert internal not in raw
    for key in ("is_published", "created_at", "created_by", "organization", "_key"):
        assert key not in raw


@pytest.mark.asyncio
@pytest.mark.parametrize("role", [UserRole.GUEST, UserRole.PARTICIPANT, UserRole.COORDINATOR])
async def test_the_export_needs_the_creator_role(client: AsyncClient, db_session: AsyncSession, role: UserRole):
    org, creator, _cookies = await _creator(db_session)
    rallye, stations, challenges = await _full_rallye(db_session, org, creator)
    user = await create_test_user(db_session, email="low@example.com", role=role, organization_id=org.id)
    token = create_access_token(user_id=user.id, role=user.role.value, organization_id=org.id)

    for kind, entity in (("rallye", rallye), ("station", stations[0]), ("challenge", challenges[0])):
        response = await _export(client, org, {"access_token": token}, kind, entity.id)
        assert response.status_code == 403, kind


@pytest.mark.asyncio
async def test_an_org_admin_may_export(client: AsyncClient, db_session: AsyncSession):
    org, _creator_user, _cookies = await _creator(db_session)
    admin = await create_test_user(db_session, email="a@example.com", role=UserRole.ORG_ADMIN, organization_id=org.id)
    token = create_access_token(user_id=admin.id, role=admin.role.value, organization_id=org.id)
    rallye = await create_test_rallye(db_session, org)

    response = await _export(client, org, {"access_token": token}, "rallye", rallye.id)

    assert response.status_code == 200


@pytest.mark.asyncio
async def test_the_export_needs_a_session(client: AsyncClient, db_session: AsyncSession):
    org, _creator_user, _cookies = await _creator(db_session)
    rallye = await create_test_rallye(db_session, org)

    response = await client.get(f"/api/orgs/{org.slug}/rallyes/{rallye.id}/export")

    assert response.status_code == 401


@pytest.mark.asyncio
async def test_another_organization_stays_closed(client: AsyncClient, db_session: AsyncSession):
    org, creator, cookies = await _creator(db_session)
    other, other_creator, other_cookies = await _creator(db_session, "other-org")
    rallye, stations, challenges = await _full_rallye(db_session, org, creator)

    for kind, entity in (("rallye", rallye), ("station", stations[0]), ("challenge", challenges[0])):
        by_id = await _export(client, other, other_cookies, kind, entity.id)
        assert by_id.status_code == 404, kind
        by_slug = await _export(client, org, other_cookies, kind, entity.id)
        assert by_slug.status_code == 403, kind


@pytest.mark.asyncio
async def test_an_archived_item_is_not_found(client: AsyncClient, db_session: AsyncSession):
    org, creator, cookies = await _creator(db_session)
    rallye, stations, challenges = await _full_rallye(db_session, org, creator)
    await StationRepository(db_session, org.id).soft_delete(stations[1].id)
    await ChallengeRepository(db_session, org.id).soft_delete(challenges[1].id)
    await db_session.commit()

    _archive, content = _open(await _export(client, org, cookies, "rallye", rallye.id))
    assert [s["title"]["de"] for s in content["rallye"]["stations"]] == ["Erste"]
    assert [c["title"]["de"] for c in content["rallye"]["stations"][0]["challenges"]] == ["Fluss"]

    await RallyeRepository(db_session, org.id).soft_delete(rallye.id)
    await db_session.commit()
    for kind, entity in (("rallye", rallye), ("station", stations[1]), ("challenge", challenges[1])):
        response = await _export(client, org, cookies, kind, entity.id)
        assert response.status_code == 404, kind


@pytest.mark.asyncio
async def test_the_export_has_a_rate_limit(client: AsyncClient, db_session: AsyncSession):
    org, _creator_user, cookies = await _creator(db_session)

    kinds = ["rallye", "station", "challenge"]
    codes = [(await _export(client, org, cookies, kinds[i % 3], uuid4())).status_code for i in range(31)]

    # One count for every kind and id.
    assert codes == [404] * 30 + [429]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("limit", "images", "size"),
    [
        ("max_files", 2, 10),
        ("max_unpacked_mb", 2, 700 * 1024),
        ("max_file_mb", 1, 1100 * 1024),
        ("max_json_mb", 0, 0),
    ],
)
async def test_an_export_above_a_limit_is_refused(
    client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    audit_events: list[dict],
    limit: str,
    images: int,
    size: int,
):
    org, _creator_user, cookies = await _creator(db_session)
    # Random bytes, so no compression can make the file small.
    text = "".join(f'<img src="{_media(org, os.urandom(size))}">' for _ in range(images))
    if not images:
        text = "<p>" + "a" * (1100 * 1024) + "</p>"
    rallye = await create_test_rallye(db_session, org, description={"de": text})
    monkeypatch.setattr(settings.content_transfer, limit, 2 if limit == "max_files" else 1)

    response = await _export(client, org, cookies, "rallye", rallye.id)

    assert response.status_code == 413, response.text
    assert response.json()["error_code"] == "CONTENT_TRANSFER_TOO_LARGE"
    assert audit_events == []


_TOO_MANY_LANGUAGES = {f"d{chr(97 + n // 26)}{chr(97 + n % 26)}": "x" for n in range(51)}


async def _too_many(db: AsyncSession, org, what: str):
    """A rallye above one structural limit of the import, as the normal routes can store it."""
    if what == "languages":
        return await create_test_rallye(db, org, title=_TOO_MANY_LANGUAGES)
    rallye = await create_test_rallye(db, org)
    if what == "stations":
        for number in range(201):
            station = await create_test_station(db, org)
            await link_station_to_rallye(db, org, rallye, station, sort_order=number)
        return rallye
    station = await create_test_station(db, org)
    link = await link_station_to_rallye(db, org, rallye, station)
    if what == "tasks":
        for number in range(201):
            challenge = await create_test_challenge(db, org)
            await link_challenge_to_rallye_station(db, org, link, challenge, sort_order=number)
    elif what == "links":
        entry = {"label": {"de": "Seite"}, "url": "https://example.com"}
        await _set_station(db, station, tips={"header": {"de": "Tipps"}, "links": [entry] * 11})
    else:
        rules = {"options": [""] * 500_000}
        challenge = await create_test_challenge(db, org, challenge_type=ChallengeType.QUIZ, scoring_rules=rules)
        await link_challenge_to_rallye_station(db, org, link, challenge)
    return rallye


@pytest.mark.asyncio
@pytest.mark.parametrize("what", ["stations", "tasks", "links", "languages", "values"])
async def test_an_export_that_the_import_would_refuse_is_refused(
    client: AsyncClient, db_session: AsyncSession, audit_events: list[dict], what: str
):
    org, _creator_user, cookies = await _creator(db_session)
    rallye = await _too_many(db_session, org, what)

    response = await _export(client, org, cookies, "rallye", rallye.id)

    assert response.status_code == 413, response.text
    assert response.json()["error_code"] == "CONTENT_TRANSFER_TOO_LARGE"
    assert audit_events == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("title", "file_name"),
    [
        ({"de": "Über die Straße: Teil 2!"}, "clavis-rallye-ueber-die-strasse-teil-2.zip"),
        ({"en": "Café"}, "clavis-rallye-cafe.zip"),
        ({"de": "123 !?"}, "clavis-rallye-export.zip"),
        ({"uk": "Прогулянка"}, "clavis-rallye-export.zip"),
        ({"uk": "Прогулянка", "de": "Rundgang"}, "clavis-rallye-rundgang.zip"),
        ({"de": "a" * 200}, f"clavis-rallye-{'a' * 62}.zip"),
    ],
)
async def test_the_answer_and_its_file_name(
    client: AsyncClient, db_session: AsyncSession, title: dict[str, str], file_name: str
):
    org, _creator_user, cookies = await _creator(db_session)
    rallye = await create_test_rallye(db_session, org, title=title)

    response = await _export(client, org, cookies, "rallye", rallye.id)

    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "application/zip"
    assert response.headers["content-disposition"] == f'attachment; filename="{file_name}"'
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["cache-control"] == "no-store"
    assert int(response.headers["content-length"]) == len(response.content)
    assert len(file_name) <= 80


@pytest.mark.asyncio
async def test_each_export_writes_one_audit_event(
    client: AsyncClient, db_session: AsyncSession, audit_events: list[dict]
):
    org, creator, cookies = await _creator(db_session)
    rallye, stations, challenges = await _full_rallye(db_session, org, creator)

    for kind, entity in (("rallye", rallye), ("station", stations[0]), ("challenge", challenges[0])):
        assert (await _export(client, org, cookies, kind, entity.id)).status_code == 200

    assert [event["event"] for event in audit_events] == ["content_exported"] * 3
    assert [event["target"] for event in audit_events] == [
        {"entity": "rallye", "id": str(rallye.id)},
        {"entity": "station", "id": str(stations[0].id)},
        {"entity": "challenge", "id": str(challenges[0].id)},
    ]
    assert [event["counts"] for event in audit_events] == [
        {"stations": 2, "challenges": 2, "images": 0},
        {"stations": 1, "challenges": 0, "images": 0},
        {"stations": 0, "challenges": 1, "images": 0},
    ]
    assert {event["organization_id"] for event in audit_events} == {org.id}
    assert audit_events[0]["actor"]["user_id"] == str(creator.id)
