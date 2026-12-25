#!/usr/bin/env python3
"""
Audit log integrity verification tool.

Verifies the HMAC-SHA256 chain of the JSON Lines audit log. Each entry's
``integrity_hash`` chains to the one before, starting from ``GENESIS_HASH``.
The argument is a file, verified as one chain, or a directory: the rotated
``audit.log.YYYY-MM-DD`` files in date order, compressed (``.gz``) or not, then
the active ``audit.log``, as one chain. Each file after a rotation begins with a
``segment_start`` entry that carries the last hash of the file before, and it is
hashed like any other.

The retention deletes the oldest files, so the first file present may not be the
start of the chain. Then the check starts at its ``segment_start`` and says so.
The key protects that entry, so nobody without the key can write a new start. For
a directory, that start must be as old as ``AUDIT_LOG_RETENTION_DAYS`` explains.
A younger one has its own answer: somebody removed old files, or the server wrote
no entry for a while before that day. For a single file, only the file is checked.

The writer keeps the last hash in ``audit.last-hash``. For a directory, that hash
must be in the chain, so a cut tail is found. The file has no key: somebody who
can write here can change it too, so only a copy outside the server proves more.

Writer and verifier both leave ``integrity_hash``, ``level``, ``logger``,
``service`` and ``category`` out of the hash. ``timestamp`` and ``request_id``
are hashed, so neither can be rewritten without breaking the chain.

Usage: ``python -m app.tools.verify_audit_log <log_file_or_dir>``. Exit code 0
for a valid chain, 1 for a broken chain, a missing path or an unexpected error, 2
for a wrong number of arguments, and 3 for a valid chain whose oldest files are
missing although the retention does not explain it.
"""

import fcntl
import gzip
import json
import re
import sys
import zlib
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import IO, Any

from app.config import get_settings
from app.services.audit import GENESIS_HASH, compute_integrity_hash

# The same strip set as ``app.audit_handler._META_KEYS``. It is copied, not
# imported, so that this CLI runs where the logging stack is not initialized.
# Keep both in sync by hand.
STRUCTLOG_FIELDS: frozenset[str] = frozenset({"integrity_hash", "level", "logger", "service", "category"})

# TimedRotatingFileHandler appends ``.YYYY-MM-DD``, and a numeric suffix when a
# rotation collides. ``deployment/scripts/log-cleanup.sh`` adds ``.gz``.
_ROTATED_NAME_RE = re.compile(r"^audit\.log\.(\d{4}-\d{2}-\d{2})(?:\.(\d+))?(\.gz)?$")

# The same name as ``app.audit_handler.SIDECAR_FILENAME``, copied for the same reason.
_LAST_HASH_NAME = "audit.last-hash"

EXIT_VALID, EXIT_BROKEN, EXIT_USAGE, EXIT_START_MISSING = 0, 1, 2, 3


def parse_audit_entry(line: str, line_number: int, source: str) -> dict[str, Any] | None:
    try:
        return json.loads(line)  # type: ignore[no-any-return]
    except json.JSONDecodeError as e:
        print(f"ERROR in {source} at line {line_number}: Invalid JSON - {e}", file=sys.stderr)
        return None


def extract_entry_data(entry: dict[str, Any]) -> dict[str, Any]:
    """Drop the writer's transport meta-fields so the hash input matches the writer."""
    return {k: v for k, v in entry.items() if k not in STRUCTLOG_FIELDS}


def _resolve_chain_files(path: Path) -> list[Path]:
    """Return the files to verify, in chain order."""
    if path.is_file():
        return [path]
    if not path.is_dir():
        return []

    rotated: dict[tuple[str, int], Path] = {}
    for file in path.iterdir():
        match = _ROTATED_NAME_RE.match(file.name)
        if match is None or not file.is_file():
            continue
        position = (match[1], int(match[2] or 0))
        # An interrupted compression leaves both files. The plain one is complete.
        if position not in rotated or match[3] is None:
            rotated[position] = file
    active = path / "audit.log"
    chain = [rotated[position] for position in sorted(rotated)]
    if active.exists():
        chain.append(active)
    return chain


def _stored_last_hash(directory: Path) -> str | None:
    """The last hash that the writer stored, or None. The lock is the writer's own, held only for the read."""
    try:
        with open(directory / _LAST_HASH_NAME, encoding="utf-8") as f:
            fcntl.flock(f, fcntl.LOCK_SH)
            return f.read().strip() or None
    except (OSError, UnicodeDecodeError):
        return None


def _open_log(file_path: Path) -> IO[str]:
    if file_path.suffix == ".gz":
        return gzip.open(file_path, "rt", encoding="utf-8")
    return open(file_path, encoding="utf-8")


def _first_entry(file_path: Path) -> dict[str, Any]:
    """The first hashed entry of a file, or an empty one. What cannot be read is reported by the check itself."""
    try:
        with _open_log(file_path) as f:
            for raw in f:
                if not raw.strip():
                    continue
                entry = json.loads(raw)
                if isinstance(entry, dict) and "integrity_hash" in entry:
                    return entry
    except (OSError, EOFError, zlib.error, ValueError):
        pass
    return {}


def _retention_explains(start: dict[str, Any]) -> bool:
    """Whether the retention can have deleted everything before this entry. Only for an entry that verified."""
    try:
        started = datetime.fromisoformat(start["timestamp"])
    except (KeyError, TypeError, ValueError):
        return False
    if started.tzinfo is None:
        started = started.replace(tzinfo=UTC)
    # Days, not hours: a file starts with the first entry of its day, at any hour.
    oldest_day = datetime.now(UTC).date() - timedelta(days=get_settings().logging.audit_log_retention_days)
    return started.astimezone(UTC).date() <= oldest_day


def _verify_file(
    file_path: Path,
    starting_hash: str,
    seen: set[str],
) -> tuple[bool, str, int]:
    """Verify one file of the chain and return ``(ok, last_hash, entries_verified)``.

    On failure ``last_hash`` is the last hash that verified. Each verified hash goes into ``seen``.
    """
    previous_hash = starting_hash
    entries_verified = 0
    line_number = 0

    try:
        with _open_log(file_path) as f:
            for raw in f:
                line_number += 1
                line = raw.strip()
                if not line:
                    continue

                entry = parse_audit_entry(line, line_number, str(file_path))
                if entry is None:
                    return False, previous_hash, entries_verified

                if "integrity_hash" not in entry:
                    print(
                        f"WARNING in {file_path} at line {line_number}: Entry missing 'integrity_hash' field, skipping",
                        file=sys.stderr,
                    )
                    continue

                stored_hash = entry["integrity_hash"]
                entry_data = extract_entry_data(entry)
                expected_hash = compute_integrity_hash(entry_data, previous_hash)

                if expected_hash != stored_hash:
                    print("\n" + "=" * 80, file=sys.stderr)
                    print("INTEGRITY VIOLATION DETECTED", file=sys.stderr)
                    print("=" * 80, file=sys.stderr)
                    print(f"File:          {file_path}", file=sys.stderr)
                    print(f"Line number:   {line_number}", file=sys.stderr)
                    print(f"Event:         {entry.get('event', 'unknown')}", file=sys.stderr)
                    print(f"Timestamp:     {entry.get('timestamp', 'unknown')}", file=sys.stderr)
                    print(f"\nExpected hash: {expected_hash}", file=sys.stderr)
                    print(f"Stored hash:   {stored_hash}", file=sys.stderr)
                    print(f"Previous hash: {previous_hash}", file=sys.stderr)
                    print("\nThe audit log has been tampered with or corrupted.", file=sys.stderr)
                    print("=" * 80 + "\n", file=sys.stderr)
                    return False, previous_hash, entries_verified

                previous_hash = stored_hash
                seen.add(stored_hash)
                entries_verified += 1
    except (OSError, EOFError, zlib.error) as e:  # the last two: a cut or damaged .gz file
        print(f"\nERROR reading {file_path}: {e}", file=sys.stderr)
        return False, previous_hash, entries_verified

    return True, previous_hash, entries_verified


def check_audit_log(log_path: Path) -> int:
    """Check a single file or a whole directory of rotated audit logs. Returns the exit code."""
    if not log_path.exists():
        print(f"ERROR: File not found: {log_path}", file=sys.stderr)
        return EXIT_BROKEN

    # Read before the files: a running server may add entries during the check, but this one is written already.
    stored_last = _stored_last_hash(log_path) if log_path.is_dir() else None
    files = _resolve_chain_files(log_path)
    if not files:
        print(f"ERROR: No audit log files at {log_path}", file=sys.stderr)
        return EXIT_BROKEN

    if log_path.is_dir():
        print(f"Verifying audit log directory: {log_path}")
        print(f"Files (chain order): {[f.name for f in files]}")
        if files[-1].name != "audit.log":
            print(f"ERROR: The active file audit.log is missing in {log_path}", file=sys.stderr)
            return EXIT_BROKEN
    else:
        print(f"Verifying audit log: {log_path}")

    start = _first_entry(files[0])
    before_start = start.get("previous_file_last_hash") if start.get("event") == "segment_start" else None
    is_cut = isinstance(before_start, str) and before_start != GENESIS_HASH

    previous_hash = str(before_start) if is_cut else GENESIS_HASH
    seen: set[str] = set()
    total_entries = count = 0
    for file_path in files:
        ok, previous_hash, count = _verify_file(file_path, previous_hash, seen)
        total_entries += count
        if not ok:
            return EXIT_BROKEN

    # The last file is never empty: a rotation writes its first entry at once. An empty first file is
    # possible, on a server that wrote nothing on its first day.
    if count == 0:
        print(f"ERROR: No entry with an integrity hash in {files[-1]}", file=sys.stderr)
        return EXIT_BROKEN

    if stored_last is not None and stored_last not in seen:
        print(f"ERROR: The chain ends before the last hash in {_LAST_HASH_NAME}: entries are missing", file=sys.stderr)
        return EXIT_BROKEN
    if stored_last is None and log_path.is_dir():
        print(f"WARNING: No last hash in {_LAST_HASH_NAME}, so a cut tail would not be found", file=sys.stderr)

    start_missing = is_cut and log_path.is_dir() and not _retention_explains(start)
    print(f"\n{'=' * 80}")
    print("CHAIN VALID, BUT ITS START IS MISSING" if start_missing else "CHAIN VALID")
    print("=" * 80)
    print(f"Total entries verified: {total_entries}")
    print(f"Final integrity hash:   {previous_hash}")
    if is_cut:
        print(f"Checked from:           {start.get('timestamp', 'unknown')} ({files[0].name})")
        print("Older entries are not here and are not checked.")
    else:
        print("Checked from:           the first entry of the chain")
    if start_missing:
        days = get_settings().logging.audit_log_retention_days
        print(f"The retention keeps {days} days, so it does not explain the missing files.")
        print("Somebody removed them, or the server wrote no entry for a while before that day.")
    print("=" * 80 + "\n")
    return EXIT_START_MISSING if start_missing else EXIT_VALID


def verify_audit_log(log_path: Path) -> bool:
    """Whether the chain is valid and complete, as far as the retention lets it be."""
    return check_audit_log(log_path) == EXIT_VALID


def main() -> int:
    if len(sys.argv) != 2:
        print("Usage: python -m app.tools.verify_audit_log <log_file_or_dir>", file=sys.stderr)
        print("\nExample:", file=sys.stderr)
        print("  python -m app.tools.verify_audit_log /var/log/clavis", file=sys.stderr)
        return EXIT_USAGE

    log_path = Path(sys.argv[1])
    try:
        return check_audit_log(log_path)
    except Exception as e:
        print(f"\nUNEXPECTED ERROR: {e}", file=sys.stderr)
        import traceback

        traceback.print_exc()
        return EXIT_BROKEN


if __name__ == "__main__":
    sys.exit(main())
