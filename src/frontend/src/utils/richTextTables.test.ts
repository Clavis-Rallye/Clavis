import { describe, expect, it } from 'vitest';
import { flattenTablesOutsideContract, TABLE_CELL_SEPARATOR, TABLE_MAX_COLUMNS } from './richTextTables';

const MEDIA = '/api/orgs/stadt/media/content/rathaus.jpg';

function body(html: string): HTMLElement {
  return new DOMParser().parseFromString(html, 'text/html').body;
}

const WIDE_ROW = (first: string) =>
  `<table><tbody><tr><td>${first}</td><td>b</td><td>c</td><td>d</td></tr></tbody></table>`;

describe('flattenTablesOutsideContract', () => {
  it('reads its two constants from the contract file', () => {
    expect(TABLE_MAX_COLUMNS).toBe(3);
    expect(TABLE_CELL_SEPARATOR).toBe(' · ');
  });

  it('puts an image of a cell of a wide table after the paragraph of its row', () => {
    const root = body(WIDE_ROW(`<p>a</p><img src="${MEDIA}" alt="Rathaus">`));
    expect(flattenTablesOutsideContract(root)).toBe(true);
    expect(root.innerHTML).toBe(`<p>a · b · c · d</p><img src="${MEDIA}" alt="Rathaus">`);
  });

  it('moves a figure whole, with its image and caption', () => {
    const figure = `<figure data-align="left"><img src="${MEDIA}" alt=""><figcaption>Unterschrift</figcaption></figure>`;
    const root = body(WIDE_ROW(`<p>a</p>${figure}`));
    flattenTablesOutsideContract(root);
    expect(root.innerHTML).toBe(`<p>a · b · c · d</p>${figure}`);
  });

  it('keeps the images of a row without text', () => {
    const root = body(WIDE_ROW(`<img src="${MEDIA}" alt="">`).replace(/<td>[bcd]<\/td>/g, '<td></td>'));
    flattenTablesOutsideContract(root);
    expect(root.innerHTML).toBe(`<img src="${MEDIA}" alt="">`);
  });

  it('moves an image out of a link and leaves no empty link', () => {
    const root = body(WIDE_ROW(`<a href="https://example.org/" rel="noopener noreferrer"><img src="${MEDIA}" alt="Rathaus"></a>`));
    expect(flattenTablesOutsideContract(root)).toBe(true);
    expect(root.innerHTML).toBe(`<p>b · c · d</p><img src="${MEDIA}" alt="Rathaus">`);
    expect(root.querySelector('a')).toBeNull();
  });

  it('keeps the text of a link and moves its image after the row', () => {
    const link = `<a href="https://example.org/" rel="noopener noreferrer">Seite<img src="${MEDIA}" alt=""></a>`;
    const root = body(WIDE_ROW(link));
    flattenTablesOutsideContract(root);
    expect(root.innerHTML).toBe(
      `<p><a href="https://example.org/" rel="noopener noreferrer">Seite</a> · b · c · d</p><img src="${MEDIA}" alt="">`,
    );
  });

  // The trim of a line goes past an image at its edge and never into it, so a figure keeps its image.
  it('moves a figure out of a link at the start of a cell whole and leaves no empty link', () => {
    const figure = `<figure><img src="${MEDIA}" alt="x"><figcaption>Cap</figcaption></figure>`;
    const root = body(WIDE_ROW(`<a href="https://example.org">${figure}</a>t`));
    expect(flattenTablesOutsideContract(root)).toBe(true);
    expect(root.innerHTML).toBe(`<p>t · b · c · d</p>${figure}`);
    expect(root.querySelector('a')).toBeNull();
  });

  it('trims the text of a link past a figure at either edge', () => {
    const figure = `<figure><img src="${MEDIA}" alt="x"><figcaption>Cap</figcaption></figure>`;
    const root = body(WIDE_ROW(`<a href="https://example.org/">${figure} Seite <br>${figure}</a>`));
    flattenTablesOutsideContract(root);
    expect(root.innerHTML).toBe(`<p><a href="https://example.org/">Seite</a> · b · c · d</p>${figure}${figure}`);
  });

  it('keeps a removed caption with markup as a paragraph before the rows', () => {
    const root = body('<table><caption><strong>Preise</strong> 2026</caption><tr><td>1</td><td>2</td><td>3</td><td>4</td></tr></table>');
    flattenTablesOutsideContract(root);
    expect(root.innerHTML).toBe('<p><strong>Preise</strong> 2026</p><p>1 · 2 · 3 · 4</p>');
  });

  it('puts the images of loose content after the loose paragraphs and before the rows', () => {
    const root = body(`<table><caption>Titel<img src="${MEDIA}" alt=""></caption><tr><td>1</td><td>2</td><td>3</td><td>4</td></tr></table>`);
    flattenTablesOutsideContract(root);
    expect(root.innerHTML).toBe(`<p>Titel</p><img src="${MEDIA}" alt=""><p>1 · 2 · 3 · 4</p>`);
  });

  it('leaves a table of three columns as the same node and returns false', () => {
    const root = body('<table><tbody><tr><td>a</td><td>b</td><td>c</td></tr></tbody></table>');
    const table = root.querySelector('table');
    const before = root.innerHTML;
    expect(flattenTablesOutsideContract(root)).toBe(false);
    expect(root.querySelector('table')).toBe(table);
    expect(root.innerHTML).toBe(before);
  });

  it('counts a cell with colspan as that many columns and takes colspan off every cell', () => {
    const wide = body('<table><tbody><tr><td colspan="4">Kopf</td></tr><tr><td>1</td><td>2</td></tr></tbody></table>');
    expect(flattenTablesOutsideContract(wide)).toBe(true);
    expect(wide.innerHTML).toBe('<p>Kopf</p><p>1 · 2</p>');
    const narrow = body('<table><tbody><tr><td colspan="2">Kopf</td><td>x</td></tr></tbody></table>');
    expect(flattenTablesOutsideContract(narrow)).toBe(true);
    expect(narrow.innerHTML).toBe('<table><tbody><tr><td>Kopf</td><td>x</td></tr></tbody></table>');
  });

  it('counts the cells of an inner table for the inner table only', () => {
    const root = body(
      '<table><tbody><tr><td><table><tbody><tr><td colspan="9">innen</td></tr></tbody></table></td><td colspan="2">b</td></tr></tbody></table>',
    );
    flattenTablesOutsideContract(root);
    expect(root.innerHTML).toBe('<table><tbody><tr><td><p>innen</p></td><td>b</td></tr></tbody></table>');
  });

  it('returns false for a document without a table', () => {
    const root = body('<p>Text</p>');
    expect(flattenTablesOutsideContract(root)).toBe(false);
    expect(root.innerHTML).toBe('<p>Text</p>');
  });

  it('works in a template, with its own document', () => {
    const template = document.createElement('template');
    template.innerHTML = WIDE_ROW('a');
    expect(flattenTablesOutsideContract(template.content)).toBe(true);
    expect(template.innerHTML).toBe('<p>a · b · c · d</p>');
  });

  // The trimming cuts a line once, by the count of nodes that go, and an element learns from its
  // children whether it holds text.
  it('removes many line breaks and spaces at both ends of a cell and keeps those inside', () => {
    const edge = '<br> '.repeat(2000);
    const root = body(`<table><tbody><tr><td>${edge}<strong>${edge}A<br>B${edge}</strong>${edge}</td><td>b</td><td>c</td><td>d</td></tr></tbody></table>`);
    expect(flattenTablesOutsideContract(root)).toBe(true);
    expect(root.innerHTML).toBe('<p><strong>A<br>B</strong> · b · c · d</p>');
  });

  it('takes images out of deeply nested inline elements and keeps the ones with text', () => {
    const open = '<strong><em>'.repeat(40);
    const close = '</em></strong>'.repeat(40);
    const img = `<img src="${MEDIA}" alt="x">`;
    const root = body(`<table><tbody><tr><td>${open}${img}${close}</td><td>${open}${img}text${close}</td><td>c</td><td>d</td></tr></tbody></table>`);
    flattenTablesOutsideContract(root);
    expect(root.innerHTML).toBe(`<p>${open}text${close} · c · d</p>${img}${img}`);
  });

  it('keeps spaces between two words and trims a long run of them at the end', () => {
    const run = ' '.repeat(20_000);
    const root = body(WIDE_ROW(`x${run}y${run}`));
    flattenTablesOutsideContract(root);
    expect(root.innerHTML).toBe(`<p>x${run}y · b · c · d</p>`);
  });

  // A wide limit on purpose. A trim that starts again at every run of spaces took a second for
  // this cell and grew with the square. A walk from the edge takes a few milliseconds.
  it(
    'trims a cell with a long run of spaces inside its text within five seconds',
    () => {
      const root = body(WIDE_ROW('x' + ' '.repeat(49_000) + 'y'));
      const start = performance.now();
      flattenTablesOutsideContract(root);
      expect(performance.now() - start).toBeLessThan(5000);
      expect(root.querySelector('p')?.textContent?.length).toBe(49_002 + ' · b · c · d'.length);
    },
    30_000,
  );
});
