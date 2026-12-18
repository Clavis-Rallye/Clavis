import { describe, it, expect, beforeEach, vi } from 'vitest';
import i18n from '../i18n';

// The components pass the t of useTranslation('content'); the messages live
// in that namespace. Bind the global instance the same way.
const contentT = (lng: string) => i18n.getFixedT(lng, 'content');
import apiClient from './client';
import { ApiError } from './client';
import {
  contentExportErrorMessage,
  contentImportErrorKey,
  contentImportErrorMessage,
  contentPathInWords,
  exportContent,
  importContent,
  previewContentImport,
} from './contentTransfer';

vi.mock('./client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./client')>();
  return {
    ...actual,
    default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  };
});

// The API answers its refusals with a code and extra fields, so the message
// says what the person can do instead of quoting the English detail.
const refused = (status: number, errorCode?: string, payload: Record<string, unknown> = {}) =>
  new ApiError(status, 'The English detail', errorCode, payload);

describe('contentTransfer API calls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('exports through the kind route with a blob answer and the API file name', async () => {
    const blob = new Blob(['zip'], { type: 'application/zip' });
    vi.mocked(apiClient.get).mockResolvedValue({
      data: blob,
      headers: { 'content-disposition': 'attachment; filename="meine-rallye.zip"' },
    });

    const download = await exportContent('test-org', 'rallye', 'r1');

    expect(apiClient.get).toHaveBeenCalledWith('/api/orgs/test-org/rallyes/r1/export', {
      responseType: 'blob',
    });
    expect(download.blob).toBe(blob);
    expect(download.fileName).toBe('meine-rallye.zip');
  });

  it('takes the umlauts of the file name and answers nothing when the header is missing', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({
        data: new Blob([]),
        headers: { 'content-disposition': 'attachment; filename="rallye-größe.zip"' },
      })
      .mockResolvedValueOnce({ data: new Blob([]), headers: {} });

    expect((await exportContent('test-org', 'station', 's1')).fileName).toBe('rallye-größe.zip');
    expect((await exportContent('test-org', 'challenge', 'c1')).fileName).toBe('');
  });

  it('sends the file as the one multipart part of the preview', async () => {
    const answer = {
      kind: 'rallye',
      title: { de: 'Meine Rallye' },
      stations: 2,
      challenges: 3,
      images: 1,
      languages: ['de'],
      languages_not_enabled: [],
    };
    vi.mocked(apiClient.post).mockResolvedValue({ data: answer });
    const file = new File(['zip'], 'rallye.zip', { type: 'application/zip' });

    const preview = await previewContentImport('test-org', file);

    expect(apiClient.post).toHaveBeenCalledWith('/api/orgs/test-org/content/import/preview', expect.any(FormData));
    const form = vi.mocked(apiClient.post).mock.calls[0][1] as FormData;
    expect(form.get('file')).toBe(file);
    expect(preview).toEqual(answer);
  });

  it('imports through the import route and answers kind and id', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({ data: { kind: 'station', id: 's-new' } });
    const file = new File(['zip'], 'station.zip', { type: 'application/zip' });

    const result = await importContent('test-org', file);

    expect(apiClient.post).toHaveBeenCalledWith('/api/orgs/test-org/content/import', expect.any(FormData));
    expect(result).toEqual({ kind: 'station', id: 's-new' });
  });
});

describe('contentImportErrorKey', () => {
  it('names each refusal of the API, and null for an unknown failure', () => {
    expect(contentImportErrorKey(refused(413, 'CONTENT_FILE_TOO_LARGE'))).toBe('transfer.errors.fileTooLarge');
    expect(contentImportErrorKey(refused(415, 'CONTENT_FILE_NOT_ZIP'))).toBe('transfer.errors.notZip');
    expect(contentImportErrorKey(refused(422, 'CONTENT_FILE_UNSAFE'))).toBe('transfer.errors.unsafe');
    expect(contentImportErrorKey(refused(422, 'CONTENT_FILE_INVALID', { path: 'rallye.title' }))).toBe(
      'transfer.errors.invalid',
    );
    expect(contentImportErrorKey(refused(422, 'CONTENT_FILE_IMAGE', { image: 'images/0001.jpg' }))).toBe(
      'transfer.errors.image',
    );
    expect(contentImportErrorKey(refused(404))).toBeNull();
    expect(contentImportErrorKey(new Error('no network'))).toBeNull();
  });

  it('separates an unknown format from a known but unread version', () => {
    expect(contentImportErrorKey(refused(422, 'CONTENT_FILE_UNKNOWN_FORMAT', { version: null }))).toBe(
      'transfer.errors.unknownFormat',
    );
    expect(contentImportErrorKey(refused(422, 'CONTENT_FILE_UNKNOWN_FORMAT', { version: 2 }))).toBe(
      'transfer.errors.unknownVersion',
    );
    // A file of another format can carry the version that is read here. That is no newer version.
    expect(contentImportErrorKey(refused(422, 'CONTENT_FILE_UNKNOWN_FORMAT', { version: 1 }))).toBe(
      'transfer.errors.unknownFormat',
    );
    // A version that is not a number is never said aloud.
    expect(contentImportErrorKey(refused(422, 'CONTENT_FILE_UNKNOWN_FORMAT', { version: 'a string' }))).toBe(
      'transfer.errors.unknownFormat',
    );
  });

  it('has a sentence in both languages for every refusal', () => {
    const refusals = [
      refused(413, 'CONTENT_FILE_TOO_LARGE'),
      refused(415, 'CONTENT_FILE_NOT_ZIP'),
      refused(422, 'CONTENT_FILE_UNKNOWN_FORMAT', { version: null }),
      refused(422, 'CONTENT_FILE_UNKNOWN_FORMAT', { version: 2 }),
      refused(422, 'CONTENT_FILE_UNSAFE'),
      refused(422, 'CONTENT_FILE_INVALID'),
      refused(422, 'CONTENT_FILE_IMAGE'),
      refused(413),
      refused(429),
      refused(0),
    ];
    for (const lng of ['de', 'en']) {
      for (const err of refusals) {
        const key = contentImportErrorKey(err);
        expect(i18n.exists(`content:${key}`, { lng, fallbackLng: false }), `${lng} ${key}`).toBe(true);
      }
    }
  });

  it('covers the statuses that come without a code', () => {
    // A proxy answers 413 with no JSON body at all.
    expect(contentImportErrorKey(refused(413))).toBe('transfer.errors.fileTooLarge');
    expect(contentImportErrorKey(refused(429))).toBe('transfer.errors.rateLimited');
    expect(contentImportErrorKey(refused(0, undefined, {}))).toBe('transfer.errors.connection');
  });
});

describe('contentImportErrorMessage', () => {
  let t: ReturnType<typeof contentT>;
  beforeEach(async () => {
    await i18n.changeLanguage('de');
    t = contentT('de');
  });

  it('words a coded refusal in the interface language', () => {
    expect(contentImportErrorMessage(refused(415, 'CONTENT_FILE_NOT_ZIP'), t)).toBe(
      'Die Datei ist kein ZIP-Archiv. Bitte wähle eine Datei, die aus Clavis exportiert wurde.',
    );
  });

  it('names the version of an unknown format when it is a number', () => {
    expect(
      contentImportErrorMessage(refused(422, 'CONTENT_FILE_UNKNOWN_FORMAT', { version: 2 }), t),
    ).toBe(
      'Die Datei hat das Dateiformat in Version 2. Diese Installation kann es noch nicht lesen. Bitte aktualisiere zuerst die Installation.',
    );
  });

  it('names the place of an invalid part in words, never the raw path', () => {
    const message = contentImportErrorMessage(
      refused(422, 'CONTENT_FILE_INVALID', { path: 'rallye.stations.0.title' }),
      t,
    );
    expect(message).toBe(
      'Ein Teil der Datei ist unbrauchbar: Rallye, Station 1, Titel. Bitte exportiere die Inhalte erneut aus Clavis.',
    );
    expect(message).not.toContain('rallye.stations');
  });

  it('stays generic for a place it cannot word and for an unknown failure', () => {
    expect(
      contentImportErrorMessage(refused(422, 'CONTENT_FILE_INVALID', { path: 'a.unknown.part' }), t),
    ).toBe('Ein Teil der Datei ist unbrauchbar. Bitte exportiere die Inhalte erneut aus Clavis.');
    expect(contentImportErrorMessage(new Error('x'), t)).toBe(
      'Der Import ist fehlgeschlagen. Bitte versuche es erneut.',
    );
  });
});

describe('contentPathInWords', () => {
  let t: ReturnType<typeof contentT>;
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    t = contentT('en');
  });

  it('words a known place with positions in English', () => {
    expect(contentPathInWords('rallye.stations.1.challenges.0.title', t)).toBe(
      'Rallye, Station 2, Challenge 1, Title',
    );
  });

  it('answers null for an unknown part and for a missing path', () => {
    expect(contentPathInWords('rallye.unknown_field', t)).toBeNull();
    expect(contentPathInWords(undefined, t)).toBeNull();
    expect(contentPathInWords(42, t)).toBeNull();
  });
});

describe('contentExportErrorMessage', () => {
  let t: ReturnType<typeof contentT>;
  beforeEach(async () => {
    await i18n.changeLanguage('de');
    t = contentT('de');
  });

  it('gives the export refusals their own sentences', () => {
    expect(contentExportErrorMessage(refused(413, 'CONTENT_TRANSFER_TOO_LARGE'), t)).toBe(
      'Der Inhalt ist zu groß für eine Datei. Reduziere zum Beispiel Bilder und versuche es erneut.',
    );
    // A proxy answers 413 with no code.
    expect(contentExportErrorMessage(refused(413), t)).toBe(
      'Der Inhalt ist zu groß für eine Datei. Reduziere zum Beispiel Bilder und versuche es erneut.',
    );
    expect(contentExportErrorMessage(refused(422, 'CONTENT_TRANSFER_INVALID'), t)).toBe(
      'Diese Inhalte lassen sich nicht exportieren: eine Aufgabe hat eine Bewertung, die keine Datei tragen kann. Prüfe die Punkte der Aufgaben.',
    );
    expect(contentExportErrorMessage(refused(422, 'CONTENT_TRANSFER_INVALID'), contentT('en'))).toBe(
      'This content cannot be exported: a challenge has a scoring value that a file cannot carry. Check the points of the challenges.',
    );
    expect(contentExportErrorMessage(refused(429), t)).toBe(
      'Zu viele Exporte in kurzer Zeit. Bitte warte einen Moment und versuche es erneut.',
    );
    expect(contentExportErrorMessage(refused(0), t)).toBe(
      'Die Verbindung zum Server ist verloren gegangen. Prüfe dein Netz und versuche es erneut.',
    );
    expect(contentExportErrorMessage(refused(404), t)).toBe(
      'Die Datei konnte nicht erstellt werden. Bitte versuche es erneut.',
    );
    expect(contentExportErrorMessage(new Error('x'), t)).toBe(
      'Die Datei konnte nicht erstellt werden. Bitte versuche es erneut.',
    );
  });
});
