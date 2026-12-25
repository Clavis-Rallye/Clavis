import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import SafeHtml from './SafeHtml';
import RichTextEditor from './RichTextEditor';

// ProseMirror scrolls the cursor into view and asks for rectangles jsdom lacks.
const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] });
Range.prototype.getClientRects = emptyRects as unknown as Range['getClientRects'];
Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
Element.prototype.getClientRects = emptyRects as unknown as Element['getClientRects'];
document.elementFromPoint = () => null;

const SRC = '/api/orgs/stadt/media/0000/media/abc_rathaus.png';
const SIZES = ['25', '50', '75', '100'];
const IMAGES =
  SIZES.map((w) => `<img src="${SRC}" alt="Bild ${w}" data-width="${w}">`).join('') +
  SIZES.map((w) => `<figure data-width="${w}"><img src="${SRC}" alt="Figur ${w}"><figcaption>${w}</figcaption></figure>`).join('');

/** jsdom has no layout, so the tests read the rules the styles put on the page. */
const PHONE = /^\(max-width:\s*479\.95px\)$/;

interface PhoneRule {
  selectors: string[];
  declarations: string;
}

/** The style rules inside the phone media query whose selector contains `scope`. */
const phoneRules = (scope: string): PhoneRule[] => {
  const rules: PhoneRule[] = [];
  for (const sheet of [...document.styleSheets]) {
    for (const rule of [...sheet.cssRules]) {
      if (!(rule instanceof CSSMediaRule) || !PHONE.test(rule.media.mediaText)) continue;
      for (const inner of [...rule.cssRules]) {
        if (inner instanceof CSSStyleRule && inner.selectorText.includes(scope)) {
          rules.push({
            selectors: inner.selectorText.split(',').map((part) => part.trim()),
            declarations: inner.style.cssText,
          });
        }
      }
    }
  }
  return rules;
};

const cssClass = (element: Element) => '.' + element.className.split(/\s+/).filter((c) => c.startsWith('css-'))[0];

describe('a small image on a phone', () => {
  it('takes at least half the text below 480 px in a rendered text', () => {
    const { container } = render(<SafeHtml orgSlug="stadt" html={`<p>Vorher</p>${IMAGES}`} />);
    const cls = cssClass(container.firstElementChild as Element);
    expect(phoneRules(cls)).toEqual([
      {
        selectors: [`${cls} figure[data-width="25"]`, `${cls} img[data-width="25"]`],
        declarations: 'min-width: 50%;',
      },
    ]);
  });

  it('keeps the stored widths of all sizes as the base rules', () => {
    const { container } = render(<SafeHtml orgSlug="stadt" html={`<p>Vorher</p>${IMAGES}`} />);
    for (const w of SIZES) {
      expect(getComputedStyle(container.querySelector(`img[data-width="${w}"]`) as Element).width).toBe(`${w}%`);
      expect(getComputedStyle(container.querySelector(`figure[data-width="${w}"]`) as Element).width).toBe(`${w}%`);
    }
  });

  it('takes at least half the text below 480 px in the editor, so the creator sees the same', async () => {
    render(<RichTextEditor value={`<p>Vorher</p>${IMAGES}`} onChange={() => {}} ariaLabel="Beschreibung" orgSlug="stadt" />);
    const box = await screen.findByRole('textbox', { name: 'Beschreibung' });
    expect(box.querySelector('img[data-width="25"]')).not.toBeNull();
    expect(box.querySelector('figure[data-width="25"]')).not.toBeNull();
    const rules = phoneRules('.ProseMirror');
    expect(rules).toHaveLength(1);
    expect(rules[0].selectors).toHaveLength(1);
    expect(rules[0].selectors[0]).toMatch(/ \.ProseMirror \[data-width="25"\]$/);
    expect(rules[0].declarations).toBe('min-width: 50%;');
  });
});
