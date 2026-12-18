import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'vitest-axe';
import React, { useState } from 'react';
import ContentImportDialog from './ContentImportDialog';
import { AuthContext } from '../auth/AuthContext';
import apiClient from '../api/client';
import { ApiError } from '../api/client';
import type { ContentImportResult, ContentPreview } from '../api/contentTransfer';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  };
});

const user = {
  id: 'u1',
  email: 'admin@example.com',
  display_name: 'Admin',
  role: 'org_admin' as const,
  organization_id: 'org-1',
  organization_slug: 'test-org',
};

const PREVIEW_URL = '/api/orgs/test-org/content/import/preview';
const IMPORT_URL = '/api/orgs/test-org/content/import';

const rallyePreview: ContentPreview = {
  kind: 'rallye',
  title: { de: 'Meine Rallye', en: 'My rallye' },
  stations: 2,
  challenges: 5,
  images: 1,
  languages: ['de', 'en'],
  languages_not_enabled: [],
};

const stationPreview: ContentPreview = {
  kind: 'station',
  title: { de: 'Rathaus' },
  stations: 1,
  challenges: 0,
  images: 3,
  languages: ['de', 'ar'],
  languages_not_enabled: ['ar'],
};

const challengePreview: ContentPreview = {
  kind: 'challenge',
  title: { de: 'Fotoaufgabe' },
  stations: 0,
  challenges: 1,
  images: 0,
  languages: ['de'],
  languages_not_enabled: [],
};

const file = (name = 'rallye.zip') => new File(['zip'], name, { type: 'application/zip' });

/** A promise that a test settles by hand, for answers that arrive late. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// Opens the dialog from a button, so the focus can come back to it.
const Harness: React.FC<{
  openedFrom?: 'rallye' | 'station' | 'challenge';
  onImported?: (result: ContentImportResult) => void;
  onCancel?: () => void;
  open?: boolean;
}> = ({ openedFrom = 'rallye', onImported = vi.fn(), onCancel = vi.fn(), open }) => {
  const [isOpen, setOpen] = useState(open ?? false);
  return (
    <AuthContext.Provider
      value={{
        user,
        isAuthenticated: true,
        isLoading: false,
        login: vi.fn(),
        logout: vi.fn(),
        checkAuth: vi.fn(),
        needsTwoFactorSetup: () => false,
      }}
    >
      <button onClick={() => setOpen(true)}>Import öffnen</button>
      <ContentImportDialog
        open={isOpen}
        openedFrom={openedFrom}
        onCancel={() => {
          setOpen(false);
          onCancel();
        }}
        onImported={(result) => {
          setOpen(false);
          onImported(result);
        }}
      />
    </AuthContext.Provider>
  );
};

const openDialog = async (props: Parameters<typeof Harness>[0] = {}) => {
  render(<Harness {...props} />);
  await userEvent.click(screen.getByRole('button', { name: 'Import öffnen' }));
  await screen.findByRole('dialog');
};

/** Mocks the preview and lets a test settle its answer by hand. */
const mockPreview = (answer: Promise<ContentPreview> | ContentPreview) => {
  vi.mocked(apiClient.post).mockImplementation(async (url: string) => {
    if (url === PREVIEW_URL) return { data: answer };
    throw new Error(`unexpected call: ${url}`);
  });
};

describe('ContentImportDialog pick', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows nothing while closed and opens with the file hint', async () => {
    render(<Harness open={false} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Import öffnen' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Inhalt importieren')).toBeInTheDocument();
    expect(
      within(dialog).getByText('Wähle eine ZIP-Datei, die aus Clavis exportiert wurde.'),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Datei auswählen' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Abbrechen' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Importieren' })).not.toBeInTheDocument();
  });

  it('offers a file input that the keyboard and a screen reader reach', async () => {
    await openDialog();

    const input = screen.getByLabelText('Inhaltsdatei');
    expect(input).toHaveAttribute('type', 'file');
    expect(input).toHaveAttribute('accept', '.zip');
    // The dialog opened from the button and holds the focus.
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement | null);
  });

  it('sends the chosen file as the one part of the preview request', async () => {
    let answer: (value: { data: ContentPreview }) => void = () => {};
    vi.mocked(apiClient.post).mockImplementation(
      (url: string) =>
        new Promise<{ data: ContentPreview }>((resolve) => {
          if (url === PREVIEW_URL) answer = resolve;
        }),
    );
    await openDialog();

    await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file());

    await waitFor(() => expect(apiClient.post).toHaveBeenCalledWith(PREVIEW_URL, expect.any(FormData)));
    const form = vi.mocked(apiClient.post).mock.calls[0][1] as FormData;
    expect(form.get('file')).toHaveProperty('name', 'rallye.zip');

    // While the request runs, the dialog cannot be closed by accident.
    expect(screen.getByText('Die Datei wird geprüft…')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    answer({ data: rallyePreview });
    await screen.findByText('Meine Rallye');
  });
});

describe('ContentImportDialog preview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPreview(rallyePreview);
  });

  // A row of the description list: its label and its value sit together.
  const row = (label: string) => {
    const term = screen.getByText(label);
    return term.parentElement as HTMLElement;
  };

  it('shows the kind, the title, the numbers and the languages', async () => {
    await openDialog();
    await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file());

    await screen.findByText('Meine Rallye');
    expect(screen.getByText('Rallye')).toBeInTheDocument();
    expect(row('Stationen')).toHaveTextContent('2');
    expect(row('Aufgaben')).toHaveTextContent('5');
    expect(row('Bilder')).toHaveTextContent('1');
    expect(row('Sprachen')).toHaveTextContent('Deutsch, Englisch');
    // The file fits the list it was opened from, so nothing needs a warning.
    expect(
      screen.queryByText(/Die Datei enthält/),
    ).not.toBeInTheDocument();
  });

  it('shows no line for tasks in the preview of a station, and names languages that are not enabled', async () => {
    mockPreview(stationPreview);
    await openDialog({ openedFrom: 'station' });
    await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file('station.zip'));

    await screen.findByText('Rathaus');
    expect(row('Stationen')).toHaveTextContent('1');
    expect(screen.queryByText('Aufgaben')).not.toBeInTheDocument();
    expect(row('Bilder')).toHaveTextContent('3');
    expect(
      screen.getByText(
        'Diese Sprachen sind in deiner Organisation nicht aktiviert: Arabisch. Die Texte bleiben erhalten.',
      ),
    ).toBeInTheDocument();
  });

  it('shows no line for stations in the preview of a task', async () => {
    mockPreview(challengePreview);
    await openDialog({ openedFrom: 'challenge' });
    await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file('task.zip'));

    await screen.findByText('Fotoaufgabe');
    expect(screen.queryByText('Stationen')).not.toBeInTheDocument();
    expect(row('Aufgaben')).toHaveTextContent('1');
  });

  it('says what the file holds when the kind differs from the list it was opened from', async () => {
    mockPreview(stationPreview);
    await openDialog({ openedFrom: 'rallye' });
    await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file());

    await screen.findByText('Rathaus');
    expect(screen.getByText('Die Datei enthält eine Station. Sie wird trotzdem importiert.')).toBeInTheDocument();
  });
});

describe('ContentImportDialog import', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPreview(rallyePreview);
  });

  it('imports only after the confirm, with the same file', async () => {
    vi.mocked(apiClient.post).mockImplementation(async (url: string) => {
      if (url === PREVIEW_URL) return { data: rallyePreview };
      if (url === IMPORT_URL) return { data: { kind: 'rallye', id: 'r-new' } };
      throw new Error(`unexpected call: ${url}`);
    });
    const onImported = vi.fn();
    await openDialog({ onImported });
    await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file());

    await userEvent.click(screen.getByRole('button', { name: 'Importieren' }));

    await waitFor(() => expect(apiClient.post).toHaveBeenCalledTimes(2));
    expect(apiClient.post).toHaveBeenLastCalledWith(IMPORT_URL, expect.any(FormData));
    const form = vi.mocked(apiClient.post).mock.calls[1][1] as FormData;
    expect(form.get('file')).toHaveProperty('name', 'rallye.zip');
    await waitFor(() => expect(onImported).toHaveBeenCalledWith({ kind: 'rallye', id: 'r-new' }));
  });

  it('a second click does nothing while the import runs, and the dialog stays', async () => {
    const answer = deferred<{ data: { kind: 'rallye'; id: string } }>();
    vi.mocked(apiClient.post).mockImplementation(async (url: string) => {
      if (url === PREVIEW_URL) return { data: rallyePreview };
      if (url === IMPORT_URL) return answer.promise;
      throw new Error(`unexpected call: ${url}`);
    });
    const onImported = vi.fn();
    await openDialog({ onImported });
    await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file());
    await screen.findByText('Meine Rallye');

    await userEvent.click(screen.getByRole('button', { name: 'Importieren' }));
    const confirm = screen.getByRole('button', { name: 'Importieren' });
    expect(confirm).toBeDisabled();
    // Every way out is blocked while the request runs.
    expect(screen.getByRole('button', { name: 'Abbrechen' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Andere Datei wählen' })).toBeDisabled();

    // Escape changes nothing and the import stays the only request.
    await userEvent.keyboard('{Escape}');
    expect(apiClient.post).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    answer.resolve({ data: { kind: 'rallye', id: 'r-new' } });
    await waitFor(() => expect(onImported).toHaveBeenCalledWith({ kind: 'rallye', id: 'r-new' }));
  });
});

describe('ContentImportDialog errors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('announces a refused preview, and the next file can be picked at once', async () => {
    vi.mocked(apiClient.post).mockImplementation(async (url: string) => {
      if (url === PREVIEW_URL) {
        throw new ApiError(415, 'The file is not a ZIP archive', 'CONTENT_FILE_NOT_ZIP', {});
      }
      throw new Error(`unexpected call: ${url}`);
    });
    await openDialog();
    await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file('broken.zip'));

    // role=alert announces the sentence, and the pick step is back.
    expect(
      await screen.findByRole('alert', undefined, { timeout: 4000 }),
    ).toHaveTextContent('Die Datei ist kein ZIP-Archiv. Bitte wähle eine Datei, die aus Clavis exportiert wurde.');
    expect(screen.getByRole('button', { name: 'Datei auswählen' })).toBeEnabled();

    // The same file again (it was reset) or another one: the preview runs anew.
    mockPreview(rallyePreview);
    await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file('broken.zip'));
    await screen.findByText('Meine Rallye');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('announces a rate-limited import, keeps the preview and offers all ways', async () => {
    vi.mocked(apiClient.post).mockImplementation(async (url: string) => {
      if (url === PREVIEW_URL) return { data: rallyePreview };
      throw new ApiError(429, 'Too many requests');
    });
    await openDialog();
    await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file());
    await screen.findByText('Meine Rallye');

    await userEvent.click(screen.getByRole('button', { name: 'Importieren' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Zu viele Anfragen in kurzer Zeit. Bitte warte einen Moment und versuche es erneut.',
    );
    // The preview still fits the file: try again or pick another file.
    expect(screen.getByText('Meine Rallye')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Importieren' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Andere Datei wählen' })).toBeEnabled();
  });
});

describe('ContentImportDialog ways back', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPreview(rallyePreview);
  });

  it('„Andere Datei wählen" goes back to the pick step', async () => {
    await openDialog();
    await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file());
    await screen.findByText('Meine Rallye');

    await userEvent.click(screen.getByRole('button', { name: 'Andere Datei wählen' }));

    expect(screen.queryByText('Meine Rallye')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Datei auswählen' })).toBeInTheDocument();
    // No request runs, so the dialog can be closed.
    expect(screen.getByRole('button', { name: 'Abbrechen' })).toBeEnabled();
  });

  it('closes on „Abbrechen" and gives the focus back to the button that opened it', async () => {
    await openDialog();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const opener = screen.getByRole('button', { name: 'Import öffnen' });
    expect(opener).toHaveFocus();
  });

  it('starts from the beginning when it is opened again', async () => {
    await openDialog();
    await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file());
    await screen.findByText('Meine Rallye');

    await userEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: 'Import öffnen' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Datei auswählen' })).toBeInTheDocument();
    expect(within(dialog).queryByText('Meine Rallye')).not.toBeInTheDocument();
  });

  it('keeps the focus inside the open dialog', async () => {
    await openDialog();

    // Tab through the whole document: the focus never leaves the dialog.
    for (let i = 0; i < 8; i += 1) {
      await userEvent.tab();
      expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement | null);
    }
  });

  it('ignores the late answer of a preview for a file that was replaced', async () => {
    const first = deferred<ContentPreview>();
    vi.mocked(apiClient.post).mockImplementation(async (url: string) => {
      if (url === PREVIEW_URL) {
        // The first file is slow, the second answers at once.
        if (vi.mocked(apiClient.post).mock.calls.length === 1) return { data: first.promise };
        return { data: stationPreview };
      }
      throw new Error(`unexpected call: ${url}`);
    });
    await openDialog();
    await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file('rallye.zip'));

    // The first preview is still running: replace the file.
    await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file('station.zip'));
    await screen.findByText('Rathaus');

    // The late answer of the rallye changes nothing.
    first.resolve(rallyePreview);
    await waitFor(() =>
      expect(vi.mocked(apiClient.post).mock.calls.length).toBeGreaterThanOrEqual(2),
    );
    expect(screen.getByText('Rathaus')).toBeInTheDocument();
    expect(screen.queryByText('Meine Rallye')).not.toBeInTheDocument();
  });

  // jsdom measures every box 0 x 0, so the boxes get a size before axe runs.
  it('has no axe violation in the pick, checking, preview and import states', async () => {
    const layout = vi
      .spyOn(Element.prototype, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 1024, 768));
    try {
      const checked = deferred<ContentPreview>();
      vi.mocked(apiClient.post).mockImplementation(async (url: string) => {
        if (url === PREVIEW_URL) return { data: checked.promise };
        // The import stays open, so its state can be checked.
        return new Promise(() => {});
      });
      await openDialog({ openedFrom: 'rallye' });
      expect(await axe(document.body)).toHaveNoViolations();

      // While the file is checked.
      await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file('station.zip'));
      expect(screen.getByRole('status')).toHaveTextContent('Die Datei wird geprüft…');
      expect(await axe(document.body)).toHaveNoViolations();

      checked.resolve(stationPreview);
      await screen.findByText('Rathaus');
      expect(await axe(document.body)).toHaveNoViolations();

      // While the import runs.
      await userEvent.click(screen.getByRole('button', { name: 'Importieren' }));
      expect(screen.getByRole('button', { name: 'Importieren' })).toBeDisabled();
      expect(await axe(document.body)).toHaveNoViolations();
    } finally {
      layout.mockRestore();
    }
  });

  it('has no axe violation in the error state', async () => {
    const layout = vi
      .spyOn(Element.prototype, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 1024, 768));
    try {
      await openDialog();

      // The error state too.
      vi.mocked(apiClient.post).mockImplementation(async (url: string) => {
        if (url === PREVIEW_URL) throw new ApiError(422, 'Unsafe', 'CONTENT_FILE_UNSAFE', {});
        throw new Error(`unexpected call: ${url}`);
      });
      await userEvent.upload(screen.getByLabelText('Inhaltsdatei'), file('bad.zip'));
      await screen.findByRole('alert');
      expect(await axe(document.body)).toHaveNoViolations();
    } finally {
      layout.mockRestore();
    }
  });
});
