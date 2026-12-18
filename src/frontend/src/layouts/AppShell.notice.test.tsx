import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';
import { axe } from 'vitest-axe';
import { ThemeProvider } from '@mui/material/styles';
import theme from '../theme';
import AppShell from './AppShell';
import { AuthContext } from '../auth/AuthContext';
import type { Role } from '../auth/ProtectedRoute';
import apiClient from '../api/client';
import {
  __resetOperatorNoticeForTests,
  type OperatorNotice as OperatorNoticeData,
} from '../config/operatorNotice';

// Mocks and render helper as in AppShell.a11y.test.tsx.
vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  };
});

const adminUser = {
  id: 'u1',
  email: 'admin@example.com',
  display_name: 'Admin',
  role: 'org_admin' as const,
  organization_id: 'org-1',
  organization_slug: 'test-org',
};

const operatorNotice: OperatorNoticeData = {
  version: 1,
  logos: [{ src: 'programme.svg', alt: { de: 'Logo des Programms' }, height: 48 }],
  text: { de: 'Dieses Angebot wird gefoerdert.' },
  links: [{ label: 'example.org/programme', url: 'https://example.org/programme' }],
};

async function renderShell(role: Role = 'org_admin') {
  const result = render(
    <MemoryRouter initialEntries={['/runs']}>
      <ThemeProvider theme={theme}>
        <AuthContext.Provider
          value={{
            user: { ...adminUser, role },
            isAuthenticated: true,
            isLoading: false,
            login: vi.fn(),
            logout: vi.fn(),
            checkAuth: vi.fn(),
            needsTwoFactorSetup: () => false,
          }}
        >
          <Routes>
            <Route element={<AppShell />}>
              <Route path="/runs" element={<div>Runs Content</div>} />
            </Route>
            <Route path="/about" element={<div>About Content</div>} />
          </Routes>
        </AuthContext.Provider>
      </ThemeProvider>
    </MemoryRouter>,
  );

  await screen.findByText('Test Org');
  return result;
}

describe('<AppShell> without a notice block', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiClient.get).mockResolvedValue({
      data: { name: 'Test Org', languages: ['de', 'en'] },
    });
  });

  afterEach(() => {
    __resetOperatorNoticeForTests(null);
    localStorage.removeItem('clavis_sidebar_collapsed');
  });

  function expectNoNoticeBlock() {
    expect(screen.queryByRole('contentinfo')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Hinweis des Betreibers' })).not.toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'Logo des Programms' })).not.toBeInTheDocument();
  }

  it('shows no notice below the page, also with a notice', async () => {
    __resetOperatorNoticeForTests(operatorNotice);
    await renderShell();
    expectNoNoticeBlock();
  });

  it('shows no notice that arrives after the first render', async () => {
    await renderShell();
    act(() => __resetOperatorNoticeForTests(operatorNotice));
    expectNoNoticeBlock();
  });

  it('keeps main as the target of the skip link', async () => {
    await renderShell();

    const main = screen.getByText('Runs Content').closest('main')!;
    expect(main).toHaveAttribute('id', 'main-content');
    expect(main).toHaveAttribute('tabindex', '-1');
    expect(window.getComputedStyle(main).minWidth).toBe('0px');
    expect(screen.getByRole('link', { name: 'Zum Hauptinhalt springen' })).toHaveAttribute(
      'href',
      '#main-content',
    );
  });

  it.each(['guest', 'participant', 'org_admin'] as const)(
    'has the about entry directly above the account entry for a %s',
    async (role) => {
      await renderShell(role);

      const account = screen.getByRole('button', { name: 'Konto' }).closest('li')!;
      expect(account.previousElementSibling).toHaveTextContent('Über diese App');
    },
  );

  it('has the about entry in the collapsed sidebar', async () => {
    localStorage.setItem('clavis_sidebar_collapsed', 'true');
    await renderShell('participant');

    expect(screen.getByRole('button', { name: 'Über diese App' })).toBeInTheDocument();
  });

  it('has the about entry in the drawer of a narrow screen', async () => {
    await renderShell('participant');
    await userEvent.click(screen.getByRole('button', { name: 'Navigation öffnen' }));

    const drawer = screen.getByRole('dialog', { name: 'Hauptnavigation' });
    expect(within(drawer).getByRole('button', { name: 'Über diese App' })).toBeInTheDocument();
  });

  it('opens /about from the entry', async () => {
    await renderShell('participant');
    await userEvent.click(screen.getByRole('button', { name: 'Über diese App' }));

    expect(screen.getByText('About Content')).toBeInTheDocument();
  });

  it('has no axe violations', async () => {
    const { container } = await renderShell();

    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});
