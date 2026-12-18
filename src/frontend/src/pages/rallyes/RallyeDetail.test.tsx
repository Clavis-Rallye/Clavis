import { Fragment, StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, configure, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useNavigate, useSearchParams } from 'react-router';
import { axe } from 'vitest-axe';
import { ThemeProvider } from '@mui/material/styles';
import RallyeDetail from './RallyeDetail';
import theme from '../../theme';
import { AuthContext, rallyeDraftMemory } from '../../auth/AuthContext';
import apiClient, { ApiError } from '../../api/client';
import { downloadBlob } from '../../utils/download';

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  };
});

// jsdom has no object URLs, so the download never really runs in a page test.
vi.mock('../../utils/download', () => ({
  downloadBlob: vi.fn(),
  downloadJson: vi.fn(),
  csvBlob: vi.fn(),
}));

const user = {
  id: 'u1',
  email: 'admin@example.com',
  display_name: 'Admin',
  role: 'org_admin' as const,
  organization_id: 'org-1',
  organization_slug: 'test-org',
};

const rallyeFixture = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 'r1',
  organization_id: 'org-1',
  title: { de: 'Meine Rallye' },
  description: { de: 'Eine Beschreibung' },
  is_published: false,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  ...overrides,
});

// A RallyeStationLink wrapping a library Station (no rallye_id/sort_order on
// the Station itself; the link carries sort_order).
const linkFixture = (stationId: string, title: string, order: number) => ({
  link_id: `link-${stationId}`,
  rallye_id: 'r1',
  sort_order: order,
  challenge_count: 0,
  total_points: 0,
  total_duration_minutes: 0,
  station: {
    id: stationId,
    organization_id: 'org-1',
    title: { de: title },
    description: { de: '' },
    address: null,
    location_lat: null,
    location_lng: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    usage: {
      rallye_ids: ['r1'],
      rallye_titles: [{ de: 'Meine Rallye' }],
    },
  },
});

// Renders the ?rallyeId= a station link carried, so a test can assert on it
// without needing StationDetail's own dependencies (MapPicker, RichTextEditor).
const StationRoutePlaceholder = () => {
  const [params] = useSearchParams();
  return <div>Station detail page rallyeId={params.get('rallyeId')}</div>;
};

// Wrapped in the real ThemeProvider: the contrast assertion below is only
// meaningful when the palette the component reads is the shipped one.
const renderDetail = (
  initialEntry: string | { pathname: string; search?: string; state?: unknown } = '/rallyes/r1',
  beside?: React.ReactNode,
  extraRoutes?: React.ReactElement[],
  signedIn: typeof user = user,
  strict = false,
) => {
  const Wrap = strict ? StrictMode : Fragment;
  return render(
    <Wrap>
      <ThemeProvider theme={theme}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <AuthContext.Provider
            value={{
              user: signedIn,
              isAuthenticated: true,
              isLoading: false,
              login: vi.fn(),
              logout: vi.fn(),
              checkAuth: vi.fn(),
              needsTwoFactorSetup: () => false,
            }}
          >
            <Routes>
              <Route path="/rallyes/:rallyeId" element={<RallyeDetail />} />
              <Route path="/rallyes" element={<div>List page</div>} />
              <Route path="/rallyes/r2" element={<div>New copy detail</div>} />
              <Route path="/stations/:stationId" element={<StationRoutePlaceholder />} />
              {extraRoutes}
            </Routes>
            {beside}
          </AuthContext.Provider>
        </MemoryRouter>
      </ThemeProvider>
    </Wrap>,
  );
};

// The page opens the first station on its own, so a test that only mocks the
// rallye and its stations still needs an answer for the task list.
// A page that is left with unsaved fields stores a draft, so no draft of one
// test may reach the next.
const resetApi = () => {
  vi.resetAllMocks();
  vi.mocked(apiClient.get).mockResolvedValue({ data: { items: [], total: 0 } });
  sessionStorage.clear();
  rallyeDraftMemory.clear();
};

describe('RallyeDetail', () => {
  beforeEach(resetApi);

  it('loads rallye + linked stations and renders them by sort_order', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({
        data: {
          // Returned out of order; component sorts by sort_order.
          items: [linkFixture('s1', 'Alpha', 1), linkFixture('s2', 'Bravo', 0)],
          total: 2,
        },
      });

    renderDetail();

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument();
    });
    // sort_order: Bravo=0, Alpha=1 → Bravo 1st, Alpha 2nd
    const bravo = screen.getByText('Bravo');
    const alpha = screen.getByText('Alpha');
    expect(bravo).toBeInTheDocument();
    expect(alpha).toBeInTheDocument();
    // Bravo renders before Alpha in the DOM (sorted by sort_order).
    expect(bravo.compareDocumentPosition(alpha) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // The switch saves on the click. The title and the description save
  // themselves after a short pause and before every way off the page.
  describe('autosave and the publish switch', () => {
    const readyLinks = {
      data: { items: [{ ...linkFixture('s1', 'Alpha', 0), challenge_count: 1 }], total: 1 },
    };
    const open = async (overrides: Partial<Record<string, unknown>> = {}) => {
      vi.mocked(apiClient.get)
        .mockResolvedValueOnce({ data: rallyeFixture(overrides) })
        .mockResolvedValueOnce(readyLinks);
      renderDetail('/rallyes/r1', undefined, [
        <Route key="station" path="/stations/:id" element={<StationRoutePlaceholder />} />,
      ]);
      await waitFor(() =>
        expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
      );
    };
    // The chip stands under the page heading, apart from the switch's label.
    const head = () =>
      within(screen.getByRole('heading', { name: 'Meine Rallye' }).parentElement as HTMLElement);
    const toggle = () => screen.getByRole('switch', { name: 'Veröffentlicht' });
    const titleField = () => screen.getByDisplayValue(/^Meine Rallye/);
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const savedTitle = rallyeFixture({ title: { de: 'Meine Rallye neu' } });

    it('the switch publishes at once, and the notice and the chip follow', async () => {
      await open();
      vi.mocked(apiClient.put).mockResolvedValueOnce({
        data: rallyeFixture({ is_published: true }),
      });
      expect(head().getByText('Entwurf')).toBeInTheDocument();

      await userEvent.click(toggle());

      await waitFor(() => expect(apiClient.put).toHaveBeenCalledTimes(1));
      expect(apiClient.put).toHaveBeenCalledWith('/api/orgs/test-org/rallyes/r1', {
        title: { de: 'Meine Rallye' },
        description: { de: 'Eine Beschreibung' },
        is_published: true,
      });
      expect(await screen.findByText('Die Rallye ist jetzt veröffentlicht.')).toBeInTheDocument();
      expect(head().getByText('Veröffentlicht')).toBeInTheDocument();
      expect(toggle()).toBeChecked();
    });

    it('switching a published rallye off saves at once and says it is no longer published', async () => {
      await open({ is_published: true });
      vi.mocked(apiClient.put).mockResolvedValueOnce({
        data: rallyeFixture({ is_published: false }),
      });

      await userEvent.click(toggle());

      expect(
        await screen.findByText('Die Rallye ist jetzt nicht mehr veröffentlicht.'),
      ).toBeInTheDocument();
      expect(apiClient.put).toHaveBeenCalledWith(
        '/api/orgs/test-org/rallyes/r1',
        expect.objectContaining({ is_published: false }),
      );
      expect(head().getByText('Entwurf')).toBeInTheDocument();
    });

    it('a failed switch goes back and shows the error', async () => {
      await open();
      vi.mocked(apiClient.put).mockRejectedValueOnce(new Error('Speichern fehlgeschlagen'));

      await userEvent.click(toggle());

      expect(await screen.findByText(/Speichern fehlgeschlagen/)).toBeInTheDocument();
      expect(toggle()).not.toBeChecked();
      expect(head().getByText('Entwurf')).toBeInTheDocument();
    });

    it('a changed title saves itself after a short pause', async () => {
      await open();
      vi.mocked(apiClient.put).mockResolvedValueOnce({ data: savedTitle });
      expect(
        screen.getByText('Alles gespeichert. Änderungen speichern sich selbst.'),
      ).toBeInTheDocument();

      await userEvent.type(titleField(), ' neu');

      expect(screen.getByText('Änderungen werden gleich gespeichert.')).toBeInTheDocument();
      expect(apiClient.put).not.toHaveBeenCalled();
      await waitFor(() => expect(apiClient.put).toHaveBeenCalledTimes(1), { timeout: 3000 });
      expect(apiClient.put).toHaveBeenCalledWith('/api/orgs/test-org/rallyes/r1', {
        title: { de: 'Meine Rallye neu' },
        description: { de: 'Eine Beschreibung' },
        is_published: false,
      });
      expect(
        await screen.findByText('Alles gespeichert. Änderungen speichern sich selbst.'),
      ).toBeInTheDocument();
      expect(titleField()).toHaveValue('Meine Rallye neu');
    });

    it('a typed title goes out with the switch in one request', async () => {
      await open();
      vi.mocked(apiClient.put).mockResolvedValueOnce({
        data: rallyeFixture({ title: { de: 'Meine Rallye neu' }, is_published: true }),
      });

      await userEvent.type(titleField(), ' neu');
      await userEvent.click(toggle());

      await waitFor(() => expect(apiClient.put).toHaveBeenCalledTimes(1));
      expect(apiClient.put).toHaveBeenCalledWith(
        '/api/orgs/test-org/rallyes/r1',
        expect.objectContaining({ title: { de: 'Meine Rallye neu' }, is_published: true }),
      );
      // Nothing is left for the pause after the typing.
      await pause(1500);
      expect(apiClient.put).toHaveBeenCalledTimes(1);
    });

    it('opening a station saves the typed title first', async () => {
      await open();
      vi.mocked(apiClient.put).mockResolvedValueOnce({ data: savedTitle });

      await userEvent.type(titleField(), ' neu');
      await userEvent.click(screen.getByRole('button', { name: 'Station bearbeiten: Alpha' }));

      expect(await screen.findByText('Station detail page rallyeId=r1')).toBeInTheDocument();
      expect(apiClient.put).toHaveBeenCalledTimes(1);
      expect(apiClient.put).toHaveBeenCalledWith(
        '/api/orgs/test-org/rallyes/r1',
        expect.objectContaining({ title: { de: 'Meine Rallye neu' } }),
      );
    });

    it('a failed save keeps the page open and shows the error', async () => {
      await open();
      vi.mocked(apiClient.put).mockRejectedValueOnce(new Error('Speichern fehlgeschlagen'));

      await userEvent.type(titleField(), ' neu');
      await userEvent.click(screen.getByRole('button', { name: 'Station bearbeiten: Alpha' }));

      expect(await screen.findByText(/Speichern fehlgeschlagen/)).toBeInTheDocument();
      expect(screen.queryByText('Station detail page rallyeId=r1')).not.toBeInTheDocument();
      expect(titleField()).toHaveValue('Meine Rallye neu');
    });

    it('the back link saves a changed title, then leaves', async () => {
      await open();
      vi.mocked(apiClient.put).mockResolvedValueOnce({ data: savedTitle });

      await userEvent.type(titleField(), ' neu');
      await userEvent.click(screen.getByRole('link', { name: /Zurück zu Rallyes/ }));

      expect(await screen.findByText('List page')).toBeInTheDocument();
      expect(apiClient.put).toHaveBeenCalledTimes(1);
    });

    it('the back link leaves at once when nothing is unsaved', async () => {
      await open();
      await userEvent.click(screen.getByRole('link', { name: /Zurück zu Rallyes/ }));
      expect(await screen.findByText('List page')).toBeInTheDocument();
      expect(apiClient.put).not.toHaveBeenCalled();
    });

    it('without a German title nothing is saved, and the page says why', async () => {
      await open();

      await userEvent.clear(titleField());

      expect(
        screen.getByText('Ohne deutschen Titel wird nichts gespeichert.'),
      ).toBeInTheDocument();
      await pause(1500);
      expect(apiClient.put).not.toHaveBeenCalled();
    });
  });

  it('publish switch names the state, not the action, in both positions', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({
        data: { items: [{ ...linkFixture('s1', 'Alpha', 0), challenge_count: 1 }], total: 1 },
      });
    vi.mocked(apiClient.put).mockResolvedValueOnce({ data: rallyeFixture({ is_published: true }) });

    renderDetail();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );

    const toggle = screen.getByRole('switch', { name: 'Veröffentlicht' });
    expect(toggle).not.toBeChecked();

    await userEvent.click(toggle);

    // Same label after the flip — the switch position carries on/off.
    expect(screen.getByRole('switch', { name: 'Veröffentlicht' })).toBeChecked();
  });

  // The consequence of switching off is stated in helper text.
  it('states what switching the publish toggle off costs', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture({ is_published: true }) })
      .mockResolvedValueOnce({ data: { items: [], total: 0, skip: 0, limit: 100 } });

    renderDetail();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );

    expect(
      screen.getByText(/nur für Erstellung und Verwaltung sichtbar/i),
    ).toBeInTheDocument();
  });

  // The action and its confirmation say "Archivieren", not "Löschen".
  it('archive confirm → DELETE then navigates back to list', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({ data: { items: [], total: 0, skip: 0, limit: 100 } });

    vi.mocked(apiClient.delete).mockResolvedValueOnce({ data: undefined });

    renderDetail();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );

    await userEvent.click(screen.getByRole('button', { name: /archivieren/i }));
    // ConfirmDialog opens — primary action is "Archivieren" (from content archive.archive)
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/archivierte anzeigen/i)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: /archivieren/i }));

    await waitFor(() => {
      expect(apiClient.delete).toHaveBeenCalledWith('/api/orgs/test-org/rallyes/r1');
    });
    await waitFor(() => {
      expect(screen.getByText('List page')).toBeInTheDocument();
    });
  });

  // The rallye form hints where the content languages are set, with a
  // settings link for org admins only.
  it('hints where the content languages are set, with a settings link for org admins', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({ data: { items: [], total: 0, skip: 0, limit: 100 } });

    renderDetail();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );

    expect(screen.getByText(/Inhaltssprachen/i)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Zu den Einstellungen' });
    expect(link).toHaveAttribute('href', '/admin/settings');
  });

  it('hides the settings link for a non org-admin role', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({ data: { items: [], total: 0, skip: 0, limit: 100 } });

    render(
      <ThemeProvider theme={theme}>
        <MemoryRouter initialEntries={['/rallyes/r1']}>
          <AuthContext.Provider
            value={{
              user: { ...user, role: 'creator' },
              isAuthenticated: true,
              isLoading: false,
              login: vi.fn(),
              logout: vi.fn(),
              checkAuth: vi.fn(),
              needsTwoFactorSetup: () => false,
            }}
          >
            <Routes>
              <Route path="/rallyes/:rallyeId" element={<RallyeDetail />} />
            </Routes>
          </AuthContext.Provider>
        </MemoryRouter>
      </ThemeProvider>,
    );
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );

    expect(screen.getByText(/Inhaltssprachen/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Zu den Einstellungen' })).not.toBeInTheDocument();
  });

  it('duplicate confirm → POST duplicate and navigates to new rallye', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({ data: { items: [], total: 0, skip: 0, limit: 100 } })
      // After navigate to r2, the new route fetches afresh
      .mockResolvedValueOnce({ data: rallyeFixture({ id: 'r2', title: { de: 'Meine Rallye (Kopie)' } }) })
      .mockResolvedValueOnce({ data: { items: [], total: 0, skip: 0, limit: 100 } });

    vi.mocked(apiClient.post).mockResolvedValueOnce({
      data: rallyeFixture({ id: 'r2', title: { de: 'Meine Rallye (Kopie)' } }),
    });

    renderDetail();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );

    await userEvent.click(screen.getByRole('button', { name: /duplizieren/i }));
    const dialog = await screen.findByRole('dialog');
    // The dialog says that stations and tasks are shared, and its button names the action.
    expect(within(dialog).getByText(/ändert sie in beiden Rallyes/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Duplizieren' }));

    await waitFor(() => {
      expect(apiClient.post).toHaveBeenCalledWith(
        '/api/orgs/test-org/rallyes/r1/duplicate',
      );
    });
    await waitFor(() => {
      expect(screen.getByText('New copy detail')).toBeInTheDocument();
    });
  });

  it('save button disabled when form not dirty', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({ data: { items: [], total: 0, skip: 0, limit: 100 } });

    renderDetail();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );

    expect(screen.getAllByRole('button', { name: 'Speichern' })[0]).toBeDisabled();
  });

  it('loads the matched challenges of an open station from the rallye-station endpoint', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({
        data: { items: [linkFixture('s1', 'Alpha', 0)], total: 1 },
      })
      // Challenge list for the expanded rallye-station (link_id "link-s1")
      .mockResolvedValueOnce({
        data: {
          items: [
            {
              link_id: 'cl1',
              rallye_station_id: 'link-s1',
              sort_order: 0,
              challenge: {
                id: 'c1',
                organization_id: 'org-1',
                challenge_type: 'text',
                title: { de: 'Rätsel' },
                instructions: { de: '' },
                scoring_rules: { max_points: 10 },
                time_estimate_minutes: 5,
                suggested_solution: null,
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
              },
            },
          ],
          total: 1,
        },
      });

    renderDetail();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );

    await waitFor(() => {
      expect(apiClient.get).toHaveBeenCalledWith(
        '/api/orgs/test-org/rallyes/r1/stations/link-s1/challenges',
      );
    });
    await waitFor(() => {
      expect(screen.getByText('1. Rätsel')).toBeInTheDocument();
    });
    // A task in the rallye view has an edit button, like its station.
    expect(screen.getByRole('button', { name: 'Aufgabe bearbeiten' })).toBeInTheDocument();
  });

  // Expanding a challenge row shows the task text
  // read-only inline, never an editable control.
  it('expanding a challenge row shows the task text, and nothing in the preview is editable', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({
        data: { items: [linkFixture('s1', 'Alpha', 0)], total: 1 },
      })
      // Challenge list for the expanded rallye-station, with a task text in German
      .mockResolvedValueOnce({
        data: {
          items: [
            {
              link_id: 'cl1',
              rallye_station_id: 'link-s1',
              sort_order: 0,
              challenge: {
                id: 'c1',
                organization_id: 'org-1',
                challenge_type: 'text',
                title: { de: 'Rätsel' },
                instructions: { de: '<p>Finde den Brunnen am Rathausplatz.</p>', en: '' },
                scoring_rules: { max_points: 10 },
                time_estimate_minutes: 5,
                suggested_solution: null,
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
              },
            },
          ],
          total: 1,
        },
      });

    renderDetail();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );

    await waitFor(() => {
      expect(screen.getByText('1. Rätsel')).toBeInTheDocument();
    });

    // Collapsed: the task text is not on screen yet.
    expect(screen.queryByText('Finde den Brunnen am Rathausplatz.')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Aufgabentext anzeigen/i }));

    expect(await screen.findByText('Finde den Brunnen am Rathausplatz.')).toBeInTheDocument();

    // Read-only: inside the rendered task text there is no button, no input,
    // no contentEditable — the preview only ever displays stored content.
    const preview = screen.getByText('Finde den Brunnen am Rathausplatz.').closest(
      'div',
    ) as HTMLElement;
    expect(within(preview).queryByRole('button')).toBeNull();
    expect(within(preview).queryByRole('textbox')).toBeNull();
    expect(preview.querySelector('input, textarea, select, [contenteditable]')).toBeNull();
  });

  // When the current content language has no task text, the
  // preview falls back to the first language that has one.
  it('task preview falls back to the first language that has text', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({
        data: { items: [linkFixture('s1', 'Alpha', 0)], total: 1 },
      })
      .mockResolvedValueOnce({
        data: {
          items: [
            {
              link_id: 'cl1',
              rallye_station_id: 'link-s1',
              sort_order: 0,
              challenge: {
                id: 'c1',
                organization_id: 'org-1',
                challenge_type: 'text',
                title: { de: 'Rätsel' },
                instructions: { de: '', en: '', fr: '<p>Trouve la fontaine.</p>' },
                scoring_rules: { max_points: 10 },
                time_estimate_minutes: 5,
                suggested_solution: null,
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
              },
            },
          ],
          total: 1,
        },
      });

    renderDetail();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );

    await waitFor(() => {
      expect(screen.getByText('1. Rätsel')).toBeInTheDocument();
    });

    await userEvent.click(screen.getByRole('button', { name: /Aufgabentext anzeigen/i }));

    expect(await screen.findByText('Trouve la fontaine.')).toBeInTheDocument();
  });

  // The create-and-link round trip from ChallengeCreate lands back
  // here with ?open={link_id}: the station stays expanded instead of
  // landing collapsed, and its challenges are fetched without a click.
  it('auto-expands the station named in ?open= and loads its challenges', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({
        data: { items: [linkFixture('s1', 'Alpha', 0)], total: 1 },
      })
      .mockResolvedValueOnce({
        data: {
          items: [
            {
              link_id: 'cl1',
              rallye_station_id: 'link-s1',
              sort_order: 0,
              challenge: {
                id: 'c1',
                organization_id: 'org-1',
                challenge_type: 'text',
                title: { de: 'Rätsel' },
                instructions: { de: '' },
                scoring_rules: { max_points: 10 },
                time_estimate_minutes: 5,
                suggested_solution: null,
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
              },
            },
          ],
          total: 1,
        },
      });

    renderDetail('/rallyes/r1?open=link-s1');

    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );

    // No click on "Aufgaben anzeigen" — the station opens on its own.
    await waitFor(() => {
      expect(apiClient.get).toHaveBeenCalledWith(
        '/api/orgs/test-org/rallyes/r1/stations/link-s1/challenges',
      );
    });
    expect(await screen.findByText('1. Rätsel')).toBeInTheDocument();
  });

  // The ?open= auto-expand must apply once, not pin the
  // station open: collapsing it afterwards has to stick.
  it('a station opened via ?open= can still be collapsed, and stays collapsed', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({
        data: { items: [linkFixture('s1', 'Alpha', 0)], total: 1 },
      })
      .mockResolvedValueOnce({
        data: {
          items: [
            {
              link_id: 'cl1',
              rallye_station_id: 'link-s1',
              sort_order: 0,
              challenge: {
                id: 'c1',
                organization_id: 'org-1',
                challenge_type: 'text',
                title: { de: 'Rätsel' },
                instructions: { de: '' },
                scoring_rules: { max_points: 10 },
                time_estimate_minutes: 5,
                suggested_solution: null,
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
              },
            },
          ],
          total: 1,
        },
      });

    renderDetail('/rallyes/r1?open=link-s1');

    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );
    expect(await screen.findByText('1. Rätsel')).toBeInTheDocument();

    const toggle = screen.getByRole('button', { name: /Aufgaben anzeigen/i });
    await userEvent.click(toggle);

    // Collapsed right after the click — the ?open= effect must not re-fire
    // and pin it back open.
    expect(screen.queryByText('1. Rätsel')).not.toBeInTheDocument();
    // And it stays collapsed — no later re-expand from the same effect.
    await waitFor(() => {
      expect(screen.queryByText('1. Rätsel')).not.toBeInTheDocument();
    });
  });

  // WCAG 2.4.6: two rows must not share a button name.
  it('the remove and edit buttons of two stations name their station', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({
        data: { items: [linkFixture('s1', 'Alpha', 0), linkFixture('s2', 'Bravo', 1)], total: 2 },
      });
    renderDetail();
    await screen.findByText('Alpha');

    const names = screen
      .getAllByRole('button')
      .map((b) => b.getAttribute('aria-label') ?? '')
      .filter((n) => /^Station (entfernen|bearbeiten)/.test(n));
    expect(names.sort()).toEqual([
      'Station bearbeiten: Alpha',
      'Station bearbeiten: Bravo',
      'Station entfernen: Alpha',
      'Station entfernen: Bravo',
    ]);
    expect(new Set(names).size).toBe(names.length);
  });

  // At 320 px the five action buttons would take the whole row and leave the
  // name 0 px. jsdom lays nothing out, so the test reads the rule:
  // below sm the row wraps and the actions take their own line under the name.
  it('the actions of a station row wrap under the name below sm', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({ data: { items: [linkFixture('s1', 'Alpha', 0)], total: 1 } });
    renderDetail();
    const heading = await screen.findByRole('heading', { level: 3, name: 'Alpha' });
    const head = heading.parentElement!.parentElement!;
    const actions = screen.getByRole('button', { name: 'Station entfernen: Alpha' }).parentElement!;
    // Order for the keyboard: the name, then the actions, the drag handle last.
    expect(head.contains(actions)).toBe(true);
    expect(within(actions).getAllByRole('button').at(-1)).toHaveAccessibleName('Reihenfolge ändern');

    const css = Array.from(document.querySelectorAll('style'))
      .map((s) => s.textContent ?? '')
      .join('\n')
      .replace(/\s+/g, '');
    const rule = (el: Element) => {
      const cls = Array.from(el.classList).find((c) => c.startsWith('css-'))!;
      const at = (min: number) =>
        css.match(new RegExp(`@media\\(min-width:${min}px\\)\\{\\.${cls}\\{([^}]*)\\}`))?.[1] ?? '';
      return { base: at(0), sm: at(600) };
    };
    expect(rule(head).base).toContain('flex-wrap:wrap');
    expect(rule(head).sm).toContain('flex-wrap:nowrap');
    expect(rule(actions).base).toContain('flex-basis:100%');
    expect(rule(actions).sm).toContain('flex-basis:auto');
  });

  // Opening a station from the rallye carries ?rallyeId= so the
  // station links back here (StationDetail reads it).
  it('opening a station via its edit icon carries ?rallyeId= back to this rallye', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({
        data: { items: [linkFixture('s1', 'Alpha', 0)], total: 1 },
      });

    renderDetail();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Station bearbeiten: Alpha' }));

    expect(await screen.findByText('Station detail page rallyeId=r1')).toBeInTheDocument();
  });

  // A station in more than one rallye shows the
  // count and offers its own copy for this rallye; a station only here shows
  // neither.
  it('marks a shared station and gives this rallye its own copy', async () => {
    const shared = linkFixture('s1', 'Rathaus', 0);
    (shared.station as Record<string, unknown>).usage_count = 3;
    const only = linkFixture('s2', 'Perlach', 1);
    (only.station as Record<string, unknown>).usage_count = 1;
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({ data: { items: [shared, only], total: 2 } });
    vi.mocked(apiClient.post).mockResolvedValueOnce({
      data: { ...shared, station: { ...shared.station, id: 's1-copy' } },
    });

    renderDetail();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );

    expect(screen.getByText('3 Rallyes')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Als Kopie bearbeiten' })).toHaveLength(1);

    await userEvent.click(screen.getByRole('button', { name: 'Als Kopie bearbeiten' }));

    // It asks first, and creates nothing until the answer.
    const copyDialog = await screen.findByRole('dialog', { name: 'Als Kopie bearbeiten' });
    expect(apiClient.post).not.toHaveBeenCalled();
    await userEvent.click(within(copyDialog).getByRole('button', { name: 'Kopie anlegen' }));

    expect(apiClient.post).toHaveBeenCalledWith('/api/orgs/test-org/rallyes/r1/stations/link-s1/copy');
    expect(await screen.findByText('Station detail page rallyeId=r1')).toBeInTheDocument();
  });

  it('has no axe accessibility violations on initial render', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({ data: { items: [], total: 0, skip: 0, limit: 100 } });

    const { container } = renderDetail();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  // The stat tiles print their number in the on-surface text colour and
  // keep the accent on the tile's edge.
  //
  // The axe call is the contrast check, but under jsdom `color-contrast`
  // can never fail: elements have no layout, so axe files the rule under
  // `incomplete`, not `violations`. The computed-colour
  // assertion above it is what actually fails when the accent returns to the
  // number. Real contrast is measured in the Playwright a11y pass.
  it('has no color-contrast violations on the stat tiles', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({ data: { items: [], total: 0, skip: 0, limit: 100 } });

    const { container } = renderDetail();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Meine Rallye' })).toBeInTheDocument(),
    );

    // The number next to the "Stationen" caption, in palette.text.primary.
    const tileNumber = screen.getByText('Stationen').nextElementSibling as HTMLElement;
    expect(window.getComputedStyle(tileNumber).color).toBe('rgb(29, 27, 32)');

    const results = await axe(container, { runOnly: ['color-contrast'] });
    expect(results).toHaveNoViolations();
  });

  it('names each "Aufgaben anzeigen" button with the title of its station', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({
        data: { items: [linkFixture('s1', 'Alpha', 0), linkFixture('s2', 'Bravo', 1)], total: 2 },
      });
    renderDetail();
    expect(
      await screen.findByRole('button', { name: 'Aufgaben anzeigen: Alpha' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Aufgaben anzeigen: Bravo' })).toBeInTheDocument();
  });

  it('says in the remove-station dialog that started runs keep their copy', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({ data: { items: [linkFixture('s1', 'Alpha', 0)], total: 1 } });
    renderDetail();
    await userEvent.click(await screen.findByRole('button', { name: 'Station entfernen: Alpha' }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText(/Bereits gestartete Läufe behalten ihre Kopie\./),
    ).toBeInTheDocument();
  });

  it('says that the rallye was created when RallyeCreate navigated here', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({ data: { items: [], total: 0 } });
    renderDetail({ pathname: '/rallyes/r1', state: { created: true } });
    expect(await screen.findByText('Rallye erfolgreich erstellt')).toBeInTheDocument();
  });

  it('says that the challenge was created when ChallengeCreate navigated here', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({ data: { items: [], total: 0 } });
    renderDetail({ pathname: '/rallyes/r1', state: { challengeCreated: true } });
    expect(await screen.findByText('Aufgabe erstellt.')).toBeInTheDocument();
  });

  it('shows no creation notice on a plain visit', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({ data: { items: [], total: 0 } });
    renderDetail();
    await screen.findByRole('heading', { name: 'Meine Rallye' });
    expect(screen.queryByText('Rallye erfolgreich erstellt')).not.toBeInTheDocument();
    expect(screen.queryByText('Aufgabe erstellt.')).not.toBeInTheDocument();
  });
});


// Typography subtitle1 renders h6 by the MUI default, so the station name sets
// h3 to sit under the page's h1 and the section's h2.
describe('RallyeDetail — heading levels', () => {
  beforeEach(resetApi);

  // No heading skips a level, and the look stays: the station name keeps
  // subtitle1.
  it('jumps no heading level: the station name is an h3 under the section h2', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ data: rallyeFixture() })
      .mockResolvedValueOnce({
        data: { items: [linkFixture('s1', 'Alpha', 1), linkFixture('s2', 'Bravo', 0)], total: 2 },
      });

    const { container } = renderDetail();
    await waitFor(() => expect(screen.getByText('Alpha')).toBeInTheDocument());

    const levels = Array.from(container.querySelectorAll('h1,h2,h3,h4,h5,h6')).map(
      (h) => Number(h.tagName[1]),
    );
    expect(levels).toEqual([1, 2, 3, 3]);
    expect(container.querySelector('h3')).toHaveClass('MuiTypography-subtitle1');
  });
});

// The buttons below the stations, the open first station and the refusal to
// publish a rallye with an empty station.
describe('RallyeDetail: foot buttons, open station and empty stations', () => {
  beforeEach(resetApi);

  const link = (id: string, title: string, order: number, challengeCount = 1) => ({
    ...linkFixture(id, title, order),
    challenge_count: challengeCount,
  });

  const taskLink = (stationId: string) => ({
    link_id: `cl-${stationId}`,
    rallye_station_id: `link-${stationId}`,
    sort_order: 0,
    challenge: {
      id: `c-${stationId}`,
      organization_id: 'org-1',
      challenge_type: 'text',
      title: { de: `Aufgabe von ${stationId}` },
      instructions: { de: '' },
      scoring_rules: { max_points: 10 },
      time_estimate_minutes: 5,
      suggested_solution: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
  });

  // The server of one test: a test may change `server.links` later, as another
  // person would.
  const serve = (
    links: ReturnType<typeof link>[],
    overrides: Partial<Record<string, unknown>> = {},
  ) => {
    const server = { links };
    vi.mocked(apiClient.get).mockImplementation(async (url: string) => {
      const tasks = url.match(/\/stations\/link-(\w+)\/challenges$/);
      if (tasks) {
        const stationLink = server.links.find((l) => l.station.id === tasks[1]);
        const items = stationLink?.challenge_count ? [taskLink(tasks[1])] : [];
        return { data: { items, total: items.length } };
      }
      if (url.endsWith('/rallyes/r1')) return { data: rallyeFixture(overrides) };
      if (url.endsWith('/rallyes/r1/stations')) {
        return { data: { items: server.links, total: server.links.length } };
      }
      return { data: { items: [], total: 0 } };
    });
    return server;
  };

  const open = async (entry?: string) => {
    const view = renderDetail(entry);
    await screen.findByRole('heading', { level: 1, name: 'Meine Rallye' });
    return view;
  };

  const upperSave = () => screen.getAllByRole('button', { name: 'Speichern' })[0];
  const footSave = () => screen.getAllByRole('button', { name: 'Speichern' })[1];
  const publishButton = () => screen.getByRole('button', { name: 'Speichern und veröffentlichen' });
  const toggle = () => screen.getByRole('switch', { name: 'Veröffentlicht' });
  const expander = (title: string) =>
    screen.getByRole('button', { name: `Aufgaben anzeigen: ${title}` });
  const marks = () => screen.queryAllByText('Keine Aufgabe');
  const taskMessage = 'Nicht veröffentlicht: Jede Station braucht mindestens eine Aufgabe.';
  const stationMessage = 'Nicht veröffentlicht: Die Rallye braucht mindestens eine Station.';
  const published = rallyeFixture({ is_published: true });

  describe('buttons below the stations', () => {
    it('a draft has "Speichern" and "Speichern und veröffentlichen" below the stations', async () => {
      serve([link('s1', 'Alpha', 0)]);
      await open();

      const stations = screen.getByRole('heading', { level: 2, name: 'Stationen & Aufgaben' });
      for (const button of [footSave(), publishButton()]) {
        expect(
          stations.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(button).toBeEnabled();
      }
      expect(publishButton()).toHaveClass('MuiButton-contained');
      expect(footSave()).not.toHaveClass('MuiButton-contained');
      // The button beside the switch stays grey without changes.
      expect(upperSave()).toBeDisabled();
    });

    it('a published rallye has only "Speichern" there', async () => {
      serve([link('s1', 'Alpha', 0)], { is_published: true });
      await open();

      expect(screen.getAllByRole('button', { name: 'Speichern' })).toHaveLength(2);
      expect(
        screen.queryByRole('button', { name: 'Speichern und veröffentlichen' }),
      ).not.toBeInTheDocument();
    });

    it('"Speichern" without changes sends nothing and says saved', async () => {
      serve([link('s1', 'Alpha', 0)]);
      await open();

      await userEvent.click(footSave());

      expect(await screen.findByText('Gespeichert.')).toBeInTheDocument();
      expect(apiClient.put).not.toHaveBeenCalled();
    });

    it('"Speichern" with changes saves them like the button above', async () => {
      serve([link('s1', 'Alpha', 0)]);
      vi.mocked(apiClient.put).mockResolvedValueOnce({
        data: rallyeFixture({ title: { de: 'Meine Rallye neu' } }),
      });
      await open();

      await userEvent.type(screen.getByDisplayValue('Meine Rallye'), ' neu');
      await userEvent.click(footSave());

      await waitFor(() => expect(apiClient.put).toHaveBeenCalledTimes(1));
      expect(apiClient.put).toHaveBeenCalledWith('/api/orgs/test-org/rallyes/r1', {
        title: { de: 'Meine Rallye neu' },
        description: { de: 'Eine Beschreibung' },
        is_published: false,
      });
      expect(await screen.findByText('Gespeichert.')).toBeInTheDocument();
    });

    it('"Speichern und veröffentlichen" sends one request and the page shows the new state', async () => {
      serve([link('s1', 'Alpha', 0)]);
      vi.mocked(apiClient.put).mockResolvedValueOnce({ data: published });
      await open();

      await userEvent.click(publishButton());

      expect(await screen.findByText('Die Rallye ist jetzt veröffentlicht.')).toBeInTheDocument();
      expect(apiClient.put).toHaveBeenCalledTimes(1);
      expect(apiClient.put).toHaveBeenCalledWith('/api/orgs/test-org/rallyes/r1', {
        title: { de: 'Meine Rallye' },
        description: { de: 'Eine Beschreibung' },
        is_published: true,
      });
      expect(toggle()).toBeChecked();
      const head = screen.getByRole('heading', { level: 1 }).parentElement as HTMLElement;
      expect(within(head).getByText('Veröffentlicht')).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Speichern und veröffentlichen' }),
      ).not.toBeInTheDocument();
    });

    it('a failed publish leaves the switch where it was', async () => {
      serve([link('s1', 'Alpha', 0)]);
      vi.mocked(apiClient.put).mockRejectedValueOnce(new Error('Speichern fehlgeschlagen'));
      await open();

      await userEvent.click(publishButton());

      expect(await screen.findByText(/Speichern fehlgeschlagen/)).toBeInTheDocument();
      expect(toggle()).not.toBeChecked();
      expect(publishButton()).toBeEnabled();
    });

    it('both are disabled while a save runs', async () => {
      serve([link('s1', 'Alpha', 0)]);
      vi.mocked(apiClient.put).mockReturnValueOnce(new Promise(() => {}));
      await open();

      await userEvent.click(publishButton());

      expect(publishButton()).toBeDisabled();
      expect(footSave()).toBeDisabled();
    });

    it.each([
      ['Speichern', () => footSave()],
      ['Speichern und veröffentlichen', () => publishButton()],
    ])('"%s" checks the required title first', async (_name, button) => {
      serve([link('s1', 'Alpha', 0)]);
      await open();

      await userEvent.clear(screen.getByDisplayValue('Meine Rallye'));
      await userEvent.click(button());

      expect(screen.getByText('Pflichtfeld: bitte auf Deutsch ausfüllen.')).toBeInTheDocument();
      expect(apiClient.put).not.toHaveBeenCalled();
      expect(screen.queryByText('Gespeichert.')).not.toBeInTheDocument();
    });
  });

  describe('the first station', () => {
    it('is open when the page opens, and only that one', async () => {
      serve([link('s1', 'Alpha', 1), link('s2', 'Bravo', 0)]);
      await open();

      expect(await screen.findByText('1. Aufgabe von s2')).toBeInTheDocument();
      expect(expander('Bravo')).toHaveAttribute('aria-expanded', 'true');
      expect(expander('Alpha')).toHaveAttribute('aria-expanded', 'false');
      expect(apiClient.get).not.toHaveBeenCalledWith(
        '/api/orgs/test-org/rallyes/r1/stations/link-s1/challenges',
      );
    });

    it('is open under StrictMode, which loads the page twice', async () => {
      serve([link('s1', 'Alpha', 0), link('s2', 'Bravo', 1)]);
      renderDetail('/rallyes/r1', undefined, undefined, user, true);
      await screen.findByRole('heading', { level: 1, name: 'Meine Rallye' });

      expect(await screen.findByText('1. Aufgabe von s1')).toBeInTheDocument();
      expect(expander('Alpha')).toHaveAttribute('aria-expanded', 'true');
      expect(expander('Bravo')).toHaveAttribute('aria-expanded', 'false');
    });

    it('is open when a newer read overtakes the first load, which answers first', async () => {
      const server = serve([link('s1', 'Alpha', 0), link('s2', 'Bravo', 1)]);
      const plain = vi.mocked(apiClient.get).getMockImplementation()!;
      // The second read of the list waits, so the first load ends while its
      // list is already out of date.
      let release: () => void = () => {};
      let reads = 0;
      vi.mocked(apiClient.get).mockImplementation(async (url: string) => {
        if (url.endsWith('/rallyes/r1/stations') && ++reads === 2) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return { data: { items: server.links, total: server.links.length } };
        }
        return plain(url);
      });
      renderDetail('/rallyes/r1', undefined, undefined, user, true);
      await waitFor(() => expect(reads).toBe(2));
      // Let the first load answer. The spinner stays, because the second runs.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      act(() => release());
      await screen.findByRole('heading', { level: 1, name: 'Meine Rallye' });

      expect(await screen.findByText('1. Aufgabe von s1')).toBeInTheDocument();
      expect(expander('Alpha')).toHaveAttribute('aria-expanded', 'true');
      expect(expander('Bravo')).toHaveAttribute('aria-expanded', 'false');
    });

    it('stays open beside the station named in ?open=', async () => {
      serve([link('s1', 'Alpha', 0), link('s2', 'Bravo', 1)]);
      await open('/rallyes/r1?open=link-s2');

      expect(await screen.findByText('1. Aufgabe von s1')).toBeInTheDocument();
      expect(await screen.findByText('1. Aufgabe von s2')).toBeInTheDocument();
    });

    it('stays collapsed when the page loads its data again', async () => {
      const server = serve([link('s1', 'Alpha', 0), link('s2', 'Bravo', 1)]);
      vi.mocked(apiClient.delete).mockResolvedValue({ data: undefined });
      await open();
      await screen.findByText('1. Aufgabe von s1');

      await userEvent.click(expander('Alpha'));
      await userEvent.click(expander('Bravo'));
      await screen.findByText('1. Aufgabe von s2');

      // Removing a task makes the page read the stations again.
      server.links = [link('s1', 'Alpha', 0), link('s2', 'Bravo', 1, 0)];
      await userEvent.click(screen.getByRole('button', { name: 'Aufgabe entfernen' }));
      const dialog = await screen.findByRole('dialog');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Aufgabe entfernen' }));

      await waitFor(() =>
        expect(
          vi.mocked(apiClient.get).mock.calls.filter(([url]) =>
            url.endsWith('/rallyes/r1/stations'),
          ),
        ).toHaveLength(2),
      );
      await screen.findByRole('heading', { level: 1, name: 'Meine Rallye' });
      expect(expander('Alpha')).toHaveAttribute('aria-expanded', 'false');
      expect(expander('Bravo')).toHaveAttribute('aria-expanded', 'true');
    });
  });

  describe('a second opening of the same rallye', () => {
    // Moves between two rallyes while the page stays mounted.
    const History = () => {
      const navigate = useNavigate();
      return (
        <>
          <button onClick={() => navigate('/rallyes/r9')}>to the other rallye</button>
          <button onClick={() => navigate(-1)}>history back</button>
        </>
      );
    };

    it('opens the first station and the one of ?open= again, and no other', async () => {
      serve([link('s1', 'Alpha', 0), link('s2', 'Bravo', 1), link('s3', 'Charlie', 2)]);
      const first = vi.mocked(apiClient.get).getMockImplementation()!;
      vi.mocked(apiClient.get).mockImplementation(async (url: string) => {
        if (url.endsWith('/rallyes/r9')) {
          return { data: { ...rallyeFixture(), id: 'r9', title: { de: 'Andere Rallye' } } };
        }
        return first(url);
      });
      renderDetail('/rallyes/r1?open=link-s2', <History />);
      await screen.findByText('1. Aufgabe von s1');
      await screen.findByText('1. Aufgabe von s2');

      await userEvent.click(expander('Alpha'));
      await userEvent.click(expander('Bravo'));
      await userEvent.click(expander('Charlie'));

      await userEvent.click(screen.getByRole('button', { name: 'to the other rallye' }));
      await screen.findByRole('heading', { level: 1, name: 'Andere Rallye' });
      await userEvent.click(screen.getByRole('button', { name: 'history back' }));
      await screen.findByRole('heading', { level: 1, name: 'Meine Rallye' });

      await waitFor(() => expect(expander('Bravo')).toHaveAttribute('aria-expanded', 'true'));
      expect(expander('Alpha')).toHaveAttribute('aria-expanded', 'true');
      expect(expander('Charlie')).toHaveAttribute('aria-expanded', 'false');
    });
  });

  describe('publishing with an empty station', () => {
    const threeStations = () => [
      link('s1', 'Alpha', 0),
      link('s2', 'Bravo', 1, 0),
      link('s3', 'Charlie', 2, 0),
    ];

    it('shows no mark on a fresh page', async () => {
      serve(threeStations());
      await open();

      expect(marks()).toHaveLength(0);
      expect(screen.queryByText(taskMessage)).not.toBeInTheDocument();
    });

    it.each([
      ['the switch', () => userEvent.click(toggle())],
      ['"Speichern und veröffentlichen"', () => userEvent.click(publishButton())],
    ])('refuses %s, marks the empty stations and says it once', async (_name, publish) => {
      serve(threeStations());
      await open();

      await publish();

      expect(apiClient.put).not.toHaveBeenCalled();
      expect(marks()).toHaveLength(2);
      // One announcement only. The copy at the lower edge is for the eye.
      expect(screen.getAllByRole('alert')).toHaveLength(1);
      expect(screen.getByRole('alert')).toHaveTextContent(taskMessage);
      expect(screen.getAllByText(taskMessage)).toHaveLength(2);
      // The first empty station is closed, so its expand button takes the focus.
      await waitFor(() => expect(expander('Bravo')).toHaveFocus());
      expect(expander('Bravo')).toHaveAccessibleDescription('Keine Aufgabe');
      expect(expander('Charlie')).toHaveAccessibleDescription('Keine Aufgabe');
      expect(expander('Alpha')).not.toHaveAccessibleDescription();
    });

    it('focuses "Aufgabe hinzufügen" when the first empty station is open', async () => {
      serve([link('s1', 'Alpha', 0, 0)]);
      await open();

      await userEvent.click(publishButton());

      const add = screen.getByRole('button', { name: 'Aufgabe hinzufügen' });
      await waitFor(() => expect(add).toHaveFocus());
      expect(add).toHaveAccessibleDescription('Keine Aufgabe');
    });

    it.each([
      [false, 'smooth'],
      [true, 'auto'],
    ])('scrolls to the station (reduced motion: %s)', async (reduced, behavior) => {
      const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
      vi.stubGlobal(
        'matchMedia',
        vi.fn((query: string) => ({
          matches: reduced && query.includes('prefers-reduced-motion'),
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
        })),
      );
      try {
        serve(threeStations());
        await open();

        await userEvent.click(publishButton());

        await waitFor(() => expect(scroll).toHaveBeenCalledWith({ behavior, block: 'center' }));
        expect(scroll.mock.contexts[0]).toContainElement(expander('Bravo'));
      } finally {
        scroll.mockRestore();
        vi.unstubAllGlobals();
      }
    });

    it('takes the mark away when the station gets a task, then publishes', async () => {
      const server = serve([link('s1', 'Alpha', 0, 0)]);
      vi.mocked(apiClient.put).mockResolvedValueOnce({ data: published });
      vi.mocked(apiClient.post).mockResolvedValueOnce({ data: taskLink('s1') });
      const get = vi.mocked(apiClient.get).getMockImplementation()!;
      vi.mocked(apiClient.get).mockImplementation(async (url: string, ...rest) =>
        url.includes('/challenges') && !url.includes('/rallyes/')
          ? { data: { items: [taskLink('s1').challenge], total: 1 } }
          : get(url, ...rest),
      );
      await open();
      await userEvent.click(publishButton());
      expect(marks()).toHaveLength(1);

      server.links = [link('s1', 'Alpha', 0, 1)];
      await userEvent.click(screen.getByRole('button', { name: 'Aufgabe hinzufügen' }));
      await userEvent.click(
        await screen.findByRole('button', { name: /Vorhandene Aufgabe verwenden/ }),
      );
      const dialog = await screen.findByRole('dialog', { name: 'Vorhandene Aufgabe verwenden' });
      await userEvent.click(await within(dialog).findByText('Aufgabe von s1'));
      await userEvent.click(within(dialog).getByRole('button', { name: 'Aufgabe hinzufügen' }));

      // The import dialog closes with a transition and hides the page until then.
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      await waitFor(() => expect(marks()).toHaveLength(0));
      expect(screen.queryByText(taskMessage)).not.toBeInTheDocument();
      await userEvent.click(publishButton());
      expect(await screen.findByText('Die Rallye ist jetzt veröffentlicht.')).toBeInTheDocument();
    });

    it('lets a published rallye with an empty station be saved', async () => {
      serve([link('s1', 'Alpha', 0, 0)], { is_published: true });
      vi.mocked(apiClient.put).mockResolvedValueOnce({ data: published });
      await open();

      await userEvent.type(screen.getByDisplayValue('Meine Rallye'), ' neu');
      await userEvent.click(footSave());

      await waitFor(() => expect(apiClient.put).toHaveBeenCalledTimes(1));
      expect(marks()).toHaveLength(0);
    });

    it('a rallye without stations: says so and focuses "Station hinzufügen"', async () => {
      serve([]);
      await open();

      await userEvent.click(publishButton());

      expect(apiClient.put).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent(stationMessage);
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Station hinzufügen' })).toHaveFocus(),
      );
    });

    const refusal = (code: string, stationIds: string[]) =>
      new ApiError(409, 'English detail of the API', code, {
        error_code: code,
        station_ids: stationIds,
      });

    it('shows the same marks when the API refuses, because someone else changed the rallye', async () => {
      const server = serve([link('s1', 'Alpha', 0), link('s2', 'Bravo', 1)]);
      vi.mocked(apiClient.put).mockRejectedValueOnce(
        refusal('RALLYE_STATION_WITHOUT_CHALLENGE', ['s1']),
      );
      await open();
      await screen.findByText('1. Aufgabe von s1');
      await userEvent.type(screen.getByDisplayValue('Meine Rallye'), ' neu');
      server.links = [link('s1', 'Alpha', 0, 0), link('s2', 'Bravo', 1)];

      await userEvent.click(publishButton());

      expect(await screen.findByRole('alert')).toHaveTextContent(taskMessage);
      expect(marks()).toHaveLength(1);
      expect(screen.queryByText(/English detail/)).not.toBeInTheDocument();
      // The task list of the open station is as old as the count was.
      expect(screen.queryByText('1. Aufgabe von s1')).not.toBeInTheDocument();
      // What the creator typed stays.
      expect(screen.getByDisplayValue('Meine Rallye neu')).toBeInTheDocument();
      expect(toggle()).not.toBeChecked();
    });

    it('shows the message of a rallye without stations when the API says so', async () => {
      const server = serve([link('s1', 'Alpha', 0)]);
      vi.mocked(apiClient.put).mockRejectedValueOnce(refusal('RALLYE_HAS_NO_STATIONS', []));
      await open();
      server.links = [];

      await userEvent.click(publishButton());

      expect(await screen.findByRole('alert')).toHaveTextContent(stationMessage);
      expect(screen.queryByText(/English detail/)).not.toBeInTheDocument();
    });

    it('has no axe violations with marks', async () => {
      serve(threeStations());
      const { container } = await open();
      await screen.findByText('1. Aufgabe von s1');

      await userEvent.click(publishButton());
      expect(marks()).toHaveLength(2);

      expect(await axe(container)).toHaveNoViolations();
    });
  });
});

describe('RallyeDetail: export and import arrival', () => {
  beforeEach(resetApi);

  const open = async (entry: Parameters<typeof renderDetail>[0] = '/rallyes/r1') => {
    vi.mocked(apiClient.get).mockImplementation(async (url: string) => {
      if (url.endsWith('/rallyes/r1')) return { data: rallyeFixture() };
      if (url.endsWith('/export')) {
        return {
          data: new Blob(['zip'], { type: 'application/zip' }),
          headers: { 'content-disposition': 'attachment; filename="meine-rallye.zip"' },
        };
      }
      return { data: { items: [], total: 0 } };
    });
    const view = renderDetail(entry);
    await screen.findByRole('heading', { level: 1, name: 'Meine Rallye' });
    return view;
  };

  it('offers the export button beside the duplicate button and downloads the API file name', async () => {
    await open();
    const duplicate = screen.getByRole('button', { name: 'Duplizieren' });
    const exportButton = screen.getByRole('button', { name: 'Exportieren' });
    expect(
      duplicate.compareDocumentPosition(exportButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await userEvent.click(exportButton);

    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(apiClient.get).toHaveBeenCalledWith('/api/orgs/test-org/rallyes/r1/export', {
      responseType: 'blob',
    });
    expect(vi.mocked(downloadBlob).mock.calls[0][0]).toBe('meine-rallye.zip');
  });

  it('asks before the download when the page holds unsaved changes', async () => {
    await open();
    await userEvent.type(screen.getByDisplayValue('Meine Rallye'), ' neu');

    await userEvent.click(screen.getByRole('button', { name: 'Exportieren' }));
    const dialog = await screen.findByRole('dialog', { name: 'Ungespeicherte Änderungen' });
    expect(
      within(dialog).getByText(/Die Datei enthält den zuletzt gespeicherten Stand/),
    ).toBeInTheDocument();
    expect(downloadBlob).not.toHaveBeenCalled();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Trotzdem exportieren' }));

    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
  });

  it('exports at once when nothing is unsaved', async () => {
    await open();

    await userEvent.click(screen.getByRole('button', { name: 'Exportieren' }));

    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog', { name: 'Ungespeicherte Änderungen' })).not.toBeInTheDocument();
  });

  it('welcomes an imported rallye with the notice that it is a draft', async () => {
    await open({ pathname: '/rallyes/r1', state: { imported: true } });
    expect(await screen.findByText('Inhalt importiert. Die Rallye ist ein Entwurf.')).toBeInTheDocument();
  });
});

// What the creator typed but did not save survives the actions on the station
// list, and the trip to "Neue Aufgabe erstellen" and back.
describe('RallyeDetail: unsaved fields on actions and the trip to a new task', () => {
  beforeEach(() => {
    resetApi();
    sessionStorage.clear();
  });

  const link = (id: string, title: string, order: number, challengeCount = 1) => ({
    ...linkFixture(id, title, order),
    challenge_count: challengeCount,
  });

  const taskLink = (stationId: string) => ({
    link_id: `cl-${stationId}`,
    rallye_station_id: `link-${stationId}`,
    sort_order: 0,
    challenge: {
      id: `c-${stationId}`,
      organization_id: 'org-1',
      challenge_type: 'text',
      title: { de: `Aufgabe von ${stationId}` },
      instructions: { de: '' },
      scoring_rules: { max_points: 10 },
      time_estimate_minutes: 5,
      suggested_solution: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
  });

  // A station of the library, which the import dialogs read.
  const libraryStation = () => ({
    id: 's9',
    organization_id: 'org-1',
    title: { de: 'Turmuhr' },
    description: { de: '' },
    address: 'Am Marktplatz 1',
    location_lat: null,
    location_lng: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    usage: { rallye_ids: [], rallye_titles: [] },
  });

  // The server of one test: a test may change `server.links` later, as another
  // person would.
  const serve = (
    links: ReturnType<typeof link>[],
    overrides: Partial<Record<string, unknown>> = {},
  ) => {
    const server = { links };
    vi.mocked(apiClient.get).mockImplementation(async (url: string) => {
      const tasks = url.match(/\/rallyes\/r1\/stations\/link-(\w+)\/challenges$/);
      if (tasks) {
        const stationLink = server.links.find((l) => l.station.id === tasks[1]);
        const items = stationLink?.challenge_count ? [taskLink(tasks[1])] : [];
        return { data: { items, total: items.length } };
      }
      if (url.endsWith('/rallyes/r1')) return { data: rallyeFixture(overrides) };
      if (url.endsWith('/rallyes/r1/stations')) {
        return { data: { items: server.links, total: server.links.length } };
      }
      // The libraries the import dialogs read.
      if (url.startsWith('/api/orgs/test-org/stations/')) {
        return { data: { items: [libraryStation()], total: 1 } };
      }
      if (url.startsWith('/api/orgs/test-org/challenges/')) {
        return { data: { items: [taskLink('s1').challenge], total: 1 } };
      }
      return { data: { items: [], total: 0 } };
    });
    return server;
  };

  const open = async (entry?: string, extraRoutes?: React.ReactElement[]) => {
    const view = renderDetail(entry, undefined, extraRoutes);
    await screen.findByRole('heading', { level: 1, name: 'Meine Rallye' });
    return view;
  };

  const toggle = () => screen.getByRole('switch', { name: 'Veröffentlicht' });
  const rallyeReads = () =>
    vi.mocked(apiClient.get).mock.calls.filter(([url]) => (url as string).endsWith('/rallyes/r1'))
      .length;
  const stationReads = () =>
    vi.mocked(apiClient.get).mock.calls.filter(([url]) =>
      (url as string).endsWith('/rallyes/r1/stations'),
    ).length;

  // The title saves itself after a pause, so the save answers with it.
  const editTitle = async () => {
    vi.mocked(apiClient.put).mockResolvedValue({
      data: rallyeFixture({ title: { de: 'Meine Rallye neu' } }),
    });
    await userEvent.type(screen.getByDisplayValue('Meine Rallye'), ' neu');
    expect(screen.getByDisplayValue('Meine Rallye neu')).toBeInTheDocument();
  };

  describe('the actions on the station list', () => {
    it('keeps the typed title when a task is imported', async () => {
      serve([link('s1', 'Alpha', 0, 0)]);
      vi.mocked(apiClient.post).mockResolvedValueOnce({ data: taskLink('s1') });
      await open();

      await editTitle();

      await userEvent.click(screen.getByRole('button', { name: 'Aufgabe hinzufügen' }));
      await userEvent.click(
        await screen.findByRole('button', { name: /Vorhandene Aufgabe verwenden/ }),
      );
      const dialog = await screen.findByRole('dialog', { name: 'Vorhandene Aufgabe verwenden' });
      await userEvent.click(await within(dialog).findByText('Aufgabe von s1'));
      await userEvent.click(within(dialog).getByRole('button', { name: 'Aufgabe hinzufügen' }));

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      // The stations were read again, the rallye was not.
      expect(stationReads()).toBe(2);
      expect(rallyeReads()).toBe(1);
      expect(screen.getByDisplayValue('Meine Rallye neu')).toBeInTheDocument();
    });

    it('keeps the typed title when a task is removed', async () => {
      const server = serve([link('s1', 'Alpha', 0, 1)]);
      vi.mocked(apiClient.delete).mockResolvedValue({ data: undefined });
      await open();
      await screen.findByText('1. Aufgabe von s1');

      await editTitle();

      server.links = [link('s1', 'Alpha', 0, 0)];
      await userEvent.click(screen.getByRole('button', { name: 'Aufgabe entfernen' }));
      const dialog = await screen.findByRole('dialog');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Aufgabe entfernen' }));

      await waitFor(() => expect(stationReads()).toBe(2));
      // The dialog must be gone before the form is reachable again.
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(rallyeReads()).toBe(1);
      expect(screen.getByDisplayValue('Meine Rallye neu')).toBeInTheDocument();
    });

    it('keeps the typed title when a station is imported', async () => {
      const server = serve([link('s1', 'Alpha', 0)]);
      vi.mocked(apiClient.post).mockResolvedValueOnce({ data: link('s9', 'Turmuhr', 1) });
      await open();

      await editTitle();

      server.links = [link('s1', 'Alpha', 0), link('s9', 'Turmuhr', 1)];
      await userEvent.click(screen.getByRole('button', { name: 'Station hinzufügen' }));
      await userEvent.click(
        await screen.findByRole('button', { name: /Vorhandene Station verwenden/ }),
      );
      const dialog = await screen.findByRole('dialog', { name: 'Vorhandene Station verwenden' });
      await userEvent.click(await within(dialog).findByText('Turmuhr'));
      await userEvent.click(within(dialog).getByRole('button', { name: 'Station hinzufügen' }));

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      // The list shows the imported station, the form keeps what was typed.
      expect(await screen.findByText('Turmuhr')).toBeInTheDocument();
      expect(stationReads()).toBe(2);
      expect(rallyeReads()).toBe(1);
      expect(screen.getByDisplayValue('Meine Rallye neu')).toBeInTheDocument();
    });
  });

  it('does not bring a removed station back when an older read answers late', async () => {
    serve([link('s1', 'Alpha', 0)]);
    vi.mocked(apiClient.post).mockResolvedValueOnce({ data: link('s9', 'Turmuhr', 1) });
    vi.mocked(apiClient.delete).mockResolvedValue({ data: undefined });
    await open();

    // From here on each read of the station list waits for the test.
    const reads: ((items: ReturnType<typeof link>[]) => void)[] = [];
    const answer = vi.mocked(apiClient.get).getMockImplementation()!;
    vi.mocked(apiClient.get).mockImplementation((url: string) =>
      url.endsWith('/rallyes/r1/stations')
        ? new Promise((resolve) => {
            reads.push((items) => resolve({ data: { items, total: items.length } }));
          })
        : answer(url),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Station hinzufügen' }));
    await userEvent.click(
      await screen.findByRole('button', { name: /Vorhandene Station verwenden/ }),
    );
    const importDialog = await screen.findByRole('dialog', { name: 'Vorhandene Station verwenden' });
    await userEvent.click(await within(importDialog).findByText('Turmuhr'));
    await userEvent.click(
      within(importDialog).getByRole('button', { name: 'Station hinzufügen' }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Station entfernen: Alpha' }));
    const confirm = await screen.findByRole('dialog');
    await userEvent.click(within(confirm).getByRole('button', { name: 'Station entfernen' }));
    await waitFor(() => expect(reads).toHaveLength(2));
    // While a dialog is open, the headings behind it are hidden from queries.
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await act(async () => reads[1]([link('s9', 'Turmuhr', 1)]));
    await act(async () => reads[0]([link('s1', 'Alpha', 0), link('s9', 'Turmuhr', 1)]));

    expect(screen.queryByRole('heading', { level: 3, name: 'Alpha' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 3, name: 'Turmuhr' })).toBeInTheDocument();
  });

  // Opens the page with two loads that overlap, because StrictMode runs the
  // effect twice. Each read of the station list waits for the test.
  const openWithTwoLoads = async () => {
    serve([]);
    const reads: ((items: ReturnType<typeof link>[]) => void)[] = [];
    const answer = vi.mocked(apiClient.get).getMockImplementation()!;
    vi.mocked(apiClient.get).mockImplementation((url: string) =>
      url.endsWith('/rallyes/r1/stations')
        ? new Promise((resolve) => {
            reads.push((items) => resolve({ data: { items, total: items.length } }));
          })
        : answer(url),
    );
    configure({ reactStrictMode: true });
    try {
      renderDetail();
    } finally {
      configure({ reactStrictMode: false });
    }
    await waitFor(() => expect(reads).toHaveLength(2));
    return reads;
  };

  it('does not bring a removed station back when an older load answers late', async () => {
    const reads = await openWithTwoLoads();
    vi.mocked(apiClient.delete).mockResolvedValue({ data: undefined });
    const both = [link('s1', 'Alpha', 0), link('s9', 'Turmuhr', 1)];
    await act(async () => reads[1](both));

    await userEvent.click(await screen.findByRole('button', { name: 'Station entfernen: Alpha' }));
    const confirm = await screen.findByRole('dialog');
    await userEvent.click(within(confirm).getByRole('button', { name: 'Station entfernen' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await act(async () => reads[0](both));

    expect(screen.queryByRole('heading', { level: 3, name: 'Alpha' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 3, name: 'Turmuhr' })).toBeInTheDocument();
  });

  it('waits for the newer load when the older one answers first', async () => {
    const reads = await openWithTwoLoads();

    await act(async () => reads[0]([link('s1', 'Alpha', 0)]));

    // No page with an empty station list in between.
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();

    await act(async () => reads[1]([link('s1', 'Alpha', 0)]));

    expect(await screen.findByRole('heading', { level: 3, name: 'Alpha' })).toBeInTheDocument();
  });

  it('keeps the newer counts when two reads answer in the wrong order', async () => {
    serve([link('s1', 'Alpha', 0)]);
    vi.mocked(apiClient.post).mockResolvedValueOnce({ data: link('s9', 'Turmuhr', 1) });
    vi.mocked(apiClient.delete).mockResolvedValue({ data: undefined });
    await open();
    await screen.findByText('1. Aufgabe von s1');

    const reads: ((items: ReturnType<typeof link>[]) => void)[] = [];
    const answer = vi.mocked(apiClient.get).getMockImplementation()!;
    vi.mocked(apiClient.get).mockImplementation((url: string) =>
      url.endsWith('/rallyes/r1/stations')
        ? new Promise((resolve) => {
            reads.push((items) => resolve({ data: { items, total: items.length } }));
          })
        : answer(url),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Station hinzufügen' }));
    await userEvent.click(
      await screen.findByRole('button', { name: /Vorhandene Station verwenden/ }),
    );
    const importDialog = await screen.findByRole('dialog', { name: 'Vorhandene Station verwenden' });
    await userEvent.click(await within(importDialog).findByText('Turmuhr'));
    await userEvent.click(
      within(importDialog).getByRole('button', { name: 'Station hinzufügen' }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Aufgabe entfernen' }));
    const confirm = await screen.findByRole('dialog');
    await userEvent.click(within(confirm).getByRole('button', { name: 'Aufgabe entfernen' }));
    await waitFor(() => expect(reads).toHaveLength(2));

    await act(async () => reads[1]([link('s1', 'Alpha', 0, 0), link('s9', 'Turmuhr', 1, 0)]));
    await act(async () => reads[0]([link('s1', 'Alpha', 0, 1), link('s9', 'Turmuhr', 1, 7)]));

    // The counts of the older answer show nowhere.
    expect(screen.queryByText('7')).not.toBeInTheDocument();
  });

  it('says when the stations cannot be read again after an import', async () => {
    serve([link('s1', 'Alpha', 0)]);
    vi.mocked(apiClient.post).mockResolvedValueOnce({ data: link('s9', 'Turmuhr', 1) });
    await open();

    await userEvent.click(screen.getByRole('button', { name: 'Station hinzufügen' }));
    await userEvent.click(
      await screen.findByRole('button', { name: /Vorhandene Station verwenden/ }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Vorhandene Station verwenden' });
    await userEvent.click(await within(dialog).findByText('Turmuhr'));
    const answer = vi.mocked(apiClient.get).getMockImplementation()!;
    vi.mocked(apiClient.get).mockImplementation(async (url: string) => {
      if (url.endsWith('/rallyes/r1/stations')) throw new Error('offline');
      return answer(url);
    });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Station hinzufügen' }));

    // The dialog closes, so the page has to say it.
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText('Error: offline')).toBeInTheDocument();
  });

  describe('the trip to create a task', () => {
    // Stands in for ChallengeCreate: it says with which ids the trip left the
    // rallye page, and returns the way ChallengeCreate returns after creating.
    const ChallengeCreateProbe = () => {
      const [params] = useSearchParams();
      const navigate = useNavigate();
      return (
        <div>
          {`task form rallyeId=${params.get('rallyeId')} station=${params.get('rallyeStationId')}`}
          <button
            onClick={() =>
              navigate(
                `/rallyes/${params.get('rallyeId')}?open=${params.get('rallyeStationId')}`,
                { state: { challengeCreated: true } },
              )
            }
          >
            created
          </button>
        </div>
      );
    };

    const taskRoute = <Route path="/challenges/new" element={<ChallengeCreateProbe />} />;
    const draftKey = 'clavis_rallye_draft_org-1_u1_r1';

    const leaveForATask = async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Aufgabe hinzufügen' }));
      await userEvent.click(
        await screen.findByRole('button', { name: /Neue Aufgabe erstellen/ }),
      );
      expect(
        await screen.findByText('task form rallyeId=r1 station=link-s1'),
      ).toBeInTheDocument();
    };

    it('saves the typed title before the trip, and stores no draft', async () => {
      serve([link('s1', 'Alpha', 0)]);
      await open(undefined, [taskRoute]);

      await editTitle();
      await leaveForATask();

      expect(apiClient.put).toHaveBeenCalledWith(
        '/api/orgs/test-org/rallyes/r1',
        expect.objectContaining({ title: { de: 'Meine Rallye neu' } }),
      );
      expect(sessionStorage.getItem(draftKey)).toBeNull();

      // The server holds the new title now.
      serve([link('s1', 'Alpha', 0)], { title: { de: 'Meine Rallye neu' } });
      await userEvent.click(screen.getByRole('button', { name: 'created' }));

      expect(
        await screen.findByRole('heading', { level: 1, name: 'Meine Rallye neu' }),
      ).toBeInTheDocument();
      // The round trip of ChallengeCreate says what it did.
      expect(screen.getByText('Aufgabe erstellt.')).toBeInTheDocument();
    });

    // Without a German title the form cannot be saved. It travels as a draft.
    const clearTitle = () => userEvent.clear(screen.getByDisplayValue('Meine Rallye'));
    const titleInput = () => screen.getByRole('textbox', { name: 'Titel (Deutsch)' });

    it('brings a form without a German title back as a draft after the trip', async () => {
      serve([link('s1', 'Alpha', 0)]);
      await open(undefined, [taskRoute]);

      await clearTitle();
      await leaveForATask();

      expect(apiClient.put).not.toHaveBeenCalled();
      const stored = sessionStorage.getItem(draftKey);
      expect(stored).not.toBeNull();
      expect(JSON.parse(stored!)).toMatchObject({
        title: { de: '' },
        description: { de: 'Eine Beschreibung' },
        published: false,
        updated_at: '2026-01-01T00:00:00Z',
      });

      await userEvent.click(screen.getByRole('button', { name: 'created' }));

      expect(
        await screen.findByText('Ohne deutschen Titel wird nichts gespeichert.'),
      ).toBeInTheDocument();
      expect(titleInput()).toHaveValue('');
      // The draft applied once and is gone.
      expect(sessionStorage.getItem(draftKey)).toBeNull();
    });

    it('stores no draft when nothing is unsaved', async () => {
      serve([link('s1', 'Alpha', 0)]);
      await open(undefined, [taskRoute]);

      await leaveForATask();

      expect(sessionStorage.getItem(draftKey)).toBeNull();
    });

    const otherUser = { ...user, id: 'u2' };

    it('shows a stored draft only to the user who stored it', async () => {
      serve([link('s1', 'Alpha', 0)]);
      const view = await open(undefined, [taskRoute]);
      await clearTitle();
      await leaveForATask();
      view.unmount();

      renderDetail('/rallyes/r1', undefined, undefined, otherUser);
      await screen.findByRole('heading', { level: 1, name: 'Meine Rallye' });

      expect(screen.getByDisplayValue('Meine Rallye')).toBeInTheDocument();
      expect(sessionStorage.getItem(draftKey)).not.toBeNull();
    });

    it('brings the typed fields back when the storage fails', async () => {
      const blocked = () => {
        throw new DOMException('blocked', 'QuotaExceededError');
      };
      const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
      try {
        serve([link('s1', 'Alpha', 0)]);
        await open(undefined, [taskRoute]);

        await clearTitle();
        await leaveForATask();
        expect(write).toHaveBeenCalled();
        await userEvent.click(screen.getByRole('button', { name: 'created' }));

        expect(
          await screen.findByText('Ohne deutschen Titel wird nichts gespeichert.'),
        ).toBeInTheDocument();
        expect(titleInput()).toHaveValue('');
      } finally {
        write.mockRestore();
      }
    });

    it('ignores a draft of another rallye', async () => {
      serve([link('s1', 'Alpha', 0)]);
      sessionStorage.setItem(
        'clavis_rallye_draft_org-1_u1_r9',
        JSON.stringify({
          title: { de: 'Andere Rallye' },
          description: {},
          published: true,
          updated_at: '2026-01-01T00:00:00Z',
          stored_at: Date.now(),
        }),
      );

      await open();

      expect(screen.getByDisplayValue('Meine Rallye')).toBeInTheDocument();
      expect(toggle()).not.toBeChecked();
      // The draft of the other rallye stays untouched.
      expect(sessionStorage.getItem('clavis_rallye_draft_org-1_u1_r9')).not.toBeNull();
    });

    it('ignores an old draft whose rallye was saved after it was stored', async () => {
      serve([link('s1', 'Alpha', 0)]);
      sessionStorage.setItem(
        draftKey,
        JSON.stringify({
          title: { de: 'Alte Fassung' },
          description: {},
          published: true,
          updated_at: '2025-06-01T00:00:00Z',
          stored_at: Date.now(),
        }),
      );

      await open();

      expect(screen.getByDisplayValue('Meine Rallye')).toBeInTheDocument();
      expect(toggle()).not.toBeChecked();
      // The old draft is taken out of the storage either way.
      expect(sessionStorage.getItem(draftKey)).toBeNull();
    });

    it('ignores a draft that was left behind hours ago', async () => {
      serve([link('s1', 'Alpha', 0)]);
      sessionStorage.setItem(
        draftKey,
        JSON.stringify({
          title: { de: 'Liegen geblieben' },
          description: {},
          published: true,
          updated_at: '2026-01-01T00:00:00Z',
          stored_at: Date.now() - 3 * 60 * 60 * 1000,
        }),
      );

      await open();

      expect(screen.getByDisplayValue('Meine Rallye')).toBeInTheDocument();
      expect(toggle()).not.toBeChecked();
      expect(sessionStorage.getItem(draftKey)).toBeNull();
    });
  });
});
