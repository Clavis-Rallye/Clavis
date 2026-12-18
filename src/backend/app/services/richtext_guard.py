"""A bound on the work of the HTML parser inside ``nh3``. The check runs before the parser.

``nh3`` parses a rich text the way a browser does, with html5ever. A formatting element that a text opens and
never closes, such as ``<a>`` or ``<b>``, stays on the parser's list of active formatting elements. The parser
then creates a copy of each element of that list in every later paragraph. One field of 50,000 characters can
make it create millions of elements. That costs more than a gigabyte of memory and several seconds, and it can
end the API container.

``prepare`` reads the text once, in time linear in its length. It refuses the text when the parser could
create too many copies, and otherwise returns the text that ``nh3`` parses in place of the original:

- The elements that change how the parser reads the characters after them do not reach ``nh3``. These are
  raw text (``script``, ``style``, ``textarea`` and others), foreign content (``svg``, ``math``), ``template``
  and ``select``. ``nh3`` removed most of them with their content, and kept only the text of the others.
  ``prepare`` gives that result before the parser runs. A text of the editor has none of these elements.
- The rest of the text stays as it is. ``prepare`` reads it with the rules of the HTML tokenizer, so it sees
  the same tags as the parser.

The model of the list holds every element that the parser could still hold. At each point where the parser
could create copies, the model counts a copy of every element that it holds. So the count is never lower
than the work of the parser. For a text that closes its formatting in the paragraph where it opens it, the
count stays far below the bound.
"""

import re
import string
from dataclasses import dataclass

# What the parser may create as copies of formatting elements for one text. A unit is one element or one of
# its attributes. html5ever needs about 240 bytes for an element with one attribute, so the bound is below
# 10 MB. The characters are the size of the copies in the serialized text.
MAX_COPY_UNITS = 40_000
MAX_COPY_CHARACTERS = 1_000_000


class ParserWorkExceededError(ValueError):
    """The parser could create more copies of formatting elements than the bounds allow."""


# The formatting elements of the HTML standard: the elements that the list of active formatting elements holds.
_FORMATTING = frozenset(
    {"a", "b", "big", "code", "em", "font", "i", "nobr", "s", "small", "strike", "strong", "tt", "u"}
)

# Start tags after which a formatting element that is already open can be out of scope, or behind a marker of
# the list. The parser then can ignore its end tag, so the model never removes such an element.
_SCOPE_BOUNDARIES = frozenset({"applet", "caption", "marquee", "object", "table", "td", "th"})

# Start tags that never take an element from the stack of open elements below the current node. Every other
# start tag can, and so can every end tag. After such a token, the model counts the next copy of the list.
_KEEPS_THE_STACK = (_FORMATTING - {"a", "nobr"}) | {
    "abbr",
    "applet",
    "area",
    "audio",
    "base",
    "basefont",
    "bdi",
    "bdo",
    "bgsound",
    "body",
    "br",
    "canvas",
    "cite",
    "data",
    "del",
    "dfn",
    "embed",
    "frame",
    "frameset",
    "head",
    "html",
    "image",
    "img",
    "input",
    "ins",
    "kbd",
    "keygen",
    "label",
    "link",
    "map",
    "mark",
    "marquee",
    "meta",
    "meter",
    "object",
    "optgroup",
    "option",
    "output",
    "param",
    "picture",
    "progress",
    "q",
    "rb",
    "rp",
    "rt",
    "rtc",
    "ruby",
    "samp",
    "slot",
    "source",
    "span",
    "sub",
    "sup",
    "time",
    "track",
    "var",
    "video",
    "wbr",
}

# Start tags of elements that can never become the furthest block of the adoption agency: formatting elements,
# void elements and plain phrasing elements. Every other start tag counts as special. ``col`` counts, because
# it opens a ``colgroup``.
_NOT_SPECIAL = _FORMATTING | (_KEEPS_THE_STACK - {"applet", "marquee", "object", "body", "frameset", "head", "html"})

# The adoption agency repeats at most this many times for one end tag. It adds at most this many copies in
# one round: the formatting element and three elements between it and the furthest block.
_ADOPTION_ROUNDS = 8
_COPIES_PER_ROUND = 4

# The cleaner adds ``rel`` to every link it keeps.
_LINK_REL_EXTRA = len(' rel="noopener noreferrer"')

# Raw text and escapable raw text: the tokenizer reads everything up to the end tag of the element as text.
_RAW_TEXT = frozenset({"iframe", "noembed", "noframes", "noscript", "xmp"})
_ESCAPABLE_RAW_TEXT = frozenset({"textarea", "title"})
# The cleaner removes these two with their content.
_REMOVED_WITH_CONTENT = frozenset({"script", "style"})
_FOREIGN = frozenset({"svg", "math"})
_RAW_END = {
    name: re.compile(rf"</{name}[\t\n\f\r />]", re.ASCII | re.IGNORECASE)
    for name in _RAW_TEXT | _ESCAPABLE_RAW_TEXT | _REMOVED_WITH_CONTENT
}

_ASCII_LOWER = str.maketrans(string.ascii_uppercase, string.ascii_lowercase)
_TAG_NAME = re.compile(r"[^\t\n\f\r />]*")
_BEFORE_ATTRIBUTE = re.compile(r"[\t\n\f\r /]*")
_ATTRIBUTE_NAME_REST = re.compile(r"[^\t\n\f\r /=>]*")
_SPACE = re.compile(r"[\t\n\f\r ]*")
_UNQUOTED_VALUE = re.compile(r"[^\t\n\f\r >]*")
_COMMENT_END = re.compile(r"--!?>")

_TEXT, _TAG, _OTHER, _CUT = range(4)


def _skip(pattern: re.Pattern[str], html: str, pos: int) -> int:
    """Where a run of ``pattern`` that starts at ``pos`` ends. Each of the patterns also matches an empty run."""
    run = pattern.match(html, pos)
    return run.end() if run else pos


@dataclass(slots=True)
class _Tag:
    name: str
    end_tag: bool
    attributes: int
    self_closing: bool
    stop: int


def _scan_tag(html: str, start: int, end_tag: bool) -> _Tag | None:
    """The tag that starts at ``start``, read by the tag states of the tokenizer. ``None`` when the text ends in it."""
    size = len(html)
    name_start = start + 2 if end_tag else start + 1
    pos = _skip(_TAG_NAME, html, name_start)
    name = html[name_start:pos].translate(_ASCII_LOWER)
    attributes = 0
    while True:
        gap = _skip(_BEFORE_ATTRIBUTE, html, pos)
        if gap >= size:
            return None
        if html[gap] == ">":
            return _Tag(name, end_tag, attributes, gap > pos and html[gap - 1] == "/", gap + 1)
        # Any other character starts an attribute name, also "=", a quote or "<".
        attributes += 1
        pos = _skip(_ATTRIBUTE_NAME_REST, html, gap + 1)
        equals = _skip(_SPACE, html, pos)
        if equals < size and html[equals] == "=":
            value = _skip(_SPACE, html, equals + 1)
            if value >= size:
                return None
            quote = html[value]
            if quote in "\"'":
                close = html.find(quote, value + 1)
                if close < 0:
                    return None
                pos = close + 1
            else:
                pos = _skip(_UNQUOTED_VALUE, html, value)


def _is_ascii_letter(character: str) -> bool:
    return character.isascii() and character.isalpha()


def _next_token(html: str, pos: int) -> tuple[int, int, _Tag | None]:
    """The next token at ``pos`` in the data state of the tokenizer: its kind, where it stops, and the tag."""
    size = len(html)
    less_than = html.find("<", pos)
    if less_than < 0:
        return _TEXT, size, None
    if less_than > pos:
        return _TEXT, less_than, None
    following = html[pos + 1 : pos + 2]
    if _is_ascii_letter(following):
        tag = _scan_tag(html, pos, end_tag=False)
        return (_CUT, size, None) if tag is None else (_TAG, tag.stop, tag)
    if following == "/":
        after = html[pos + 2 : pos + 3]
        if _is_ascii_letter(after):
            tag = _scan_tag(html, pos, end_tag=True)
            return (_CUT, size, None) if tag is None else (_TAG, tag.stop, tag)
        if after == ">":
            return _OTHER, pos + 3, None
        if not after:
            return _TEXT, size, None
        return _OTHER, _bogus_comment_end(html, pos + 2), None
    if following == "!":
        if html.startswith("--", pos + 2):
            return _OTHER, _comment_end(html, pos + 4), None
        # A doctype, a CDATA section outside foreign content, or a bogus comment: all end at the first ">".
        return _OTHER, _bogus_comment_end(html, pos + 2), None
    if following == "?":
        return _OTHER, _bogus_comment_end(html, pos + 1), None
    # A "<" that starts no tag is text.
    return _TEXT, pos + 1, None


def _bogus_comment_end(html: str, pos: int) -> int:
    close = html.find(">", pos)
    return len(html) if close < 0 else close + 1


def _comment_end(html: str, pos: int) -> int:
    """Where a comment ends whose text starts at ``pos``: after "-->" or "--!>", or the abrupt "<!-->" and "<!--->"."""
    if html.startswith(">", pos):
        return pos + 1
    if html.startswith("->", pos):
        return pos + 2
    end = _COMMENT_END.search(html, pos)
    return len(html) if end is None else end.end()


def _raw_end(html: str, name: str, pos: int) -> tuple[int, int]:
    """Where the text of a raw text element ends, and where its end tag ends. The text can run to the end."""
    found = _RAW_END[name].search(html, pos)
    if found is None:
        return len(html), len(html)
    tag = _scan_tag(html, found.start(), end_tag=True)
    return found.start(), len(html) if tag is None else tag.stop


def _foreign_end(html: str, pos: int, root: str) -> int:
    """Where the ``svg`` or ``math`` element that ends its start tag at ``pos`` ends. Without an end tag: the end."""
    size = len(html)
    depth = 1
    while pos < size:
        if html.startswith("<![CDATA[", pos):
            close = html.find("]]>", pos + 9)
            if close < 0:
                return size
            pos = close + 3
            continue
        kind, stop, tag = _next_token(html, pos)
        if kind == _CUT:
            return size
        if tag is not None and tag.name == root:
            if tag.end_tag:
                depth -= 1
                if depth == 0:
                    return stop
            elif not tag.self_closing:
                depth += 1
        pos = stop
    return size


def _skipped_end(html: str, tag: _Tag) -> int:
    """Where an element ends whose content ``prepare`` does not pass on, from the end of its start tag."""
    if tag.name in _RAW_END:
        return _raw_end(html, tag.name, tag.stop)[1]
    if tag.name == "plaintext":
        return len(html)
    if tag.name in _FOREIGN:
        return tag.stop if tag.self_closing else _foreign_end(html, tag.stop, tag.name)
    return _template_end(html, tag.stop)


def _template_end(html: str, pos: int) -> int:
    """Where the ``template`` element ends whose start tag ends at ``pos``. Without an end tag: the end."""
    size = len(html)
    depth = 1
    while pos < size:
        kind, stop, tag = _next_token(html, pos)
        if kind == _CUT:
            return size
        if tag is not None:
            if tag.name == "template":
                depth += -1 if tag.end_tag else 1
                if depth == 0:
                    return stop
            elif not tag.end_tag and (tag.name in _RAW_END or tag.name == "plaintext" or tag.name in _FOREIGN):
                stop = _skipped_end(html, tag)
        pos = stop
    return size


def _as_text(content: str, *, references: bool) -> str:
    """``content`` as text of the data state. Character references stay references only when ``references``."""
    content = content.replace("\0", "\ufffd")
    if not references:
        content = content.replace("&", "&amp;")
    return content.replace("<", "&lt;")


def _replacement(html: str, tag: _Tag) -> tuple[str, int]:
    """What ``nh3`` receives in place of an element that changes how the parser reads, and where it ends."""
    name = tag.name
    if name in _RAW_TEXT or name in _ESCAPABLE_RAW_TEXT:
        content_end, stop = _raw_end(html, name, tag.stop)
        content = html[tag.stop : content_end]
        if name == "textarea":
            # The parser drops one line break right after the start tag.
            for line_break in ("\r\n", "\n", "\r"):
                if content.startswith(line_break):
                    content = content[len(line_break) :]
                    break
        return _as_text(content, references=name in _ESCAPABLE_RAW_TEXT), stop
    if name == "plaintext":
        return _as_text(html[tag.stop :], references=False), len(html)
    if name == "select":
        # Only the tag goes. The parser reads its content as if the element were not there.
        return "", tag.stop
    return "", _skipped_end(html, tag)


_REPLACED = _RAW_TEXT | _ESCAPABLE_RAW_TEXT | _REMOVED_WITH_CONTENT | _FOREIGN | {"plaintext", "template", "select"}


@dataclass(slots=True)
class _Entry:
    units: int
    characters: int
    boundaries: int
    specials: int


class _Copies:
    """The model of the list of active formatting elements, and a count of the copies the parser could create."""

    def __init__(self, max_units: float, max_characters: float) -> None:
        self.max_units = max_units
        self.max_characters = max_characters
        self.by_name: dict[str, list[_Entry]] = {}
        self.units = 0
        self.characters = 0
        self.largest_units = 0
        self.largest_characters = 0
        # Counters of start tags. An entry keeps their values at its push, so a difference is a count since then.
        self.boundaries = 0
        self.specials = 0
        # True when the parser may have taken elements of the list from the stack since its last copies.
        self.taken = False
        self.copy_units = 0
        self.copy_characters = 0

    def text(self) -> None:
        self._reconstruct()

    def start_tag(self, tag: _Tag, html: str, start: int) -> None:
        name = tag.name
        if name == "a":
            # An open link closes first, through the adoption agency.
            self.taken = True
            self._adopt(name)
            self._remove_last(name)
        elif name == "nobr":
            self._reconstruct()
            if self.by_name.get(name):
                self._adopt(name)
                self.taken = True
        if name in _FORMATTING:
            self._reconstruct()
            self._push(tag, html, start)
            return
        if name in _SCOPE_BOUNDARIES:
            self.boundaries += 1
        if name not in _NOT_SPECIAL:
            self.specials += 1
        if name not in _KEEPS_THE_STACK:
            self.taken = True
        self._reconstruct()

    def end_tag(self, tag: _Tag) -> None:
        self.taken = True
        if tag.name in _FORMATTING:
            self._adopt(tag.name)
            self._remove_last(tag.name)
        elif tag.name == "br":
            # The parser reads "</br>" as "<br>".
            self._reconstruct()

    def _push(self, tag: _Tag, html: str, start: int) -> None:
        units = 1 + tag.attributes
        stop = tag.stop
        # The serializer quotes every value and escapes "&", '"' and the no-break space in it.
        characters = (
            stop
            - start
            + 4 * html.count("&", start, stop)
            + 5 * (html.count('"', start, stop) + html.count("\xa0", start, stop))
            + 3 * tag.attributes
            + len(tag.name)
            + 3
            + (_LINK_REL_EXTRA if tag.name == "a" else 0)
        )
        self.by_name.setdefault(tag.name, []).append(_Entry(units, characters, self.boundaries, self.specials))
        self.units += units
        self.characters += characters
        self.largest_units = max(self.largest_units, units)
        self.largest_characters = max(self.largest_characters, characters)

    def _remove_last(self, name: str) -> None:
        """Remove the last entry of ``name`` when the parser removes it for certain."""
        entries = self.by_name.get(name)
        if not entries:
            return
        last = entries[-1]
        if last.boundaries != self.boundaries or self.specials - last.specials >= _ADOPTION_ROUNDS:
            return
        entries.pop()
        self.units -= last.units
        self.characters -= last.characters

    def _reconstruct(self) -> None:
        if self.taken:
            self.taken = False
            self._spend(self.units, self.characters)

    def _adopt(self, name: str) -> None:
        """Count the copies of the adoption agency for an end tag of ``name``."""
        entries = self.by_name.get(name)
        if not entries:
            return
        rounds = min(_ADOPTION_ROUNDS, self.specials - entries[0].specials)
        if rounds:
            self._spend(
                rounds * min(_COPIES_PER_ROUND * self.largest_units, self.units),
                rounds * min(_COPIES_PER_ROUND * self.largest_characters, self.characters),
            )

    def _spend(self, units: int, characters: int) -> None:
        self.copy_units += units
        self.copy_characters += characters
        if self.copy_units > self.max_units or self.copy_characters > self.max_characters:
            raise ParserWorkExceededError


def prepare(html: str) -> str:
    """The text that ``nh3`` parses in place of ``html``. Raises ``ParserWorkExceededError`` (module docstring)."""
    return _walk(html, _Copies(MAX_COPY_UNITS, MAX_COPY_CHARACTERS))


def _walk(html: str, copies: _Copies) -> str:
    pieces: list[str] = []
    passed = 0
    pos = 0
    size = len(html)
    while pos < size:
        kind, stop, tag = _next_token(html, pos)
        if kind == _CUT:
            # The parser drops a tag that the text ends in.
            break
        if tag is None:
            if kind == _TEXT:
                copies.text()
        elif not tag.end_tag and tag.name in _REPLACED:
            text, stop = _replacement(html, tag)
            # A "<" right before would start a tag with the first character of the replacement.
            if pos > passed and html[pos - 1] == "<":
                text = " " + text
            pieces.append(html[passed:pos])
            pieces.append(text)
            passed = stop
            if text:
                copies.text()
        elif tag.end_tag:
            copies.end_tag(tag)
        else:
            copies.start_tag(tag, html, pos)
        pos = stop
    if not pieces:
        return html
    pieces.append(html[passed:])
    return "".join(pieces)
