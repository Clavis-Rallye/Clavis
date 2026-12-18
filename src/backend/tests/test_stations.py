"""
Integration tests for the library Station endpoints + rallye<->station composition.

Stations live in the organization-wide library. They are created standalone via
`POST /stations` or created-and-linked via `POST /rallyes/{rid}/stations`, and are
composed into rallyes by reference. Per-rallye ordering lives on the rallye_stations
link (exposed as `sort_order` on the composition response, NOT on the station itself).
"""

from unittest.mock import MagicMock
from uuid import UUID

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.user import UserRole
from app.routers import stations as stations_router
from tests.factories import (
    create_test_challenge,
    create_test_rallye,
    create_test_station,
    create_test_user,
    create_test_user_with_org,
    get_auth_headers,
    link_challenge_to_rallye_station,
    link_station_to_rallye,
)


async def _make_rallye(client: AsyncClient, org_slug: str, headers: dict) -> str:
    resp = await client.post(
        f"/api/orgs/{org_slug}/rallyes/",
        headers=headers,
        json={"title": {"de": "Test Rallye"}, "description": {"de": "Test"}},
    )
    assert resp.status_code == 201
    return resp.json()["id"]


@pytest.mark.asyncio
async def test_create_station_with_multilingual_content(client: AsyncClient, db_session: AsyncSession):
    """Creating a station under a rallye returns the link + nested library station."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    creator_headers = get_auth_headers(creator)
    rallye_id = await _make_rallye(client, org.slug, creator_headers)

    response = await client.post(
        f"/api/orgs/{org.slug}/rallyes/{rallye_id}/stations",
        headers=creator_headers,
        json={
            "title": {"de": "Rathaus", "en": "City Hall"},
            "description": {"de": "Das historische Rathaus", "en": "The historic city hall"},
            "address": "Rathausplatz 1, 86150 Augsburg",
            "location_lat": 48.3705,
            "location_lng": 10.8978,
        },
    )
    assert response.status_code == 201
    data = response.json()

    assert data["rallye_id"] == rallye_id
    assert data["sort_order"] == 0
    station = data["station"]
    assert station["title"] == {"de": "Rathaus", "en": "City Hall"}
    assert station["address"] == "Rathausplatz 1, 86150 Augsburg"
    assert station["location_lat"] == 48.3705
    assert station["location_lng"] == 10.8978
    assert station["organization_id"] == str(org.id)
    UUID(station["id"])


@pytest.mark.asyncio
async def test_create_standalone_library_station(client: AsyncClient, db_session: AsyncSession):
    """POST /stations creates a standalone library station (not linked to any rallye)."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    headers = get_auth_headers(creator)

    response = await client.post(
        f"/api/orgs/{org.slug}/stations/",
        headers=headers,
        json={"title": {"de": "Standalone"}, "description": {"de": "Lib"}},
    )
    assert response.status_code == 201
    data = response.json()
    assert data["title"] == {"de": "Standalone"}
    assert data["usage"]["rallye_ids"] == []


@pytest.mark.asyncio
async def test_create_station_requires_creator_role(client: AsyncClient, db_session: AsyncSession):
    """Participants cannot create stations."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    creator_headers = get_auth_headers(creator)
    rallye_id = await _make_rallye(client, org.slug, creator_headers)

    participant = await create_test_user(
        db_session, email="participant@example.com", role=UserRole.PARTICIPANT, organization=org
    )
    participant_headers = get_auth_headers(participant)

    response = await client.post(
        f"/api/orgs/{org.slug}/rallyes/{rallye_id}/stations",
        headers=participant_headers,
        json={"title": {"de": "Nope"}, "description": {"de": "Nope"}},
    )
    assert response.status_code == 403

    response = await client.post(
        f"/api/orgs/{org.slug}/stations/",
        headers=participant_headers,
        json={"title": {"de": "Nope"}, "description": {"de": "Nope"}},
    )
    assert response.status_code == 403


@pytest.mark.asyncio
async def test_list_stations_ordered_by_sort_order(client: AsyncClient, db_session: AsyncSession):
    """Listing a rallye's stations returns them ordered by per-rallye sort_order."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    headers = get_auth_headers(creator)
    rallye = await create_test_rallye(db_session, org)

    s_a = await create_test_station(db_session, org, title={"de": "A"})
    s_b = await create_test_station(db_session, org, title={"de": "B"})
    s_c = await create_test_station(db_session, org, title={"de": "C"})
    # Link out of natural order; sort_order decides the listing order.
    await link_station_to_rallye(db_session, org, rallye, s_b, sort_order=0)
    await link_station_to_rallye(db_session, org, rallye, s_c, sort_order=1)
    await link_station_to_rallye(db_session, org, rallye, s_a, sort_order=2)

    response = await client.get(f"/api/orgs/{org.slug}/rallyes/{rallye.id}/stations", headers=headers)
    assert response.status_code == 200
    items = response.json()["items"]
    assert [item["sort_order"] for item in items] == [0, 1, 2]
    assert [item["station"]["title"]["de"] for item in items] == ["B", "C", "A"]


@pytest.mark.asyncio
async def test_get_station_by_id(client: AsyncClient, db_session: AsyncSession):
    """GET /stations/{id} returns the library station with usage."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    headers = get_auth_headers(creator)
    station = await create_test_station(db_session, org, title={"de": "Rathaus", "en": "City Hall"})
    rallye = await create_test_rallye(db_session, org)
    await link_station_to_rallye(db_session, org, rallye, station, sort_order=0)

    response = await client.get(f"/api/orgs/{org.slug}/stations/{station.id}", headers=headers)
    assert response.status_code == 200
    data = response.json()
    assert data["id"] == str(station.id)
    assert data["title"] == {"de": "Rathaus", "en": "City Hall"}
    assert str(rallye.id) in data["usage"]["rallye_ids"]


@pytest.mark.asyncio
async def test_get_nonexistent_station_returns_404(client: AsyncClient, db_session: AsyncSession):
    """GET /stations/{id} for an unknown id returns 404."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    headers = get_auth_headers(creator)
    from uuid import uuid4

    response = await client.get(f"/api/orgs/{org.slug}/stations/{uuid4()}", headers=headers)
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_update_station_propagates_to_all_rallyes(client: AsyncClient, db_session: AsyncSession):
    """Updating a library station propagates to every rallye linking it."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    headers = get_auth_headers(creator)
    station = await create_test_station(db_session, org, title={"de": "Old"})
    rallye = await create_test_rallye(db_session, org)
    await link_station_to_rallye(db_session, org, rallye, station, sort_order=0)

    response = await client.put(
        f"/api/orgs/{org.slug}/stations/{station.id}",
        headers=headers,
        json={
            "title": {"de": "Neu", "en": "New"},
            "description": {"de": "Beschreibung"},
            "location_lat": 49.0,
            "location_lng": 11.0,
        },
    )
    assert response.status_code == 200
    data = response.json()
    assert data["title"] == {"de": "Neu", "en": "New"}
    assert data["location_lat"] == 49.0

    listing = await client.get(f"/api/orgs/{org.slug}/rallyes/{rallye.id}/stations", headers=headers)
    assert listing.json()["items"][0]["station"]["title"] == {"de": "Neu", "en": "New"}


@pytest.mark.asyncio
async def test_update_nonexistent_station_returns_404(client: AsyncClient, db_session: AsyncSession):
    """PUT /stations/{id} for unknown id returns 404."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    headers = get_auth_headers(creator)
    from uuid import uuid4

    response = await client.put(
        f"/api/orgs/{org.slug}/stations/{uuid4()}", headers=headers, json={"title": {"de": "X"}}
    )
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_delete_station_returns_usage_and_cascade_unlinks(client: AsyncClient, db_session: AsyncSession):
    """DELETE /stations/{id} returns a usage body (200) and cascade-unlinks everywhere."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    headers = get_auth_headers(creator)
    station = await create_test_station(db_session, org)
    rallye = await create_test_rallye(db_session, org)
    await link_station_to_rallye(db_session, org, rallye, station, sort_order=0)

    response = await client.delete(f"/api/orgs/{org.slug}/stations/{station.id}", headers=headers)
    assert response.status_code == 200
    usage = response.json()
    assert str(rallye.id) in usage["rallye_ids"]

    listing = await client.get(f"/api/orgs/{org.slug}/rallyes/{rallye.id}/stations", headers=headers)
    assert listing.json()["items"] == []


@pytest.mark.asyncio
async def test_deleted_station_not_in_list(client: AsyncClient, db_session: AsyncSession):
    """A soft-deleted station no longer appears in the library list."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    headers = get_auth_headers(creator)
    keep = await create_test_station(db_session, org, title={"de": "Keep"})
    drop = await create_test_station(db_session, org, title={"de": "Drop"})

    del_resp = await client.delete(f"/api/orgs/{org.slug}/stations/{drop.id}", headers=headers)
    assert del_resp.status_code == 200

    listing = await client.get(f"/api/orgs/{org.slug}/stations/", headers=headers)
    assert listing.status_code == 200
    ids = [item["id"] for item in listing.json()["items"]]
    assert str(keep.id) in ids
    assert str(drop.id) not in ids


@pytest.mark.asyncio
async def test_get_deleted_station_returns_404(client: AsyncClient, db_session: AsyncSession):
    """GET a soft-deleted station returns 404."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    headers = get_auth_headers(creator)
    station = await create_test_station(db_session, org)

    await client.delete(f"/api/orgs/{org.slug}/stations/{station.id}", headers=headers)
    response = await client.get(f"/api/orgs/{org.slug}/stations/{station.id}", headers=headers)
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_cannot_create_station_under_other_org_rallye(client: AsyncClient, db_session: AsyncSession):
    """A creator cannot create a station under another org's rallye (via their own slug)."""
    creator_a, org_a = await create_test_user_with_org(
        db_session, email="creator-a@example.com", role=UserRole.CREATOR, org_slug="org-a"
    )
    headers_a = get_auth_headers(creator_a)

    _creator_b, org_b = await create_test_user_with_org(
        db_session, email="creator-b@example.com", role=UserRole.CREATOR, org_slug="org-b"
    )
    rallye_b = await create_test_rallye(db_session, org_b)

    # Org A's slug + org B's rallye id -> rallye not found in org A.
    response = await client.post(
        f"/api/orgs/{org_a.slug}/rallyes/{rallye_b.id}/stations",
        headers=headers_a,
        json={"title": {"de": "X"}, "description": {"de": "X"}},
    )
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_participant_cannot_see_unlinked_library_station(client: AsyncClient, db_session: AsyncSession):
    """Participants cannot see a library station that is not linked into any rallye."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    participant = await create_test_user(
        db_session, email="participant@example.com", role=UserRole.PARTICIPANT, organization=org
    )
    participant_headers = get_auth_headers(participant)
    creator_headers = get_auth_headers(creator)

    station = await create_test_station(db_session, org)

    # Creator can see it; participant gets 404 (no rallye usage).
    assert (await client.get(f"/api/orgs/{org.slug}/stations/{station.id}", headers=creator_headers)).status_code == 200
    response = await client.get(f"/api/orgs/{org.slug}/stations/{station.id}", headers=participant_headers)
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_station_description_and_tips_header_are_sanitised(client: AsyncClient, db_session: AsyncSession):
    """A script in a description or tips header never reaches the database."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    headers = get_auth_headers(creator)
    own_image = f'<img src="/api/orgs/{org.slug}/media/{org.id}/media/x_bild.png" alt="Bild">'
    response = await client.post(
        f"/api/orgs/{org.slug}/stations/",
        headers=headers,
        json={
            "title": {"de": "Rathaus"},
            "description": {"de": f'<p onclick="x()">Hallo<script>evil()</script>{own_image}</p>'},
            "tips": {
                "header": {"de": '<p>Tipp<iframe src="https://evil.example"></iframe></p>'},
                "links": [{"label": {"de": "Karte"}, "url": "https://example.com"}],
            },
        },
    )
    assert response.status_code == 201, response.text
    station = response.json()
    assert "<script" not in station["description"]["de"]
    assert "onclick" not in station["description"]["de"]
    assert own_image.split(" alt")[0] in station["description"]["de"]
    assert station["tips"]["header"]["de"] == "<p>Tipp</p>"

    update = await client.put(
        f"/api/orgs/{org.slug}/stations/{station['id']}",
        headers=headers,
        json={"description": {"de": '<p>Neu<img src="https://tracker.example/p.gif"></p>'}},
    )
    assert update.status_code == 200, update.text
    assert update.json()["description"]["de"] == "<p>Neu</p>"


@pytest.mark.asyncio
async def test_station_address_needs_coordinates(client: AsyncClient, db_session: AsyncSession):
    """An address without a map position is refused on create and on update."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    headers = get_auth_headers(creator)
    refused = await client.post(
        f"/api/orgs/{org.slug}/stations/",
        headers=headers,
        json={"title": {"de": "Rathaus"}, "description": {"de": "Text"}, "address": "Rathausplatz 1"},
    )
    assert refused.status_code == 422

    created = await client.post(
        f"/api/orgs/{org.slug}/stations/",
        headers=headers,
        json={
            "title": {"de": "Rathaus"},
            "description": {"de": "Text"},
            "address": "Rathausplatz 1",
            "location_lat": 48.3688,
            "location_lng": 10.8986,
        },
    )
    assert created.status_code == 201, created.text
    station_id = created.json()["id"]

    moved = await client.put(
        f"/api/orgs/{org.slug}/stations/{station_id}",
        headers=headers,
        json={"address": "Rathausplatz 2"},
    )
    assert moved.status_code == 200, moved.text

    # A station without a place is fine, but giving it an address alone is not.
    without_address = await client.post(
        f"/api/orgs/{org.slug}/stations/",
        headers=headers,
        json={"title": {"de": "Ohne Ort"}, "description": {"de": "Text"}},
    )
    assert without_address.status_code == 201
    address_only = await client.put(
        f"/api/orgs/{org.slug}/stations/{without_address.json()['id']}",
        headers=headers,
        json={"address": "Domplatz 1"},
    )
    assert address_only.status_code == 422


_PLACE = {"address": "Rathausplatz 1", "location_lat": 48.3688, "location_lng": 10.8986}


async def _creator_with_station(
    client: AsyncClient, db_session: AsyncSession, place: dict = _PLACE
) -> tuple[str, dict]:
    """A creator and one library station, by default with an address and a position. Returns its URL."""
    creator, org = await create_test_user_with_org(
        db_session, email="creator@example.com", role=UserRole.CREATOR, org_slug="test-org"
    )
    headers = get_auth_headers(creator)
    created = await client.post(
        f"/api/orgs/{org.slug}/stations/",
        headers=headers,
        json={"title": {"de": "Rathaus"}, "description": {"de": "Text"}, **place},
    )
    assert created.status_code == 201, created.text
    return f"/api/orgs/{org.slug}/stations/{created.json()['id']}", headers


def _place_of(station: dict) -> dict:
    return {key: station[key] for key in _PLACE}


@pytest.mark.asyncio
async def test_update_station_clears_the_location_with_explicit_nulls(client: AsyncClient, db_session: AsyncSession):
    """An explicit null removes the address and the position."""
    url, headers = await _creator_with_station(client, db_session)

    cleared = dict.fromkeys(_PLACE)
    response = await client.put(url, headers=headers, json=cleared)

    assert response.status_code == 200, response.text
    assert _place_of(response.json()) == cleared
    assert _place_of((await client.get(url, headers=headers)).json()) == cleared


@pytest.mark.asyncio
async def test_update_station_keeps_the_location_that_the_request_leaves_out(
    client: AsyncClient, db_session: AsyncSession
):
    """A field that is absent stays as it was."""
    url, headers = await _creator_with_station(client, db_session)

    response = await client.put(url, headers=headers, json={"title": {"de": "Neu"}})

    assert response.status_code == 200, response.text
    assert _place_of(response.json()) == _PLACE


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body",
    [
        {"location_lat": None, "location_lng": None},
        {"location_lat": None},
        {"location_lng": None},
        {"address": None, "location_lat": None},
        {"address": None, "location_lng": None},
    ],
)
async def test_update_station_refuses_half_a_location(client: AsyncClient, db_session: AsyncSession, body: dict):
    """An address needs a position, and a coordinate needs its partner."""
    url, headers = await _creator_with_station(client, db_session)

    response = await client.put(url, headers=headers, json=body)

    assert response.status_code == 422, response.text
    assert _place_of((await client.get(url, headers=headers)).json()) == _PLACE


@pytest.mark.asyncio
@pytest.mark.parametrize("coordinate", ["location_lat", "location_lng"])
async def test_station_refuses_a_lone_coordinate(client: AsyncClient, db_session: AsyncSession, coordinate: str):
    """One coordinate alone is refused on create and on update."""
    url, headers = await _creator_with_station(client, db_session, place={})
    base = url.rsplit("/", 1)[0]

    created = await client.post(
        f"{base}/",
        headers=headers,
        json={"title": {"de": "Halb"}, "description": {"de": "Text"}, coordinate: 10.0},
    )
    updated = await client.put(url, headers=headers, json={coordinate: 10.0})

    assert created.status_code == 422, created.text
    assert updated.status_code == 422, updated.text


@pytest.mark.asyncio
async def test_update_station_removes_the_address_and_keeps_the_position(client: AsyncClient, db_session: AsyncSession):
    """A position without an address is valid."""
    url, headers = await _creator_with_station(client, db_session)

    response = await client.put(url, headers=headers, json={"address": None})

    assert response.status_code == 200, response.text
    assert _place_of(response.json()) == {**_PLACE, "address": None}


@pytest.mark.asyncio
@pytest.mark.parametrize("blank", ["", "   "])
async def test_station_stores_a_blank_address_as_null(client: AsyncClient, db_session: AsyncSession, blank: str):
    """An empty or blank address means no address, on create and on update."""
    url, headers = await _creator_with_station(client, db_session)
    base = url.rsplit("/", 1)[0]

    created = await client.post(
        f"{base}/",
        headers=headers,
        json={"title": {"de": "Leer"}, "description": {"de": "Text"}, "address": blank},
    )
    updated = await client.put(url, headers=headers, json={"address": blank})

    assert created.status_code == 201, created.text
    assert created.json()["address"] is None
    assert updated.status_code == 200, updated.text
    assert updated.json()["address"] is None


@pytest.mark.asyncio
async def test_station_audit_names_the_cleared_location(
    client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
):
    """The update event lists each cleared field with its old value and null."""
    url, headers = await _creator_with_station(client, db_session)
    audit_spy = MagicMock()
    monkeypatch.setattr(stations_router, "record_audit_event", audit_spy)

    response = await client.put(url, headers=headers, json=dict.fromkeys(_PLACE))

    assert response.status_code == 200, response.text
    assert audit_spy.call_args.kwargs["event"] == "station_updated"
    assert audit_spy.call_args.kwargs["changes"] == {key: {"from": value, "to": None} for key, value in _PLACE.items()}


@pytest.mark.asyncio
async def test_clearing_the_location_leaves_a_started_run_as_it_was(client: AsyncClient, db_session: AsyncSession):
    """A run keeps the frozen copy of the location that it started with."""
    user, org = await create_test_user_with_org(
        db_session, email="admin@example.com", role=UserRole.ORG_ADMIN, org_slug="test-org"
    )
    headers = get_auth_headers(user)
    station = await create_test_station(db_session, org, **_PLACE)
    rallye = await create_test_rallye(db_session, org, is_published=True)
    rallye_station = await link_station_to_rallye(db_session, org, rallye, station, sort_order=0)
    challenge = await create_test_challenge(db_session, org)
    await link_challenge_to_rallye_station(db_session, org, rallye_station, challenge)
    run = await client.post(
        f"/api/orgs/{org.slug}/runs/", headers=headers, json={"rallye_id": str(rallye.id), "name": "Run"}
    )
    assert run.status_code == 201, run.text
    run_url = f"/api/orgs/{org.slug}/runs/{run.json()['id']}"
    started = await client.post(f"{run_url}/start", headers=headers)
    assert started.status_code == 200, started.text

    response = await client.put(
        f"/api/orgs/{org.slug}/stations/{station.id}", headers=headers, json=dict.fromkeys(_PLACE)
    )

    assert response.status_code == 200, response.text
    assert _place_of(response.json()) == dict.fromkeys(_PLACE)
    frozen = (await client.get(f"{run_url}/stations/", headers=headers)).json()["items"][0]
    assert _place_of(frozen) == _PLACE
