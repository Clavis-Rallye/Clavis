import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';
import RunShell from './RunShell';
import { AuthContext } from '../auth/AuthContext';
import apiClient from '../api/client';
import { useWebSocket } from '../hooks/useWebSocket';
import { __resetNoticeStoreForTests } from '../hooks/useUnreadNotices';
import {
  __resetOperatorNoticeForTests,
  type OperatorNotice as OperatorNoticeData,
} from '../config/operatorNotice';

// Mocks as in RunShell.test.tsx: no backend, no socket, no ticking clock.
vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  };
});

vi.mock('../hooks/useWebSocket', () => ({
  useWebSocket: vi.fn(),
}));

vi.mock('../components/CountdownTimer', () => ({
  default: ({ targetTime }: { targetTime: string }) => (
    <div data-testid="header-countdown">{targetTime}</div>
  ),
}));

const authUser = {
  id: 'u1',
  email: 'participant@example.com',
  display_name: 'Teilnehmer',
  role: 'participant' as const,
  organization_id: 'org-1',
  organization_slug: 'test-org',
};

const operatorNotice: OperatorNoticeData = {
  version: 1,
  logos: [{ src: 'programme.svg', alt: { de: 'Logo des Programms' }, height: 48 }],
  text: { de: 'Dieses Angebot wird gefoerdert.' },
  links: [{ label: 'example.org/programme', url: 'https://example.org/programme' }],
};

// Profile, history, language, three legal pages, about, logout.
const MENU_ITEMS = 8;

const renderShell = () =>
  render(
    <MemoryRouter initialEntries={['/runs/run-1/participant']}>
      <AuthContext.Provider
        value={{
          user: authUser,
          isAuthenticated: true,
          isLoading: false,
          login: vi.fn(),
          logout: vi.fn(),
          checkAuth: vi.fn(),
          needsTwoFactorSetup: () => false,
        }}
      >
        <Routes>
          <Route path="/runs/:runId/participant" element={<RunShell />}>
            <Route index element={<div>Task view</div>} />
          </Route>
        </Routes>
      </AuthContext.Provider>
    </MemoryRouter>,
  );

async function openMenu() {
  await userEvent.click(screen.getByRole('button', { name: 'Mehr' }));
  return screen.findByRole('menu');
}

async function openAbout() {
  const menu = await openMenu();
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Über diese App' }));
  const dialog = await screen.findByRole('dialog', { name: 'Über diese App' });
  await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
  return dialog;
}

describe('RunShell about entry and operator notice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    localStorage.clear();
    __resetNoticeStoreForTests();
    vi.mocked(apiClient.get).mockRejectedValue(new Error('offline'));
    vi.mocked(useWebSocket).mockReturnValue({ status: 'open', lastError: null, send: vi.fn() });
  });

  afterEach(() => {
    __resetOperatorNoticeForTests(null);
  });

  it.each([
    ['without a notice', null],
    ['with a notice', operatorNotice],
  ])('has the entry after the legal entries, before the logout, %s', async (_label, notice) => {
    __resetOperatorNoticeForTests(notice);
    renderShell();

    const menu = await openMenu();
    const items = within(menu).getAllByRole('menuitem');
    expect(items).toHaveLength(MENU_ITEMS);
    const names = items.map((item) => item.textContent);
    expect(names.slice(-3)).toEqual(['Impressum', 'Über diese App', 'Abmelden']);
    // The divider above the logout stays between the entry and the logout.
    expect(items[items.length - 2].nextElementSibling).toHaveRole('separator');
  });

  it('with a notice nothing of it renders in the task view', async () => {
    __resetOperatorNoticeForTests(operatorNotice);
    renderShell();

    expect(await screen.findByText('Task view')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Hinweis des Betreibers' })).not.toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'Logo des Programms' })).not.toBeInTheDocument();
  });

  it('opens the origin of the software without a notice and stays in the run', async () => {
    renderShell();

    const dialog = await openAbout();
    expect(within(dialog).getByRole('heading', { level: 3, name: 'Die Software' })).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'Quellcode von Clavis' })).toHaveAttribute(
      'target',
      '_blank',
    );
    expect(within(dialog).queryByRole('region')).not.toBeInTheDocument();
    expect(screen.getByText('Task view')).toBeInTheDocument();
  });

  it('shows the notice in the dialog, and closing it returns the focus', async () => {
    __resetOperatorNoticeForTests(operatorNotice);
    renderShell();
    const menuButton = screen.getByRole('button', { name: 'Mehr' });

    const dialog = await openAbout();
    const region = within(dialog).getByRole('region', { name: 'Hinweis des Betreibers' });
    expect(within(region).getByRole('img', { name: 'Logo des Programms' })).toHaveAttribute(
      'src',
      '/operator/programme.svg',
    );
    expect(within(region).getByRole('link', { name: 'example.org/programme' })).toHaveAttribute(
      'target',
      '_blank',
    );

    await userEvent.click(within(dialog).getByRole('button', { name: 'Schließen' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(menuButton).toHaveFocus());
  });
});
