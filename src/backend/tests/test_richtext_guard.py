"""The bound on the work of the HTML parser in ``nh3`` (``app/services/richtext_guard.py``).

A formatting element that stays open makes the parser create a copy of it in every later paragraph. Before
the guard, the three crafted texts below raised the peak memory of one call by 302 MB, 746 MB and 1,895 MB.
"""

import contextlib
import os
import subprocess
import sys
import time
from pathlib import Path

import nh3
import pytest

from app.services.richtext import (
    _LEGACY_TAGS,
    _NH3_ATTRIBUTE_VALUES,
    _NH3_ATTRIBUTES,
    ALLOWED_TAGS,
    LINK_REL,
    RICH_TEXT_MAX_LENGTH,
    URL_SCHEMES,
    RichTextTooComplexError,
    RichTextTooNestedError,
    _nh3_clean,
    map_image_sources,
    media_prefix_for,
    sanitize_html,
)
from app.services.richtext_guard import (
    MAX_COPY_CHARACTERS,
    MAX_COPY_UNITS,
    ParserWorkExceededError,
    _Copies,
    _walk,
    prepare,
)

PREFIX = media_prefix_for("acme")


def _open_b(count: int) -> str:
    """``count`` distinct ``b`` elements that are never closed. The parser keeps at most three equal ones."""
    return "".join(f'<b title="{number}">' for number in range(count))


CRAFTED = {
    "an open link of 25,000 characters before 6,200 paragraphs": (
        '<p><a href="https://example.org/' + "a" * 25_000 + '">x' + "<p>y" * 6_200
    ),
    "the same link with one character outside the BMP": (
        '<p><a href="https://example.org/' + "a" * 25_000 + '">x\U0001f600' + "<p>y" * 6_200
    ),
    "2,000 distinct open b before 4,000 paragraphs": "<p>" + _open_b(2_000) + "x" + "<p>y" * 4_000,
}

# The parser keeps these elements open, although each of them gets an end tag. Each case needs one rule of the
# model: html5lib counts 61,000 to 120,000 copies for each of them, and the model without the rule counts
# fewer than 25,000.
KEPT_OPEN = {
    "an end tag inside a table for an element outside it": (
        "<div>" + _open_b(300) + "<table>" + "</b>" * 300 + "</table></div>" + "<p>y" * 400
    ),
    "an end tag inside a cell": (
        "<div>" + _open_b(300) + "<table><tr><td>" + "</b>" * 300 + "</td></tr></table></div>" + "<p>y" * 400
    ),
    "an end tag inside an object": "<div>"
    + _open_b(300)
    + "<object>"
    + "</b>" * 300
    + "</object></div>"
    + "<p>y" * 400,
    "an end tag below nine nested blocks": (
        "<div>" + _open_b(300) + "<div>" * 9 + "</b>" * 300 + "</div>" * 10 + "<p>y" * 400
    ),
}

# Texts that close their formatting where they open it, as the editor writes them.
CLOSED = {
    "links and marks in paragraphs": "".join(
        f'<p>Absatz {n} mit <a href="https://example.org/{n}">Link</a> und <strong>fett</strong>.</p>'
        for n in range(500)
    ),
    "nested marks": "".join(
        f"<p><strong>a <em>b <u>c <s>d</s> e</u> f</em> g</strong> "
        f'<a href="https://example.org/{n}">l <strong>m</strong> n</a></p>'
        for n in range(400)
    ),
    "a table with marks in its cells": "<table><tbody>"
    + "".join(f"<tr><th>K{n}</th><td><strong>W</strong> <em>x</em></td></tr>" for n in range(800))
    + "</tbody></table>",
    "lists of paragraphs with marks": "".join(
        "<ul>" + '<li><p><strong>Punkt</strong> mit <a href="https://a.example/c">Link</a></p></li>' * 20 + "</ul>"
        for _ in range(30)
    ),
}


def _count(html: str) -> _Copies:
    copies = _Copies(float("inf"), float("inf"))
    _walk(html, copies)
    return copies


@pytest.mark.parametrize("text", list(CRAFTED.values()), ids=list(CRAFTED))
def test_a_crafted_text_is_refused_with_the_field(text: str) -> None:
    assert len(text) <= RICH_TEXT_MAX_LENGTH
    with pytest.raises(RichTextTooComplexError) as caught:
        sanitize_html(text, PREFIX, loc=("description", "de"))
    assert isinstance(caught.value, RichTextTooNestedError)
    assert caught.value.loc == ("description", "de")
    assert caught.value.detail() == {
        "type": "rich_text_too_complex",
        "loc": ["body", "description", "de"],
        "msg": "Text should close its formatting: formatting that stays open repeats in every later paragraph",
        "ctx": {},
    }


@pytest.mark.parametrize("text", list(KEPT_OPEN.values()), ids=list(KEPT_OPEN))
def test_formatting_that_the_parser_keeps_open_despite_its_end_tag_is_refused(text: str) -> None:
    with pytest.raises(RichTextTooComplexError):
        sanitize_html(text, PREFIX)


def test_the_import_mapping_refuses_a_crafted_text_with_the_field() -> None:
    with pytest.raises(RichTextTooComplexError) as caught:
        map_image_sources(CRAFTED["2,000 distinct open b before 4,000 paragraphs"], lambda src: src, loc=("x",))
    assert caught.value.loc == ("x",)


@pytest.mark.parametrize("text", list(CLOSED.values()), ids=list(CLOSED))
def test_a_text_that_closes_its_formatting_reaches_nh3_unchanged_far_below_the_bound(text: str) -> None:
    # The model counts a copy of the outer marks after each inner end tag, so nested marks cost a little.
    assert len(text) <= RICH_TEXT_MAX_LENGTH
    assert prepare(text) is text
    copies = _count(text)
    assert copies.copy_units < MAX_COPY_UNITS / 10
    assert copies.copy_characters < MAX_COPY_CHARACTERS / 10


def test_formatting_around_every_paragraph_of_a_long_text_passes() -> None:
    # Older word processors wrap a whole document in font, b and i. The parser keeps them open, and the model
    # counts them once per paragraph: about a quarter of the bound.
    text = '<font face="Arial" size="2"><b><i>' + "<p>Absatz mit Text.</p>" * 2_000 + "</i></b></font>"
    copies = _count(text)
    assert copies.copy_units < MAX_COPY_UNITS / 3
    assert copies.copy_characters < MAX_COPY_CHARACTERS / 3
    sanitize_html(text, PREFIX, max_length=10 * RICH_TEXT_MAX_LENGTH)


def _nh3_before(html: str) -> str:
    """What the first step of the filter gave before the guard."""
    return nh3.clean(
        html,
        tags=ALLOWED_TAGS | _LEGACY_TAGS,
        attributes=_NH3_ATTRIBUTES,
        tag_attribute_values=_NH3_ATTRIBUTE_VALUES,
        url_schemes=URL_SCHEMES,
        link_rel=LINK_REL,
        strip_comments=True,
    )


@pytest.mark.parametrize(
    "html",
    [
        "<p>a<script>alert(1)</script>b</p>",
        "<p>a<SCRIPT>x</SCRIPT>b</p>",
        "<p>a<script>x</script >b</p>",
        "<p>a<script>x",
        "<p>a<style>p{}</style/>b</p>",
        "<p>a<textarea>\n<b>x</b> &amp; y</textarea>b</p>",
        "<p>a<textarea>x</textarea b>c</p>",
        "<p>a<title><i>x</i> &amp;</title>b</p>",
        "<p>a<iframe src=x><b>x</b></iframe>b</p>",
        "<p>a<noembed><b>x</b></noembed>b</p>",
        "<p>a<noframes><b>x</b></noframes>b</p>",
        "<p>a<noscript><b>x</b></noscript>b</p>",
        "<p>a</p><plaintext><b>x</b> &amp;",
        "<p>a<svg><text>Label</text></svg>b</p>",
        "<p>a<svg/>b</p>",
        "<p>a<math><mi>x</mi></math>b</p>",
        "<p>a<template><p>x</p></template>b</p>",
        "<p>a<template><template>x</template>y</template>b</p>",
        "<p>a<select><option>x</option></select>b</p>",
    ],
)
def test_an_element_that_switches_the_parser_gives_the_result_of_nh3_before(html: str) -> None:
    assert prepare(html) != html
    assert _nh3_clean(html) == _nh3_before(html)


@pytest.mark.parametrize(
    ("html", "before", "now"),
    [
        # xmp closed the paragraph around it. Its text now stays in the paragraph.
        ("<p>a<xmp><b>x</b></xmp>b</p>", "<p>a</p>&lt;b&gt;x&lt;/b&gt;b<p></p>", "<p>a&lt;b&gt;x&lt;/b&gt;b</p>"),
        # A space keeps a "<" before the element from starting a tag with the text after it.
        ("a<<script>x</script>b", "a&lt;b", "a&lt; b"),
        # The text of a CDATA section in svg went with the svg.
        ("<p>a<svg><![CDATA[x]]></svg>b</p>", "<p>axb</p>", "<p>ab</p>"),
    ],
)
def test_the_three_known_differences_to_nh3_before(html: str, before: str, now: str) -> None:
    assert _nh3_before(html) == before
    assert _nh3_clean(html) == now


@pytest.mark.parametrize(
    "text",
    [
        "<p><!--" + _open_b(2_000) + "-->" + "<p>y" * 3_000,
        "<p title='" + _open_b(2_000) + "'>" + "<p>y" * 3_000,
        "<p><script>" + _open_b(2_000) + "</script>" + "<p>y" * 3_000,
        "<p><textarea>" + _open_b(2_000) + "</textarea>" + "<p>y" * 3_000,
        "<p><template>" + _open_b(2_000) + "</template>" + "<p>y" * 3_000,
    ],
    ids=["comment", "attribute value", "script", "textarea", "template"],
)
def test_tags_that_the_parser_reads_as_text_or_drops_cost_nothing(text: str) -> None:
    assert len(text) <= RICH_TEXT_MAX_LENGTH
    assert _count(text).copy_units == 0
    sanitize_html(text, PREFIX, max_length=10 * RICH_TEXT_MAX_LENGTH)


@pytest.mark.parametrize(
    "text",
    [
        "<p><!-->" + _open_b(2_000) + "<p>y" * 3_000,
        "<p><!--->" + _open_b(2_000) + "<p>y" * 3_000,
        "<p><!-- x --!>" + _open_b(2_000) + "<p>y" * 3_000,
        "<p><b title='>'>" + _open_b(2_000) + "<p>y" * 3_000,
        "<p><title>x</title >" + _open_b(2_000) + "<p>y" * 3_000,
    ],
    ids=["abrupt comment", "abrupt comment with a dash", "comment end with a bang", "quoted >", "raw text end"],
)
def test_tags_right_after_the_end_of_a_comment_or_a_raw_text_count(text: str) -> None:
    with pytest.raises(RichTextTooComplexError):
        sanitize_html(text, PREFIX)


@pytest.mark.parametrize(
    "text",
    ["<p><b title='x", "<p><b title=x", "<p><b ", "<p><b", "<p></b", "</", "<", "<p><!--x", "<p><!x", "<p><?x"],
)
def test_a_text_that_ends_inside_a_tag_or_a_comment_passes(text: str) -> None:
    assert prepare(text) == text
    assert _nh3_clean(text) == _nh3_before(text)


@pytest.mark.parametrize(
    "text",
    [
        "<svg>" * 10_000,
        "<math><svg>" * 4_000,
        "<template>" * 5_000,
        "<textarea>" * 5_000,
        "<!--" * 12_000,
        '<b x="' * 8_000,
        "<" * 50_000,
        "</" * 25_000,
        "<p>" * 16_000,
        "<b><p>" * 8_000,
        "<a href=x><p>" * 4_000,
    ],
    ids=lambda text: repr(text[:12]),
)
def test_the_guard_takes_linear_time_on_hostile_shapes(text: str) -> None:
    started = time.perf_counter()
    # A refusal is as fine as a pass here. The time counts.
    with contextlib.suppress(ParserWorkExceededError):
        prepare(text)
    assert time.perf_counter() - started < 1


_MEMORY_CHILD = """
import sys
from app.services.richtext import sanitize_html
def hwm():
    with open("/proc/self/status") as status:
        return next(int(line.split()[1]) for line in status if line.startswith("VmHWM")) // 1024
texts = [open(path, encoding="utf-8").read() for path in sys.argv[1:]]
base = hwm()
for text in texts:
    try:
        sanitize_html(text, "/api/orgs/acme/media/")
    except ValueError:
        pass
print(hwm() - base)
"""

# The largest texts that pass the guard: just under the bound of units and just under the bound of characters.
AT_THE_BOUND = {
    "units": "<p>" + _open_b(19) + "x" + "<p>y" * 1_040,
    "characters": '<p><a href="https://example.org/' + "a" * 930 + '">x\U0001f600' + "<p>y" * 990,
}


@pytest.mark.skipif(not os.path.exists("/proc/self/status"), reason="VmHWM is read from /proc")
def test_crafted_texts_and_texts_at_the_bound_stay_below_30_mb(tmp_path: Path) -> None:
    # Measured on 2026-12-18: at most 6 MB above the process base.
    assert prepare(AT_THE_BOUND["units"]) and prepare(AT_THE_BOUND["characters"])
    paths = []
    for number, text in enumerate([*CRAFTED.values(), *KEPT_OPEN.values(), *AT_THE_BOUND.values()]):
        path = tmp_path / f"text-{number}"
        path.write_text(text, encoding="utf-8")
        paths.append(str(path))
    done = subprocess.run(
        [sys.executable, "-c", _MEMORY_CHILD, *paths],
        capture_output=True,
        text=True,
        cwd=Path(__file__).resolve().parents[1],
        timeout=120,
        check=True,
    )
    assert int(done.stdout.strip()) < 30
