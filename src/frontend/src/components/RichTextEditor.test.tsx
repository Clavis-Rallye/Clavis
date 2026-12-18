import { lazy, StrictMode, Suspense } from 'react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Editor } from '@tiptap/react';
import { axe } from 'vitest-axe';
import RichTextEditor from './RichTextEditor';
import { AuthContext } from '../auth/AuthContext';
import i18n from '../i18n';
import apiClient, { ApiError } from '../api/client';
import { WEB_PASTE_HTML, WORD_PASTE_HTML } from '../utils/pasteFixtures';
import { PASTE_BUDGET } from '../utils/cleanPastedHtml';

// ProseMirror scrolls the cursor into view and asks for rectangles jsdom lacks.
const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] });
Range.prototype.getClientRects = emptyRects as unknown as Range['getClientRects'];
Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
Element.prototype.getClientRects = emptyRects as unknown as Element['getClientRects'];
document.elementFromPoint = () => null;

const LazyRichTextEditor = lazy(() => Promise.resolve({ default: RichTextEditor }));

const orgUser = {
  id: 'u0',
  email: 'admin@example.com',
  display_name: 'Admin',
  role: 'org_admin' as const,
  organization_id: 'org-1',
  organization_slug: 'stadt',
};

const withOrgAuth = (children: ReactNode) => (
  <AuthContext.Provider
    value={{
      user: orgUser,
      isAuthenticated: true,
      isLoading: false,
      login: vi.fn(),
      logout: vi.fn(),
      checkAuth: vi.fn(),
      needsTwoFactorSetup: () => false,
    }}
  >
    {children}
  </AuthContext.Provider>
);

describe('RichTextEditor', () => {
  it('renders the toolbar with the image tool when an organisation is known', async () => {
    render(<RichTextEditor value="" onChange={vi.fn()} ariaLabel="Beschreibung" orgSlug="stadt" />);
    expect(await screen.findByRole('textbox', { name: 'Beschreibung' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Fett' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Bild einfügen' })).toBeInTheDocument();
  });

  it('hides the image tool without an organisation', async () => {
    render(<RichTextEditor value="" onChange={vi.fn()} ariaLabel="Beschreibung" />);
    await screen.findByRole('textbox', { name: 'Beschreibung' });
    expect(screen.queryByRole('button', { name: 'Bild einfügen' })).not.toBeInTheDocument();
  });

  it('hides the image tool when allowImages is false, even with an organisation session open', async () => {
    render(
      withOrgAuth(
        <RichTextEditor value="" onChange={vi.fn()} ariaLabel="Beschreibung" allowImages={false} />,
      ),
    );
    await screen.findByRole('textbox', { name: 'Beschreibung' });
    expect(screen.queryByRole('button', { name: 'Bild einfügen' })).not.toBeInTheDocument();
  });

  it('converts legacy plain text into paragraphs on load', async () => {
    render(
      <RichTextEditor value={'Erste Zeile\nZweite Zeile\n\nAbsatz zwei'} onChange={vi.fn()} ariaLabel="Beschreibung" />,
    );
    const box = await screen.findByRole('textbox', { name: 'Beschreibung' });
    await waitFor(() => expect(box.querySelectorAll('p')).toHaveLength(2));
    expect(box.querySelector('br')).not.toBeNull();
    expect(box.textContent).toContain('Absatz zwei');
  });

  it('opens the image dialog and refuses to insert without alt text', async () => {
    const user = userEvent.setup();
    render(<RichTextEditor value="" onChange={vi.fn()} ariaLabel="Beschreibung" orgSlug="stadt" />);
    await user.click(await screen.findByRole('button', { name: 'Bild einfügen' }));
    const dialog = await screen.findByRole('dialog', { name: 'Bild einfügen' });
    expect(dialog).toBeInTheDocument();
    const insert = screen.getByRole('button', { name: 'Einfügen' });
    expect(insert).toBeDisabled();
    const input = screen.getByTestId('rich-text-image-input') as HTMLInputElement;
    await user.upload(input, new File([new Uint8Array([137, 80, 78, 71])], 'rathaus.png', { type: 'image/png' }));
    expect(insert).toBeEnabled();
    await user.click(insert);
    expect(await screen.findByText('Bitte beschreibe das Bild in einem Satz.')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Bild einfügen' })).toBeInTheDocument();
  });

  // A creator reads why the server refused an image in a
  // text. The reason comes from the error code, not from the server's text.
  describe('a refused image upload', () => {
    afterEach(async () => {
      vi.restoreAllMocks();
      await i18n.changeLanguage('de');
    });

    const uploadRefused = async (error: ApiError, labels: { image: string; alt: RegExp; insert: string }) => {
      const post = vi.spyOn(apiClient, 'post').mockRejectedValue(error);
      const user = userEvent.setup();
      render(<RichTextEditor value="" onChange={vi.fn()} ariaLabel="Beschreibung" orgSlug="stadt" />);
      await user.click(await screen.findByRole('button', { name: labels.image }));
      await screen.findByRole('dialog', { name: labels.image });
      await user.upload(
        screen.getByTestId('rich-text-image-input'),
        new File(['no picture'], 'rathaus.png', { type: 'image/png' }),
      );
      await user.type(screen.getByRole('textbox', { name: labels.alt }), 'Rathaus');
      await user.click(screen.getByRole('button', { name: labels.insert }));
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
      return user;
    };

    const de = { image: 'Bild einfügen', alt: /Alternativtext/, insert: 'Einfügen' };

    it('says in German that the file is no readable picture, outside the closed dialog', async () => {
      const user = await uploadRefused(
        new ApiError(415, 'The uploaded file claims to be an image but cannot be decoded as one', 'IMAGE_NOT_DECODABLE'),
        de,
      );
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Diese Datei ist kein lesbares Bild. Bitte wähle ein anderes Bild.',
      );
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(screen.queryByText(/cannot be decoded/)).not.toBeInTheDocument();

      // The next try starts clean: no reason left, no file of the last try.
      await user.click(screen.getByRole('button', { name: 'Bild einfügen' }));
      await screen.findByRole('dialog', { name: 'Bild einfügen' });
      expect(screen.queryByText(/kein lesbares Bild/)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Einfügen' })).toBeDisabled();
    });

    it('says in English that the file is no readable picture', async () => {
      await i18n.changeLanguage('en');
      const image = i18n.t('common:richTextEditor.image');
      await uploadRefused(new ApiError(415, 'cannot be decoded', 'IMAGE_NOT_DECODABLE'), {
        image,
        alt: /alt text/i,
        insert: i18n.t('common:richTextEditor.imageDialog.insert'),
      });
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'This file is not a readable picture. Please choose another image.',
      );
    });

    it('says that the image is too large', async () => {
      await uploadRefused(new ApiError(413, 'Image exceeds the decode size limit', 'IMAGE_TOO_LARGE'), de);
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Das Bild ist zu groß. Bitte wähle ein Bild mit geringerer Auflösung.',
      );
      expect(screen.queryByText(/decode size limit/)).not.toBeInTheDocument();
    });

    it('leaves a failure without a known code to the dialog, which stays open', async () => {
      await uploadRefused(new ApiError(500, 'Internal Server Error'), de);
      expect(
        await screen.findByText('Das Bild konnte nicht hochgeladen werden. Bitte versuche es erneut.'),
      ).toBeInTheDocument();
      expect(screen.getByRole('dialog', { name: 'Bild einfügen' })).toBeInTheDocument();
    });
  });

  it('survives effect replay under a Suspense boundary with a lazy wrapper in StrictMode', async () => {
    const onChange = vi.fn();
    const { rerender, unmount } = render(
      <StrictMode>
        <Suspense fallback={null}>
          <LazyRichTextEditor value="<p>Hallo</p>" onChange={onChange} ariaLabel="Beschreibung" />
        </Suspense>
      </StrictMode>,
    );

    const box = await screen.findByRole('textbox', { name: 'Beschreibung' });
    expect(box.textContent).toContain('Hallo');

    rerender(
      <StrictMode>
        <Suspense fallback={null}>
          <LazyRichTextEditor value="<p>Neu</p>" onChange={onChange} ariaLabel="Beschreibung" />
        </Suspense>
      </StrictMode>,
    );

    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Beschreibung' }).textContent).toContain('Neu'),
    );

    expect(() => unmount()).not.toThrow();
  });

  it('has no accessibility violations', async () => {
    const { container } = render(
      <RichTextEditor value="<p>Hallo</p>" onChange={vi.fn()} ariaLabel="Beschreibung" orgSlug="stadt" />,
    );
    await screen.findByRole('textbox', { name: 'Beschreibung' });
    expect(await axe(container)).toHaveNoViolations();
  });

  // The frame around the editor draws the focus
  // frame of the other outlined fields while the focus is inside it. The rule
  // rides on the frame's own class (jsdom cascades no stylesheet), matching the
  // pattern of AppShell's a11y tests.
  it('draws the outlined fields\' focus frame with focus-within, without a layout shift', async () => {
    render(<RichTextEditor value="" onChange={vi.fn()} ariaLabel="Beschreibung" />);
    await screen.findByRole('textbox', { name: 'Beschreibung' });

    const frame = screen.getByRole('toolbar').parentElement!;
    const frameCss = Array.from(document.styleSheets)
      .flatMap((sheet) => Array.from((sheet as CSSStyleSheet).cssRules))
      .map((rule) => rule.cssText)
      .filter((text) => Array.from(frame.classList).some((cls) => text.includes(cls)))
      .join('\n');

    // The focused outlined field of theme.ts: border colour #1D47A4, 2 px
    // (jsdom's cssText serialises the border colour as rgb()).
    expect(frameCss).toMatch(
      /:focus-within[^{]*\{[^}]*border-color:\s*(?:#1D47A4|rgb\(29,\s*71,\s*164\))/i,
    );
    // The second pixel is an inset shadow, so the border box keeps its size
    // and nothing shifts when the focus enters.
    expect(frameCss).toMatch(/:focus-within[^{]*\{[^}]*box-shadow:\s*inset 0 0 0 1px #1D47A4/i);
  });

  // Pasted HTML is cleaned before the editor reads it: what shows in the
  // editor is what will be stored.
  describe('pasting', () => {
    const paste = (box: HTMLElement, data: { html?: string; text?: string }) => {
      fireEvent.paste(box, {
        clipboardData: {
          getData: (type: string) => (type === 'text/html' ? data.html ?? '' : type === 'text/plain' ? data.text ?? '' : ''),
          types: [data.html ? 'text/html' : '', data.text ? 'text/plain' : ''].filter(Boolean),
          files: [],
          items: [],
        },
      });
    };

    const setup = async () => {
      const onChange = vi.fn();
      render(<RichTextEditor value="" onChange={onChange} ariaLabel="Beschreibung" orgSlug="stadt" />);
      const box = await screen.findByRole('textbox', { name: 'Beschreibung' });
      return { box, onChange, lastHtml: () => onChange.mock.calls.at(-1)?.[0] as string };
    };

    it('refuses a paste over a budget with a note and inserts nothing, not even its plain text', async () => {
      const { box, onChange } = await setup();
      const deep = '<div>'.repeat(PASTE_BUDGET.depth + 1) + 'zu tief' + '</div>'.repeat(PASTE_BUDGET.depth + 1);
      paste(box, { html: deep, text: 'zu tief' });
      expect(await screen.findByText(/zu groß|too large/)).toBeInTheDocument();
      expect(box.textContent).toBe('');
      expect(onChange).not.toHaveBeenCalled();
      // The next paste that fits closes the note and is inserted.
      paste(box, { html: '<p>passt</p>', text: 'passt' });
      await waitFor(() => expect(box.textContent).toBe('passt'));
      expect(screen.queryByText(/zu groß|too large/)).toBeNull();
    });

    it('turns the Word sample into the editor\'s list, formatting and table', async () => {
      const { box, lastHtml } = await setup();
      paste(box, { html: WORD_PASTE_HTML, text: 'Aus Word: Treffpunkt' });
      await waitFor(() => expect(box.querySelector('table')).not.toBeNull());
      expect(lastHtml()).toBe(
        '<p><strong>Aus Word: Treffpunkt</strong></p>' +
          '<ul><li><p>Word-Punkt eins</p></li><li><p>Word-Punkt zwei</p></li></ul>' +
          '<p><em>Kursiv aus Word</em> und gelb markiert</p>' +
          '<table><tbody><tr><td><p>Zelle 1</p></td><td><p>Zelle 2</p></td></tr></tbody></table>' +
          // The editor keeps a paragraph after a table to write in.
          '<p></p>',
      );
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('says how many images it left out, can be closed and goes away on the next paste', async () => {
      const user = userEvent.setup();
      const { box, lastHtml } = await setup();
      paste(box, { html: WEB_PASTE_HTML });
      expect(await screen.findByRole('alert')).toHaveTextContent(
        '1 Bild wurde nicht übernommen. Bilder fügst du mit der Bild-Schaltfläche ein.',
      );
      expect(box.querySelector('img')).toBeNull();
      expect(lastHtml()).toContain('<h2>Aus dem Web: Öffnungszeiten</h2>');
      expect(lastHtml()).not.toContain('<img');

      await user.click(within(screen.getByRole('alert')).getByRole('button'));
      await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());

      paste(box, { html: `${WEB_PASTE_HTML}<img src="https://example.org/b.jpg"><img src="https://example.org/c.jpg">` });
      expect(await screen.findByRole('alert')).toHaveTextContent(
        '3 Bilder wurden nicht übernommen. Bilder fügst du mit der Bild-Schaltfläche ein.',
      );
      paste(box, { text: 'nur Text' });
      await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    });

    it('says it in English', async () => {
      await i18n.changeLanguage('en');
      try {
        const { box } = await setup();
        paste(box, { html: WEB_PASTE_HTML });
        expect(await screen.findByRole('alert')).toHaveTextContent(
          '1 image was left out. Add images with the image button.',
        );
      } finally {
        await i18n.changeLanguage('de');
      }
    });

    it('keeps the target of a pasted link whose text is an address', async () => {
      const { box, lastHtml } = await setup();
      // The HTML a Word file written with LibreOffice puts on the clipboard.
      paste(box, {
        html:
          '<meta charset="utf-8"><p style="margin-bottom: 0cm; line-height: 100%"><span style="font-family: Calibri, sans-serif">Mehr auf ' +
          '<a href="https://www.augsburg.de/"><span style="color: #0563c1"><u>augsburg.de</u></span></a>.</span></p>' +
          '<p><a href="https://www.fuggerei.de/de/besuch">fuggerei.de</a></p>',
        text: 'Mehr auf augsburg.de.\nfuggerei.de',
      });
      await waitFor(() => expect(lastHtml()).toContain('augsburg.de'));
      expect(lastHtml()).toContain('href="https://www.augsburg.de/"');
      expect(lastHtml()).toContain('href="https://www.fuggerei.de/de/besuch"');
      expect(lastHtml()).not.toContain('http://');
    });

    it('links an address in pasted text with https', async () => {
      const { box, lastHtml } = await setup();
      paste(box, { text: 'Mehr auf augsburg.de' });
      await waitFor(() => expect(lastHtml()).toContain('href="https://augsburg.de"'));
    });

    it('pastes plain text as before', async () => {
      const { box, lastHtml } = await setup();
      paste(box, { text: 'Nur ein Satz' });
      await waitFor(() => expect(lastHtml()).toBe('<p>Nur ein Satz</p>'));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  describe('code and code blocks are off', () => {
    const typeInto = async (keys: string) => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      render(<RichTextEditor value="" onChange={onChange} ariaLabel="Beschreibung" orgSlug="stadt" />);
      const box = await screen.findByRole('textbox', { name: 'Beschreibung' });
      await user.click(box);
      await user.keyboard(keys);
      return { box, onChange, user };
    };

    it('keeps a word between backticks as plain text', async () => {
      const { box } = await typeInto('so `ls` ok');
      expect(box.querySelector('code')).toBeNull();
      expect(box.textContent).toBe('so `ls` ok');
    });

    it('keeps three backticks and a space as plain text', async () => {
      const { box } = await typeInto('```{ }x');
      expect(box.querySelector('pre')).toBeNull();
      expect(box.querySelector('code')).toBeNull();
      expect(box.textContent).toBe('``` x');
    });

    it('makes nothing of Mod+E', async () => {
      const { box } = await typeInto('wort{Control>}e{/Control}x');
      expect(box.querySelector('code')).toBeNull();
      expect(box.textContent).toBe('wortx');
    });

    it('makes nothing of Mod+Alt+C', async () => {
      const { box } = await typeInto('wort{Control>}{Alt>}c{/Alt}{/Control}');
      expect(box.querySelector('pre')).toBeNull();
      expect(box.querySelector('code')).toBeNull();
    });
  });
});

describe('RichTextEditor length limit', () => {
  const LIMIT = 50_000;
  // `<p>` and `</p>` are seven characters of the stored text.
  const documentOf = (length: number) => `<p>${'a'.repeat(length - 7)}</p>`;

  it('says in German, at the field, that the text is one character too long', async () => {
    await i18n.changeLanguage('de');
    render(<RichTextEditor value={documentOf(LIMIT + 1)} onChange={vi.fn()} ariaLabel="Beschreibung" />);
    const box = await screen.findByRole('textbox', { name: 'Beschreibung' });
    const message = await screen.findByText(
      'Der Text ist zu lang: 50.001 von höchstens 50.000 Zeichen, Formatierung eingerechnet.',
    );
    await waitFor(() => expect(box).toHaveAttribute('aria-invalid', 'true'));
    expect(box).toHaveAttribute('aria-describedby', message.id);
  });

  it('says it in English with the numbers of that locale', async () => {
    await i18n.changeLanguage('en');
    render(<RichTextEditor value={documentOf(LIMIT + 1)} onChange={vi.fn()} ariaLabel="Description" />);
    expect(
      await screen.findByText(
        'The text is too long: 50,001 of at most 50,000 characters, formatting included.',
      ),
    ).toBeInTheDocument();
    await i18n.changeLanguage('de');
  });

  it('shows nothing at the limit', async () => {
    await i18n.changeLanguage('de');
    render(<RichTextEditor value={documentOf(LIMIT)} onChange={vi.fn()} ariaLabel="Beschreibung" />);
    const box = await screen.findByRole('textbox', { name: 'Beschreibung' });
    await waitFor(() => expect(box.textContent?.length).toBe(LIMIT - 7));
    expect(screen.queryByText(/zu lang/)).not.toBeInTheDocument();
    expect(box).not.toHaveAttribute('aria-invalid');
    expect(box).not.toHaveAttribute('aria-describedby');
  });

  it('takes the message away again when the text is shortened', async () => {
    await i18n.changeLanguage('de');
    const { rerender } = render(
      <RichTextEditor value={documentOf(LIMIT + 1)} onChange={vi.fn()} ariaLabel="Beschreibung" />,
    );
    const box = await screen.findByRole('textbox', { name: 'Beschreibung' });
    await screen.findByText(/zu lang/);
    rerender(<RichTextEditor value={documentOf(LIMIT)} onChange={vi.fn()} ariaLabel="Beschreibung" />);
    await waitFor(() => expect(screen.queryByText(/zu lang/)).not.toBeInTheDocument());
    expect(box).not.toHaveAttribute('aria-invalid');
  });
});

describe('RichTextEditor undo after opening a text', () => {
  // The stored HTML of an image or a link has other attributes than the HTML the editor writes:
  // no `loading`, and `href` before `target` and `rel`. Opening it must still give no undo step.
  const STORED: Record<string, string> = {
    'an image': '<p>Vor dem Rathaus</p><img src="/api/orgs/stadt/media/content/rathaus.jpg" alt="Das Rathaus">',
    'an image with a caption':
      '<figure data-width="50"><img src="/api/orgs/stadt/media/content/rathaus.jpg" alt="Das Rathaus"><figcaption>Am Markt</figcaption></figure><p>Text</p>',
    'a link': '<p>Mehr auf <a href="https://example.org/seite" target="_blank" rel="noopener noreferrer">der Seite</a>.</p>',
  };

  const open = async (value: string) => {
    await i18n.changeLanguage('de');
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { container } = render(
      <RichTextEditor value={value} onChange={onChange} ariaLabel="Beschreibung" orgSlug="stadt" />,
    );
    const box = await screen.findByRole('textbox', { name: 'Beschreibung' });
    const { editor } = container.querySelector('.ProseMirror') as HTMLElement & { editor: Editor };
    return { box, editor, onChange, undo: screen.getByRole('button', { name: 'Rückgängig' }), user };
  };

  it.each(Object.keys(STORED))('is not possible after opening a text with %s', async (key) => {
    const { box, editor, onChange, undo, user } = await open(STORED[key]);
    expect(editor.can().undo()).toBe(false);
    expect(undo).toBeDisabled();

    // A click into the text changes nothing either.
    await user.click(box);
    expect(editor.can().undo()).toBe(false);
    expect(undo).toBeDisabled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('is possible after a real edit and takes back only that edit', async () => {
    const { box, editor, onChange, undo, user } = await open(STORED['an image']);
    const opened = editor.getHTML();
    await user.click(box);
    await user.keyboard('X');
    await waitFor(() => expect(undo).toBeEnabled());
    expect(box.textContent).toContain('X');
    expect(onChange).toHaveBeenCalled();

    await user.click(undo);
    await waitFor(() => expect(undo).toBeDisabled());
    expect(editor.getHTML()).toBe(opened);
  });
});
