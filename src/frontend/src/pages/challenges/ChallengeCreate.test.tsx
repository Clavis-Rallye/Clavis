import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useLocation, useSearchParams } from 'react-router';
import { axe } from 'vitest-axe';
import ChallengeCreate from './ChallengeCreate';
import { AuthContext } from '../../auth/AuthContext';
import apiClient from '../../api/client';

// The TipTap editor needs layout APIs jsdom lacks (getClientRects, elementFromPoint).
// It has its own tests, so this page test swaps it for a plain textarea with the same contract.
vi.mock('../../components/RichTextEditor', () => ({
  default: ({ value, onChange, ariaLabel, id }: { value: string; onChange: (v: string) => void; ariaLabel?: string; id?: string }) => (
    <textarea id={id} aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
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

// The page renders here without the app theme, so this is the error colour of
// MUI's default theme, as jsdom reports it after the cascade.
const ERROR_MAIN = 'rgb(211, 47, 47)';

// Renders the ?open= a rallye-station challenge create carries back, so a
// test can assert on it without needing RallyeDetail's own dependencies.
const RallyeRoutePlaceholder = () => {
  const [params] = useSearchParams();
  const state = useLocation().state as { challengeCreated?: boolean } | null;
  return (
    <div>
      <div>Rallye detail open={params.get('open')}</div>
      <div>challengeCreated={String(state?.challengeCreated === true)}</div>
    </div>
  );
};

// Renders the navigation state a library create passes on.
const ChallengeRoutePlaceholder = () => {
  const state = useLocation().state as { created?: boolean } | null;
  return (
    <div>
      <div>Challenge detail</div>
      <div>created={String(state?.created === true)}</div>
    </div>
  );
};

const renderPage = (initialEntry = '/challenges/new') =>
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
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
        <Routes>
          <Route path="/challenges/new" element={<ChallengeCreate />} />
          <Route path="/challenges/:challengeId" element={<ChallengeRoutePlaceholder />} />
          <Route path="/rallyes/:rallyeId" element={<RallyeRoutePlaceholder />} />
        </Routes>
      </AuthContext.Provider>
    </MemoryRouter>,
  );

describe('ChallengeCreate (library)', () => {
  beforeEach(() => vi.resetAllMocks());

  // Every type a creator can choose, audio included, so an audio challenge is
  // reachable. "Kreativ" is not a type: a media task takes a text instead.
  it('renders the six challenge type radios and no "Kreativ"', () => {
    renderPage();
    for (const label of ['Foto', 'Video', 'Audio', 'Text', 'QR-Code', 'Quiz']) {
      expect(screen.getByRole('radio', { name: label })).toBeInTheDocument();
    }
    expect(screen.queryByRole('radio', { name: 'Kreativ' })).not.toBeInTheDocument();
  });

  it('hides ScoringRulesEditor until a challenge type is selected', async () => {
    renderPage();
    expect(screen.queryByLabelText(/Maximale Punkte/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'Foto' }));
    expect(screen.getByLabelText(/Maximale Punkte/)).toBeInTheDocument();
  });

  // The type is a required field, but the button no longer waits for it: a
  // click on the still-empty form sends nothing and reveals every missing
  // field at once, like the other required fields do.
  it('keeps submit enabled without a type and reveals the missing type on a click', async () => {
    renderPage();
    const submit = screen.getByRole('button', { name: /aufgabe erstellen/i });
    expect(submit).toBeEnabled();

    await userEvent.click(submit);

    expect(apiClient.post).not.toHaveBeenCalled();
    const group = screen.getByRole('radiogroup', { name: /Aufgabentyp wählen/ });
    expect(group).toHaveAttribute('aria-required', 'true');
    expect(group).toHaveAttribute('aria-invalid', 'true');
    const caption = screen.getByText('Aufgabentyp wählen');
    const errorText = screen.getByText('Pflichtfeld: bitte einen Aufgabentyp wählen.');
    expect(group.getAttribute('aria-describedby')).toBe(errorText.id);
    // The caption and the button borders carry the error colour.
    expect(getComputedStyle(caption).color).toBe(ERROR_MAIN);
    expect(getComputedStyle(screen.getByRole('radio', { name: 'Foto' })).borderTopColor).toBe(
      ERROR_MAIN,
    );
    // The other missing fields turn red in the same reveal.
    expect(screen.getByLabelText(/Titel \(Deutsch\)/)).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getAllByText('Pflichtfeld: bitte auf Deutsch ausfüllen.')).toHaveLength(2);
    // Page order: the first radio comes before the title field.
    expect(screen.getByRole('radio', { name: 'Foto' })).toHaveFocus();
  });

  it('choosing a type clears the group error at once and the choice stays', async () => {
    renderPage();
    await userEvent.click(screen.getByRole('button', { name: /aufgabe erstellen/i }));
    expect(screen.getByText('Pflichtfeld: bitte einen Aufgabentyp wählen.')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('radio', { name: 'Text' }));

    expect(screen.queryByText('Pflichtfeld: bitte einen Aufgabentyp wählen.')).not.toBeInTheDocument();
    const group = screen.getByRole('radiogroup', { name: /Aufgabentyp wählen/ });
    expect(group).toHaveAttribute('aria-invalid', 'false');
    expect(getComputedStyle(screen.getByText('Aufgabentyp wählen')).color).not.toBe(ERROR_MAIN);
    expect(getComputedStyle(screen.getByRole('radio', { name: 'Text' })).borderTopColor).not.toBe(
      ERROR_MAIN,
    );
    // A radio group keeps its choice: a second click on it changes nothing.
    await userEvent.click(screen.getByRole('radio', { name: 'Text' }));
    expect(screen.getByRole('radio', { name: 'Text' })).toHaveAttribute('aria-checked', 'true');
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  // The button does not wait on the DE title/instructions either: a click on
  // the still-incomplete form flags the missing fields instead of staying
  // inert, and the focus lands on the first missing one in page order.
  it('flags the missing title after a type is chosen', async () => {
    renderPage();

    await userEvent.click(screen.getByRole('radio', { name: 'Text' }));

    const title = screen.getByLabelText(/Titel \(Deutsch\)/);
    expect(title).toHaveAttribute('aria-invalid', 'false');

    await userEvent.click(screen.getByRole('button', { name: /aufgabe erstellen/i }));

    expect(title).toHaveAttribute('aria-invalid', 'true');
    expect(title).toHaveFocus();
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  // A radio group on the keyboard: one tab stop, the arrow keys move focus
  // and choose, Space and Enter choose the focused radio.
  it('checks a type with the arrow keys, Space and Enter', async () => {
    renderPage();
    const radio = (name: string) => screen.getByRole('radio', { name });

    // Before a choice only the first radio is a tab stop.
    for (const [index, name] of ['Foto', 'Video', 'Audio', 'Text', 'QR-Code', 'Quiz'].entries()) {
      expect(radio(name)).toHaveAttribute('tabindex', index === 0 ? '0' : '-1');
    }
    await userEvent.tab();
    await userEvent.tab();
    expect(radio('Foto')).toHaveFocus();
    await userEvent.tab();
    expect(radio('Foto')).not.toHaveFocus();

    // After a choice the tab stop follows the chosen radio.
    await userEvent.click(radio('Text'));
    expect(radio('Text')).toHaveAttribute('tabindex', '0');
    expect(radio('Foto')).toHaveAttribute('tabindex', '-1');

    // The arrows move focus and choose together.
    radio('Text').focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(radio('QR-Code')).toHaveFocus();
    expect(radio('QR-Code')).toHaveAttribute('aria-checked', 'true');
    expect(radio('Text')).toHaveAttribute('aria-checked', 'false');

    await userEvent.keyboard('{ArrowLeft}');
    expect(radio('Text')).toHaveFocus();
    expect(radio('Text')).toHaveAttribute('aria-checked', 'true');

    await userEvent.keyboard('{ArrowUp}');
    expect(radio('Audio')).toHaveFocus();
    expect(radio('Audio')).toHaveAttribute('aria-checked', 'true');

    await userEvent.keyboard('{ArrowDown}');
    expect(radio('Text')).toHaveFocus();
    expect(radio('Text')).toHaveAttribute('aria-checked', 'true');

    // Space and Enter choose the focused radio as a native button does.
    radio('Quiz').focus();
    await userEvent.keyboard(' ');
    expect(radio('Quiz')).toHaveAttribute('aria-checked', 'true');
    expect(radio('Text')).toHaveAttribute('aria-checked', 'false');

    radio('Video').focus();
    await userEvent.keyboard('{Enter}');
    expect(radio('Video')).toHaveAttribute('aria-checked', 'true');
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  // `<p></p>` has visible markup but no text. MultilingualField's own required
  // check uses isRichTextEmpty, and the page guard has to agree, or a click
  // saves an instructions field that looks filled but isn't.
  it('treats markup-only instructions (<p></p>) as missing on a create click', async () => {
    renderPage();
    await userEvent.click(screen.getByRole('radio', { name: 'Text' }));
    await userEvent.type(screen.getByLabelText(/Titel \(Deutsch\)/), 'Frage');
    const instructions = screen.getByRole('textbox', { name: 'Anleitung (Deutsch)' });
    await userEvent.type(instructions, '<p></p>');
    expect(screen.queryByText('Pflichtfeld: bitte auf Deutsch ausfüllen.')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /aufgabe erstellen/i }));

    expect(screen.getByText('Pflichtfeld: bitte auf Deutsch ausfüllen.')).toBeInTheDocument();
    expect(instructions).toHaveFocus();
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('creates a library challenge (no station) and navigates to its detail', async () => {
    vi.mocked(apiClient.post).mockResolvedValueOnce({
      data: {
        id: 'ch-new',
        organization_id: 'org-1',
        challenge_type: 'text',
        title: { de: 'Frage' },
        instructions: { de: 'Antworte' },
        scoring_rules: { max_points: 10 },
        time_estimate_minutes: null,
        created_at: '',
        updated_at: '',
      },
    });

    renderPage();
    await userEvent.click(screen.getByRole('radio', { name: 'Text' }));
    await userEvent.type(screen.getByLabelText(/Titel \(Deutsch\)/), 'Frage');
    await userEvent.type(screen.getByRole('textbox', { name: 'Anleitung (Deutsch)' }), 'Antworte');
    await userEvent.type(screen.getByLabelText(/Lösung \/ Referenzantwort/), 'Die Antwort ist 42.');
    await userEvent.click(screen.getByRole('button', { name: /aufgabe erstellen/i }));

    await waitFor(() => {
      expect(apiClient.post).toHaveBeenCalledWith(
        '/api/orgs/test-org/challenges/',
        expect.objectContaining({
          challenge_type: 'text',
          scoring_rules: expect.objectContaining({ max_points: 10 }),
          suggested_solution: 'Die Antwort ist 42.',
        }),
      );
    });
    await waitFor(() => {
      expect(screen.getByText('Challenge detail')).toBeInTheDocument();
    });
    // The page that follows is told what happened.
    expect(screen.getByText('created=true')).toBeInTheDocument();
  });

  // rallyeStationId is the rallye-station link_id: the round trip carries it
  // back as ?open= so RallyeDetail keeps the station expanded. Opened from a
  // rallye, the back link leads to the rallye and says so.
  it('names the way back to the rallye when opened from one', () => {
    renderPage('/challenges/new?rallyeId=r1&rallyeStationId=rs1');
    expect(screen.getByRole('link', { name: /Zurück zur Rallye/ })).toHaveAttribute('href', '/rallyes/r1');
    expect(screen.queryByRole('link', { name: /Zurück zur Übersicht/ })).not.toBeInTheDocument();
  });

  it('creates+matches a challenge to a rallye-station when ?rallyeId & ?rallyeStationId are present', async () => {
    vi.mocked(apiClient.post).mockResolvedValueOnce({
      data: {
        link_id: 'link-1',
        rallye_station_id: 'rs1',
        sort_order: 0,
        challenge: {
          id: 'ch-new',
          organization_id: 'org-1',
          challenge_type: 'text',
          title: { de: 'Frage' },
          instructions: { de: 'Antworte' },
          scoring_rules: { max_points: 10 },
          time_estimate_minutes: null,
          created_at: '',
          updated_at: '',
        },
      },
    });

    renderPage('/challenges/new?rallyeId=r1&rallyeStationId=rs1');
    await userEvent.click(screen.getByRole('radio', { name: 'Text' }));
    await userEvent.type(screen.getByLabelText(/Titel \(Deutsch\)/), 'Frage');
    await userEvent.type(screen.getByRole('textbox', { name: 'Anleitung (Deutsch)' }), 'Antworte');
    await userEvent.click(screen.getByRole('button', { name: /aufgabe erstellen/i }));

    await waitFor(() => {
      expect(apiClient.post).toHaveBeenCalledWith(
        '/api/orgs/test-org/rallyes/r1/stations/rs1/challenges',
        expect.objectContaining({ challenge_type: 'text' }),
      );
    });
    await waitFor(() => {
      expect(screen.getByText('Rallye detail open=rs1')).toBeInTheDocument();
    });
    // The rallye page is told what happened.
    expect(screen.getByText('challengeCreated=true')).toBeInTheDocument();
  });

  it('has no axe accessibility violations on initial render', async () => {
    const { container } = renderPage();
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  // The radiogroup with its required and invalid state and the error text.
  it('has no axe accessibility violations with the type error shown', async () => {
    const { container } = renderPage();
    await userEvent.click(screen.getByRole('button', { name: /aufgabe erstellen/i }));
    expect(screen.getByText('Pflichtfeld: bitte einen Aufgabentyp wählen.')).toBeInTheDocument();
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});
