"""
``content.json`` of a content file: one rallye, one station or one task.

The file is a ZIP with this document and the images of its texts. It moves content between organizations and
installations, so it holds the content and nothing else. There is no id, no object key, no organization, no
person, no publication state, no date and nothing from a run. Every field is listed here, and a field that
the database gets later does not go out by itself.

In a file, the ``src`` of an image in a rich text and ``title_image`` are paths inside the ZIP, for example
``images/0001.jpg``. Every text keeps all its languages.
"""

from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.models.challenge import ChallengeType
from app.services.scoring_rules import validate_scoring_rules

CONTENT_FORMAT = "clavis-content"
CONTENT_VERSION = 1
CONTENT_JSON = "content.json"

ContentKind = Literal["rallye", "station", "challenge"]

# The structural limits of the import. The export refuses what is above them.
# Far above what a rallye on foot can use. They bound the rows that one request creates.
MAX_STATIONS_PER_RALLYE = 200
MAX_TASKS_PER_STATION = 200
# The same as the station routes allow.
MAX_LINKS_PER_STATION = 10
MAX_LANGUAGES_PER_TEXT = 50
# All values of content.json. It bounds the memory that parsing takes, and no real content comes near it.
MAX_JSON_VALUES = 500_000

# A text in several languages, by language code.
Texts = dict[str, str]


class _ContentModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


# The score columns are 32-bit integers. Zero points are allowed.
_Points = Annotated[int, Field(ge=0, le=2**31 - 1)]


class _ScoringFields(BaseModel):
    """The types of the scoring rules that the app reads. The routes keep the rules open, so they are checked here."""

    model_config = ConfigDict(strict=True)

    # The defaults stand for a missing key and are never stored.
    # A strict int takes a whole number, and no decimal and no boolean.
    max_points: _Points = 0
    time_bonus: _Points = 0
    options: list[str] = Field(default_factory=list, fail_fast=True)
    correct_option: str = ""
    expected_value: str = ""
    auto_approve: bool = False


def check_scoring_rules(challenge_type: ChallengeType, scoring_rules: dict[str, Any]) -> None:
    """The check of the kept scoring rules, the same for the export and the import.

    Raises ``ValidationError`` for a wrong type and ``HTTPException`` for rules that cannot score.
    """
    _ScoringFields.model_validate(scoring_rules)
    validate_scoring_rules(challenge_type, scoring_rules)


class ContentChallenge(_ContentModel):
    challenge_type: ChallengeType
    title: Texts
    instructions: Texts
    scoring_rules: dict[str, Any]
    time_estimate_minutes: int | None
    suggested_solution: str | None

    @field_validator("challenge_type", mode="before")
    @classmethod
    def _type_from_text(cls, value: Any) -> Any:
        """A parsed file holds the type as text, and a strict check of an object takes only the enum."""
        if isinstance(value, str):
            return next((kind for kind in ChallengeType if kind.value == value), value)
        return value


class ContentTipLink(_ContentModel):
    label: Texts
    url: str


class ContentTips(_ContentModel):
    header: Texts
    links: list[ContentTipLink] = Field(max_length=MAX_LINKS_PER_STATION, fail_fast=True)


class ContentStation(_ContentModel):
    title: Texts
    description: Texts
    address: str | None
    location_lat: float | None
    location_lng: float | None
    tips: ContentTips | None
    title_image: str | None
    # Empty for a station alone: tasks belong to a station inside a rallye.
    challenges: list[ContentChallenge] = Field(max_length=MAX_TASKS_PER_STATION, fail_fast=True)


class ContentRallye(_ContentModel):
    title: Texts
    description: Texts
    stations: list[ContentStation] = Field(max_length=MAX_STATIONS_PER_RALLYE, fail_fast=True)


class ContentDocument(_ContentModel):
    """The whole of ``content.json``. It holds exactly the object that ``kind`` names."""

    format: Literal["clavis-content"]
    version: Literal[1]
    kind: ContentKind
    rallye: ContentRallye | None = None
    station: ContentStation | None = None
    challenge: ContentChallenge | None = None

    @model_validator(mode="after")
    def _one_object_of_its_kind(self) -> "ContentDocument":
        present = [name for name in ("rallye", "station", "challenge") if getattr(self, name) is not None]
        if present != [self.kind]:
            raise ValueError(f"A document of kind '{self.kind}' holds exactly the object '{self.kind}'")
        return self

    def to_json(self) -> str:
        """The text of ``content.json``, without the two objects that are not of this kind."""
        return self.model_dump_json(exclude={"rallye", "station", "challenge"} - {self.kind})


# The answers of the import


class ContentPreview(BaseModel):
    """What a content file holds, told before anything is created."""

    kind: ContentKind
    title: Texts
    stations: int
    challenges: int
    images: int
    languages: list[str]
    languages_not_enabled: list[str]


class ContentImportResult(BaseModel):
    """The new content. ``id`` is the id of a rallye, a station or a task, as ``kind`` says."""

    kind: ContentKind
    id: UUID
