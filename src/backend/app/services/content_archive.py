"""
Reading a content file that comes from outside.

The file is a ZIP from an unknown author. So its directory is checked before anything is unpacked, every
read takes the whole stream of an entry and counts its real bytes, and ``content.json`` is checked before it
is turned into objects. Its count of values and its lists have limits, so the work does not grow with a file.
Nothing is ever written to a path that the file names.

Every refusal is a ``CodedHTTPException`` with one of the codes of this module. The detail quotes nothing
long from the file.
"""

from __future__ import annotations

import json
import math
import re
import stat
import struct
import zipfile
import zlib
from collections.abc import Iterable, Iterator
from typing import IO, Any, get_args

from fastapi import status
from pydantic import ValidationError

from app.config import settings
from app.exceptions import CodedHTTPException
from app.schemas.content_transfer import (
    CONTENT_FORMAT,
    CONTENT_JSON,
    CONTENT_VERSION,
    MAX_JSON_VALUES,
    MAX_LANGUAGES_PER_TEXT,
    MAX_LINKS_PER_STATION,
    MAX_STATIONS_PER_RALLYE,
    MAX_TASKS_PER_STATION,
    ContentDocument,
    ContentKind,
)
from app.storage import MAX_FILE_SIZE

_MB = 1024 * 1024
_CHUNK_SIZE = 64 * 1024

# The deepest content.json of the app has eight levels. The rest is room for the scoring rules.
MAX_JSON_DEPTH = 20

# The end record of a ZIP without a comment: signature, this disk, disk of the directory, entries on this
# disk, entries, size of the directory, its offset and the length of the comment.
_END = struct.Struct("<4s4H2LH")
_END_SIGNATURE = b"PK\x05\x06"
# The header in front of the data of an entry: signature, version, flags, method, time, date, checksum, both
# sizes and the lengths of the name and of the extra fields.
_LOCAL = struct.Struct("<4s5H3L2H")
_ENTRY_SIGNATURE = b"PK\x03\x04"
_ZIP64_LOCATOR_SIGNATURE = b"PK\x06\x07"
_ZIP64_LOCATOR_SIZE = 20
# What one entry of the directory may take: 46 bytes, a short name and the extra fields of the usual tools.
_MAX_DIRECTORY_ENTRY_BYTES = 512

_IMAGE_NAME = re.compile(r"images/[A-Za-z0-9_-]{1,64}\.(?:png|jpg|jpeg|webp|gif)")
# Plain, strong and masked encryption.
_ENCRYPTION_FLAGS = 0x1 | 0x40 | 0x2000

# What zipfile and zlib raise for an archive that is damaged or made to mislead.
_BROKEN_ARCHIVE: tuple[type[Exception], ...] = (
    zipfile.BadZipFile,
    zlib.error,
    struct.error,
    EOFError,
    OSError,
    ValueError,
    OverflowError,
    NotImplementedError,
    RuntimeError,
)

# A run of strings with what stands between them, a run of closing brackets with the blanks between them, or
# one opening bracket or comma outside a string. A string ends at a quote that no backslash escapes, or at the
# end of the text. The repeats are possessive, so the search keeps no state for them and its memory does not
# grow with a string. One match takes many strings or many closing brackets, so a text of nothing but them
# costs no step of Python for each.
_JSON_TOKEN = re.compile(r'(?:"[^"\\]*+(?:\\.[^"\\]*+)*+"?+[^"\[\]{},]*+)++|(?:[\]}][ \t\r\n]*+)++|[\[{,]', re.DOTALL)
# Characters that the database cannot store: NUL and half of a surrogate pair.
_UNSTORABLE = re.compile("[\x00\ud800-\udfff]")

_MAX_PATH_PART = 40
_MAX_PATH = 200

# The lists of the format with their limits.
_MAX_ITEMS = {
    "stations": (MAX_STATIONS_PER_RALLYE, "A rallye has at most {} stations"),
    "challenges": (MAX_TASKS_PER_STATION, "A station has at most {} tasks"),
    "links": (MAX_LINKS_PER_STATION, "A station has at most {} links"),
}
# No object of the format has more fields than a text has languages.
_MAX_FIELDS = MAX_LANGUAGES_PER_TEXT
# No field name and no language code is near this. A refusal would copy a longer name several times.
_MAX_NAME = 100


def _refusal(status_code: int, error_code: str, detail: str, **extra: Any) -> CodedHTTPException:
    return CodedHTTPException(status_code=status_code, detail=detail, error_code=error_code, extra=extra)


def too_large(detail: str) -> CodedHTTPException:
    return _refusal(status.HTTP_413_CONTENT_TOO_LARGE, "CONTENT_FILE_TOO_LARGE", detail)


def _not_zip() -> CodedHTTPException:
    return _refusal(status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, "CONTENT_FILE_NOT_ZIP", "The file is not a ZIP archive")


def _unknown_format(detail: str, version: Any = None) -> CodedHTTPException:
    # The version comes from the file, so only a short number or text goes back.
    if type(version) is int and abs(version) < 10**9:
        found: int | str | None = version
    else:
        found = version[:20] if isinstance(version, str) and not _UNSTORABLE.search(version) else None
    return _refusal(status.HTTP_422_UNPROCESSABLE_CONTENT, "CONTENT_FILE_UNKNOWN_FORMAT", detail, version=found)


def _unsafe(detail: str) -> CodedHTTPException:
    return _refusal(status.HTTP_422_UNPROCESSABLE_CONTENT, "CONTENT_FILE_UNSAFE", detail)


def json_path(*parts: Any) -> str:
    """A place in ``content.json``, for example ``rallye.stations.0.title``. Keys from the file are cut short."""
    path = ".".join(_UNSTORABLE.sub("?", str(part)[:_MAX_PATH_PART]) for part in parts)
    return path[:_MAX_PATH]


def invalid(detail: str, *path: Any) -> CodedHTTPException:
    return _refusal(status.HTTP_422_UNPROCESSABLE_CONTENT, "CONTENT_FILE_INVALID", detail, path=json_path(*path))


def _broken() -> CodedHTTPException:
    return invalid("The ZIP archive is broken")


def unused_entry(name: str) -> CodedHTTPException:
    # The name passed the check of the directory, so it goes back whole.
    detail = "The file holds an image that the content does not use"
    return _refusal(status.HTTP_422_UNPROCESSABLE_CONTENT, "CONTENT_FILE_INVALID", detail, path=name)


def _check_end_record(file: IO[bytes]) -> tuple[int, int]:
    """Check the end record before zipfile reads the whole directory into memory.

    Returns the count of entries and the position of the directory.
    """
    limits = settings.content_transfer
    size = file.seek(0, 2)
    if size > limits.max_file_mb * _MB:
        raise too_large(f"The file is larger than {limits.max_file_mb} MB")
    file.seek(max(size - _END.size - _ZIP64_LOCATOR_SIZE, 0))
    tail = file.read()
    end = tail[-_END.size :]
    # Only an end record without a comment at the very end. zipfile reads exactly this one then.
    if len(end) < _END.size or not end.startswith(_END_SIGNATURE) or not end.endswith(b"\x00\x00"):
        file.seek(0)
        if file.read(len(_ENTRY_SIGNATURE)) == _ENTRY_SIGNATURE:
            raise invalid("The ZIP archive is cut off or has a comment")
        raise _not_zip()
    _signature, disk, directory_disk, disk_entries, entries, directory_size, offset, _comment = _END.unpack(end)
    locator = tail[: -_END.size][-_ZIP64_LOCATOR_SIZE:]
    if (
        locator.startswith(_ZIP64_LOCATOR_SIGNATURE)
        or entries == 0xFFFF
        or directory_size == 0xFFFFFFFF
        or offset == 0xFFFFFFFF
    ):
        raise _unsafe("A ZIP64 archive is not accepted")
    if disk or directory_disk or disk_entries != entries:
        raise _unsafe("A split archive is not accepted")
    if entries > limits.max_files or directory_size > limits.max_files * _MAX_DIRECTORY_ENTRY_BYTES:
        raise too_large(f"The file holds more than {limits.max_files} files")
    if offset + directory_size != size - _END.size:
        raise _broken()
    return int(entries), int(offset)


def _check_entry(entry: zipfile.ZipInfo) -> None:
    # ``filename`` differs from ``orig_filename`` when zipfile cut a NUL or took a name from an extra field.
    name = entry.orig_filename
    if entry.filename != name or not (name == CONTENT_JSON or _IMAGE_NAME.fullmatch(name)):
        raise _unsafe("The file holds an entry with a name that is not allowed")
    if entry.flag_bits & _ENCRYPTION_FLAGS:
        raise _unsafe("An encrypted entry is not accepted")
    if stat.S_IFMT(entry.external_attr >> 16) not in (0, stat.S_IFREG):
        raise _unsafe("A link or a special file is not accepted")
    if entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
        raise _unsafe("The file uses a compression that is not accepted")


def _check_declared_sizes(entries: dict[str, zipfile.ZipInfo]) -> None:
    limits = settings.content_transfer
    total = 0
    for name, entry in entries.items():
        if name == CONTENT_JSON:
            if entry.file_size > limits.max_json_mb * _MB:
                raise too_large(f"{CONTENT_JSON} is larger than {limits.max_json_mb} MB")
        elif entry.file_size > MAX_FILE_SIZE:
            raise too_large(f"An image is larger than {MAX_FILE_SIZE // _MB} MB")
        total += entry.file_size
    if total > limits.max_unpacked_mb * _MB:
        raise too_large(f"The unpacked files are larger than {limits.max_unpacked_mb} MB")


def _locate_data(file: IO[bytes], entries: list[zipfile.ZipInfo], directory_start: int) -> dict[str, int]:
    """The position of the data of each entry. Its local header must agree with the directory.

    Data of one entry must end before the next one, so that no bytes are unpacked twice.
    """
    ordered = sorted(entries, key=lambda entry: entry.header_offset)
    ends = [entry.header_offset for entry in ordered[1:]] + [directory_start]
    positions: dict[str, int] = {}
    for entry, end in zip(ordered, ends, strict=True):
        file.seek(entry.header_offset)
        header = file.read(_LOCAL.size)
        if len(header) != _LOCAL.size:
            raise _broken()
        signature, _version, flags, method, *_unused, name_length, extra_length = _LOCAL.unpack(header)
        name = file.read(name_length)
        start = entry.header_offset + _LOCAL.size + name_length + extra_length
        if (
            signature != _ENTRY_SIGNATURE
            or name != entry.orig_filename.encode()
            or method != entry.compress_type
            or flags != entry.flag_bits
            or start + entry.compress_size > end
            or (method == zipfile.ZIP_STORED and entry.compress_size != entry.file_size)
        ):
            raise _broken()
        positions[entry.filename] = start
    return positions


def _inflate(file: IO[bytes], compressed_size: int, size: int) -> bytearray:
    """Unpack a deflate stream that must fill exactly ``compressed_size`` bytes and give ``size`` bytes.

    zipfile stops at the declared size and ignores what follows, so the stream is read here.
    """
    inflater = zlib.decompressobj(-zlib.MAX_WBITS)
    data = bytearray()
    left = compressed_size
    while left and not inflater.eof:
        block = file.read(min(_CHUNK_SIZE, left))
        if not block:
            raise _broken()
        left -= len(block)
        while True:
            # One byte more than declared shows a stream that is too long. A limit of 0 would mean no limit.
            limit = min(_CHUNK_SIZE, size + 1 - len(data))
            part = inflater.decompress(block, limit)
            data += part
            if len(data) > size:
                raise _broken()
            block = inflater.unconsumed_tail
            # A full part can mean that the inflater still holds output.
            if inflater.eof or (not block and len(part) < limit):
                break
    if not inflater.eof or left or inflater.unused_data or len(data) != size:
        raise _broken()
    return data


class ContentFile:
    """An opened content file whose directory passed every check. ``file`` stays open and belongs to the caller."""

    def __init__(self, file: IO[bytes]) -> None:
        count, directory_start = _check_end_record(file)
        self._file = file
        try:
            infos = zipfile.ZipFile(file).infolist()
        except _BROKEN_ARCHIVE:
            raise _broken() from None
        if len(infos) != count:
            raise _broken()
        self._entries: dict[str, zipfile.ZipInfo] = {}
        seen: set[str] = set()
        for entry in infos:
            _check_entry(entry)
            if entry.filename.lower() in seen:
                raise _unsafe("The file holds one name twice")
            seen.add(entry.filename.lower())
            self._entries[entry.filename] = entry
        if CONTENT_JSON not in self._entries:
            raise _unknown_format(f"The archive holds no {CONTENT_JSON}")
        _check_declared_sizes(self._entries)
        try:
            self._positions = _locate_data(file, infos, directory_start)
        except _BROKEN_ARCHIVE:
            raise _broken() from None

    @property
    def image_names(self) -> frozenset[str]:
        return frozenset(self._entries) - {CONTENT_JSON}

    def _read(self, name: str) -> bytearray:
        """The bytes of an entry. Its declared size is within the limit, and the real bytes must match it."""
        entry = self._entries[name]
        try:
            self._file.seek(self._positions[name])
            if entry.compress_type == zipfile.ZIP_DEFLATED:
                data = _inflate(self._file, entry.compress_size, entry.file_size)
            else:
                data = bytearray(self._file.read(entry.file_size))
        except _BROKEN_ARCHIVE:
            raise _broken() from None
        if len(data) != entry.file_size or zlib.crc32(data) != entry.CRC:
            raise _broken()
        return data

    def read_image(self, name: str) -> bytes:
        return bytes(self._read(name))

    def read_document(self) -> ContentDocument:
        """``content.json`` as the schema of the format, with strict types and no unknown field."""
        raw = self._read(CONTENT_JSON)
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            raise invalid(f"{CONTENT_JSON} is not UTF-8 text") from None
        # A large file takes much memory in each form, so each form goes before the next one grows.
        del raw
        _check_shape(text)
        try:
            data = json.loads(text, parse_constant=_refuse_constant, parse_float=_finite_float)
        except ValueError:
            raise _no_json() from None
        del text
        return _check_document(data)


def _values(text: str) -> Iterator[tuple[str, int, int]]:
    """Each bracket and comma outside a string: the token, the count of values up to it and its closing brackets.

    A run of closing brackets is one token. It has the count of its brackets as the third item.
    """
    count = 0
    for match in _JSON_TOKEN.finditer(text):
        # Only the first character is read, because a match of strings can be as long as the text.
        token = text[match.start()]
        if token == '"':
            continue
        if token in "]}":
            # The count looks at the match in place, so no copy of a long run is made.
            closing = text.count("]", match.start(), match.end()) + text.count("}", match.start(), match.end())
            yield token, count, closing
        else:
            count += 1
            yield token, count, 0


def holds_too_many_values(text: str) -> bool:
    return any(count > MAX_JSON_VALUES for _token, count, _closing in _values(text))


def _check_shape(text: str) -> None:
    """Refuse deep nesting and too many values before a parser builds anything from the text."""
    depth = 0
    for token, count, closing in _values(text):
        if count > MAX_JSON_VALUES:
            raise invalid(f"{CONTENT_JSON} holds more than {MAX_JSON_VALUES} values")
        if closing:
            # Closing brackets count as no value. The depth may go below zero, and the parser refuses that later.
            depth -= closing
        elif token in "[{":
            depth += 1
            if depth > MAX_JSON_DEPTH:
                raise _unsafe(f"{CONTENT_JSON} is nested more than {MAX_JSON_DEPTH} deep")


def _no_json() -> CodedHTTPException:
    return invalid(f"{CONTENT_JSON} is not valid JSON")


def _refuse_constant(_value: str) -> float:
    raise ValueError("NaN and Infinity are not JSON")


def _finite_float(value: str) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("The number is too large")
    return number


def _check_limits(key: Any, value: Any, path: list[Any]) -> None:
    # The scoring rules are open. Only the keys that mean something for the type are kept later.
    if key == "scoring_rules" or "scoring_rules" in path:
        return
    if isinstance(value, dict) and len(value) > _MAX_FIELDS:
        raise invalid(f"An object holds more than {_MAX_FIELDS} entries", *path, key)
    if isinstance(value, list) and key in _MAX_ITEMS:
        limit, message = _MAX_ITEMS[key]
        if len(value) > limit:
            raise invalid(message.format(limit), *path, key)


def _check_content(data: dict[str, Any]) -> None:
    """Check every key, every text and the size of every object and list of a parsed document.

    The stack holds one iterator for each level, so it does not grow with the number of items.
    """
    path: list[Any] = []
    stack: list[Iterator[tuple[Any, Any]]] = [iter(data.items())]
    while stack:
        step = next(stack[-1], None)
        if step is None:
            stack.pop()
            del path[-1:]
            continue
        key, value = step
        if isinstance(key, str) and _UNSTORABLE.search(key):
            raise invalid("A text holds a character that cannot be stored", *path)
        # The names inside the scoring rules are open.
        if isinstance(key, str) and len(key) > _MAX_NAME and "scoring_rules" not in path:
            raise invalid("A name is too long", *path, key)
        if isinstance(value, str):
            if _UNSTORABLE.search(value):
                raise invalid("A text holds a character that cannot be stored", *path, key)
        elif isinstance(value, dict | list):
            _check_limits(key, value, path)
            path.append(key)
            children: Iterable[tuple[Any, Any]] = value.items() if isinstance(value, dict) else enumerate(value)
            stack.append(iter(children))


def _check_document(data: Any) -> ContentDocument:
    """The parsed ``content.json`` as the schema of the format."""
    if not isinstance(data, dict):
        raise invalid(f"{CONTENT_JSON} holds no object")

    version = data.get("version")
    if data.get("format") != CONTENT_FORMAT:
        raise _unknown_format("This is not a content file of this application", version)
    if type(version) is not int or version != CONTENT_VERSION:
        raise _unknown_format("This version of the content file is not supported", version)
    if data.get("kind") not in get_args(ContentKind):
        raise _unknown_format("This kind of content is not supported", version)

    if len(data) > _MAX_FIELDS:
        raise invalid(f"{CONTENT_JSON} holds more than {_MAX_FIELDS} entries")
    _check_content(data)

    # The schema reads the object that was checked, so no second copy of the text is built.
    try:
        return ContentDocument.model_validate(data, strict=True)
    except ValidationError as error:
        first = error.errors(include_url=False, include_input=False, include_context=False)[0]
        raise invalid(first["msg"][:_MAX_PATH], *first["loc"]) from None
