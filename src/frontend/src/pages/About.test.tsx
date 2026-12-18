import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ThemeProvider } from '@mui/material/styles';
import { axe } from 'vitest-axe';
import theme from '../theme';
import About from './About';
import { AuthContext } from '../auth/AuthContext';
import { fetchLegalText } from '../services/publicLegal';
import {
  __resetOperatorNoticeForTests,
  type OperatorNotice as OperatorNoticeData,
} from '../config/operatorNotice';

vi.mock('../services/publicLegal', () => ({ fetchLegalText: vi.fn() }));

const operatorNotice: OperatorNoticeData = {
  version: 1,
  logos: [{ src: 'programme.svg', alt: { de: 'Logo des Programms' }, height: 48 }],
  text: { de: 'Dieses Angebot wird gefoerdert.' },
  links: [{ label: 'example.org/programme', url: 'https://example.org/programme' }],
};

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/about']}>
      <ThemeProvider theme={theme}>
        <AuthContext.Provider
          value={{
            user: null,
            isAuthenticated: false,
            isLoading: false,
            login: vi.fn(),
            logout: vi.fn(),
            checkAuth: vi.fn(),
            needsTwoFactorSetup: () => false,
          }}
        >
          <About />
        </AuthContext.Provider>
      </ThemeProvider>
    </MemoryRouter>,
  );

afterEach(() => {
  __resetOperatorNoticeForTests(null);
});

describe('About page', () => {
  it('has one h1 in main, a back button and the legal links, without a legal text request', () => {
    renderPage();

    const h1 = screen.getByRole('heading', { level: 1, name: 'Über diese App' });
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('main')).toContainElement(h1);
    expect(screen.getByRole('button', { name: 'Zurück' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Rechtliches' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Quellcode von Clavis' })).toBeInTheDocument();
    expect(fetchLegalText).not.toHaveBeenCalled();
  });

  it('shows the notice once, inside the page', () => {
    __resetOperatorNoticeForTests(operatorNotice);
    renderPage();

    const regions = screen.getAllByRole('region', { name: 'Hinweis des Betreibers' });
    expect(regions).toHaveLength(1);
    expect(screen.getByRole('main')).toContainElement(regions[0]);
  });

  it.each([
    ['without a notice', null],
    ['with a notice', operatorNotice],
  ])('has no axe violations %s', async (_label, notice) => {
    __resetOperatorNoticeForTests(notice);
    const { container } = renderPage();

    expect(await axe(container)).toHaveNoViolations();
  });
});
