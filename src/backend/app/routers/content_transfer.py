"""
Content as one file: a rallye, a station or a task, to take it to another organization or installation.

The routes are open to creators and organization admins of the organization. The format of the file is in
``app/schemas/content_transfer.py``. ``app/services/content_export.py`` builds it, and
``app/services/content_import.py`` reads it.
"""

from collections.abc import Iterator
from typing import IO, Any
from uuid import UUID

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile, status
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool
from starlette.responses import StreamingResponse

from app.auth.dependencies import get_org_from_slug
from app.auth.rbac import require_role
from app.client_address import client_address
from app.database import get_db
from app.middleware.rate_limit import limiter
from app.models.organization import Organization
from app.models.user import User
from app.routers.schemas import ErrorResponse
from app.schemas.content_transfer import ContentDocument, ContentImportResult, ContentPreview
from app.services.audit import actor_from_user, record_audit_event
from app.services.content_export import (
    CHUNK_SIZE,
    archive_file_name,
    load_challenge,
    load_rallye,
    load_station,
    write_archive,
)
from app.services.content_import import import_content, preview_content
from app.upload_route import ContentFileRoute

# The route class checks the session and the role before the body of an import is read, and its size.
router = APIRouter(route_class=ContentFileRoute)

# One count for the three routes and every id. A count for each address would not stop a walk through the library.
_export_limit = limiter.shared_limit("30/minute", scope="content-export")

_RESPONSES: dict[int | str, dict[str, Any]] = {
    200: {"description": "The content file", "content": {"application/zip": {}}},
    401: {"description": "Not authenticated", "model": ErrorResponse},
    403: {"description": "Insufficient permissions or wrong organization", "model": ErrorResponse},
    404: {"description": "Not found in this organization, or archived", "model": ErrorResponse},
    413: {"description": "The file would be above a limit (CONTENT_TRANSFER_TOO_LARGE)", "model": ErrorResponse},
    422: {
        "description": "The content holds values that no file can hold (CONTENT_TRANSFER_INVALID)",
        "model": ErrorResponse,
    },
    429: {"description": "Too many exports"},
}


def _chunks(file: IO[bytes]) -> Iterator[bytes]:
    try:
        while chunk := file.read(CHUNK_SIZE):
            yield chunk
    finally:
        file.close()


async def _export_answer(
    request: Request,
    db: AsyncSession,
    org: Organization,
    user: User,
    entity_id: UUID,
    document: ContentDocument | None,
) -> StreamingResponse:
    """Write the file of a loaded document, record the export and stream the file."""
    if document is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Content not found")
    org_id, org_slug = org.id, org.slug
    file_name = archive_file_name(document, list(org.languages or []))
    actor = actor_from_user(user, client_address(request))
    stations = document.rallye.stations if document.rallye else [s for s in [document.station] if s]
    challenges = sum(len(station.challenges) for station in stations) + (document.challenge is not None)
    # Everything is read. The transaction ends here, so that no connection waits for the images.
    await db.commit()

    archive = await run_in_threadpool(write_archive, document, org_id, org_slug)
    record_audit_event(
        event="content_exported",
        actor=actor,
        target={"entity": document.kind, "id": str(entity_id)},
        counts={"stations": len(stations), "challenges": challenges, "images": archive.images},
        organization_id=org_id,
    )
    return StreamingResponse(
        _chunks(archive.file),
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="{file_name}"',
            "Content-Length": str(archive.size),
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        },
        background=BackgroundTask(archive.file.close),
    )


@router.get("/rallyes/{rallye_id}/export", response_class=StreamingResponse, responses=_RESPONSES)
@_export_limit
async def export_rallye(
    request: Request,
    rallye_id: UUID,
    db: AsyncSession = Depends(get_db),
    org: Organization = Depends(get_org_from_slug),
    current_user: User = Depends(require_role("creator")),
) -> StreamingResponse:
    """Download a rallye with its stations and tasks as one file.

    Open to creators and organization admins. The file is a ZIP with `content.json`
    and the images. It holds all languages, and no run, team, answer or person. It
    emits the audit event `content_exported`.
    """
    document = await load_rallye(db, org.id, rallye_id)
    return await _export_answer(request, db, org, current_user, rallye_id, document)


@router.get("/stations/{station_id}/export", response_class=StreamingResponse, responses=_RESPONSES)
@_export_limit
async def export_station(
    request: Request,
    station_id: UUID,
    db: AsyncSession = Depends(get_db),
    org: Organization = Depends(get_org_from_slug),
    current_user: User = Depends(require_role("creator")),
) -> StreamingResponse:
    """Download a library station as one file.

    Open to creators and organization admins. The file holds no tasks, because
    tasks belong to a station inside a rallye. It emits the audit event
    `content_exported`.
    """
    document = await load_station(db, org.id, station_id)
    return await _export_answer(request, db, org, current_user, station_id, document)


@router.get("/challenges/{challenge_id}/export", response_class=StreamingResponse, responses=_RESPONSES)
@_export_limit
async def export_challenge(
    request: Request,
    challenge_id: UUID,
    db: AsyncSession = Depends(get_db),
    org: Organization = Depends(get_org_from_slug),
    current_user: User = Depends(require_role("creator")),
) -> StreamingResponse:
    """Download a library task as one file.

    Open to creators and organization admins. It emits the audit event
    `content_exported`.
    """
    document = await load_challenge(db, org.id, challenge_id)
    return await _export_answer(request, db, org, current_user, challenge_id, document)


# The import. One count for each of the two routes, for every organization.
_preview_limit = limiter.shared_limit("20/minute", scope="content-import-preview")
_import_limit = limiter.shared_limit("10/minute", scope="content-import")

_IMPORT_RESPONSES: dict[int | str, dict[str, Any]] = {
    401: {"description": "Not authenticated", "model": ErrorResponse},
    403: {"description": "Insufficient permissions or wrong organization", "model": ErrorResponse},
    413: {"description": "The file or its content is above a limit (CONTENT_FILE_TOO_LARGE)", "model": ErrorResponse},
    415: {"description": "The file is not a ZIP archive (CONTENT_FILE_NOT_ZIP)", "model": ErrorResponse},
    422: {
        "description": (
            "The file is refused: CONTENT_FILE_UNKNOWN_FORMAT (with `version`), CONTENT_FILE_UNSAFE, "
            "CONTENT_FILE_INVALID (with `path`) or CONTENT_FILE_IMAGE (with `image`)"
        ),
        "model": ErrorResponse,
    },
    429: {"description": "Too many requests"},
}
_CONTENT_FILE = File(..., description="A content file (ZIP), as the export writes it")


@router.post("/content/import/preview", response_model=ContentPreview, responses=_IMPORT_RESPONSES)
@_preview_limit
async def preview_content_file(
    request: Request,
    file: UploadFile = _CONTENT_FILE,
    db: AsyncSession = Depends(get_db),
    org: Organization = Depends(get_org_from_slug),
    current_user: User = Depends(require_role("creator")),
) -> ContentPreview:
    """Check a content file and tell what an import would create. It writes nothing.

    Open to creators and organization admins. It runs every check of the import,
    the images included. `languages_not_enabled` names the languages of the
    content that the organization has not enabled. An import keeps them. It emits
    the audit event `content_import_previewed`.
    """
    org_id, org_slug, languages, user_id = org.id, org.slug, list(org.languages or []), current_user.id
    actor = actor_from_user(current_user, client_address(request))
    # No connection waits while the file is checked.
    await db.commit()
    preview = await preview_content(file.file, org_id, org_slug, languages, user_id)
    # No text of the file goes into the log.
    record_audit_event(
        event="content_import_previewed",
        actor=actor,
        target={"entity": preview.kind},
        counts={"stations": preview.stations, "challenges": preview.challenges, "images": preview.images},
        organization_id=org_id,
    )
    return preview


@router.post(
    "/content/import",
    response_model=ContentImportResult,
    status_code=status.HTTP_201_CREATED,
    responses=_IMPORT_RESPONSES,
)
@_import_limit
async def import_content_file(
    request: Request,
    file: UploadFile = _CONTENT_FILE,
    db: AsyncSession = Depends(get_db),
    org: Organization = Depends(get_org_from_slug),
    current_user: User = Depends(require_role("creator")),
) -> ContentImportResult:
    """Create the rallye, the station or the task of a content file as new content.

    Open to creators and organization admins. A rallye arrives unpublished. The
    content and its images are all created, or nothing is. It emits the audit
    event `content_imported`.
    """
    org_id, org_slug, user_id = org.id, org.slug, current_user.id
    actor = actor_from_user(current_user, client_address(request))
    # The import opens its own transaction after the file is checked.
    await db.commit()
    plan = await import_content(db, file.file, org_id, org_slug, user_id)
    record_audit_event(
        event="content_imported",
        actor=actor,
        target={"entity": plan.kind, "id": str(plan.id)},
        counts=plan.counts,
        organization_id=org_id,
    )
    return ContentImportResult(kind=plan.kind, id=plan.id)
