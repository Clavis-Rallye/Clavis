import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import theme from '../theme';
import i18n from '../i18n';
import deCommon from '../i18n/locales/de/common.json';
import enCommon from '../i18n/locales/en/common.json';
import AboutContent from './AboutContent';
import packageJson from '../../package.json';
import {
  __resetOperatorNoticeForTests,
  type OperatorNotice as OperatorNoticeData,
} from '../config/operatorNotice';
import {
  __resetInstallPromptForTests,
  closeInstallHint,
  startInstallPromptListener,
} from '../utils/installPrompt';

startInstallPromptListener();

const operatorNotice: OperatorNoticeData = {
  version: 1,
  logos: [{ src: 'programme.svg', alt: { de: 'Logo des Programms' }, height: 96 }],
  text: { de: 'Dieses Angebot wird gefoerdert.' },
  links: [{ label: 'example.org/programme', url: 'https://example.org/programme' }],
};

const SOURCE_URL = 'https://github.com/Clavis-Rallye/Clavis';

const renderContent = () =>
  render(
    <ThemeProvider theme={theme}>
      <AboutContent />
    </ThemeProvider>,
  );

function expectOrigin() {
  expect(screen.getByRole('heading', { level: 2, name: 'Die Software' })).toBeInTheDocument();
  expect(screen.getByText('Diese App basiert auf Clavis.')).toBeInTheDocument();
  expect(screen.getByText('Clavis ist kostenlos, und der Quellcode ist öffentlich. Der Verkauf ist nicht erlaubt. Lizenz: Clavis Noncommercial License 1.0.')).toBeInTheDocument();
  expect(screen.getByText(deCommon.about.credits)).toBeInTheDocument();
  const source = screen.getByRole('link', { name: 'Quellcode von Clavis' });
  expect(source).toHaveAttribute('href', SOURCE_URL);
  expect(source).toHaveAttribute('target', '_blank');
  expect(source).toHaveAttribute('rel', 'noopener noreferrer');
}

afterEach(() => {
  __resetOperatorNoticeForTests(null);
  __resetInstallPromptForTests();
  localStorage.clear();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'userAgentData');
});

describe('AboutContent', () => {
  it('shows the origin of the software without a notice', () => {
    renderContent();
    expectOrigin();
    expect(screen.queryByRole('region')).toBeNull();
    expect(screen.getAllByRole('heading')).toHaveLength(1);
  });

  it('shows the version of the package', () => {
    renderContent();
    expect(screen.getByText(`Version ${packageJson.version}`)).toBeInTheDocument();
  });

  it('shows the notice first, with logo height and text and links in reading size', () => {
    __resetOperatorNoticeForTests(operatorNotice);
    renderContent();

    const headings = screen.getAllByRole('heading', { level: 2 });
    expect(headings.map((h) => h.textContent)).toEqual(['Hinweis des Betreibers', 'Die Software']);
    const region = screen.getByRole('region', { name: 'Hinweis des Betreibers' });
    expect(within(region).getByRole('img').style.height).toBe('96px');
    expect(within(region).getByText('Dieses Angebot wird gefoerdert.')).toHaveClass(
      'MuiTypography-body1',
    );
    expect(within(region).getByRole('link')).toHaveClass('MuiTypography-body1');
    expectOrigin();
  });

  it('adds a notice that arrives late', () => {
    renderContent();
    expect(screen.queryByRole('region')).toBeNull();

    act(() => __resetOperatorNoticeForTests(operatorNotice));

    expect(screen.getByRole('region', { name: 'Hinweis des Betreibers' })).toBeInTheDocument();
    expectOrigin();
  });

  it('speaks English and marks the German names', async () => {
    await act(async () => {
      await i18n.changeLanguage('en');
    });
    const { container } = renderContent();

    expect(screen.getByRole('heading', { name: 'The software' })).toBeInTheDocument();
    expect(screen.getByText('This app is built on Clavis.')).toBeInTheDocument();
    expect(screen.getByText('Clavis is free of charge, and the source code is public. Selling it is not permitted. Licence: Clavis Noncommercial License 1.0.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Source code of Clavis' })).toHaveAttribute(
      'href',
      SOURCE_URL,
    );
    // The tags mark the German names and do not show as text.
    expect(container).toHaveTextContent(enCommon.about.credits.replace(/<\/?de>/g, ''));
    // The German names the English text marks, read from the locale files:
    // the English segments carry lang="de", and each one also stands in the
    // German credits, so both languages name the same office and house.
    const germanNames = [...enCommon.about.credits.matchAll(/<de>(.*?)<\/de>/g)].map(
      (match) => match[1],
    );
    // The office and the house.
    expect(germanNames).toHaveLength(2);
    for (const name of germanNames) {
      expect(deCommon.about.credits).toContain(name);
    }
    const german = Array.from(container.querySelectorAll('[lang="de"]')).map((e) => e.textContent);
    expect(german).toEqual(germanNames);
  });

  it('offers the dialog of the browser, also after the hint was closed', () => {
    Object.defineProperty(navigator, 'userAgentData', {
      value: { mobile: true, platform: 'Android' },
      configurable: true,
    });
    window.dispatchEvent(new Event('beforeinstallprompt', { cancelable: true }));
    closeInstallHint();
    renderContent();

    expect(screen.getByRole('heading', { level: 2, name: 'Startbildschirm' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Installieren' })).toBeInTheDocument();
    expectOrigin();
  });

  it('says when the browser could not open its dialog', async () => {
    Object.defineProperty(navigator, 'userAgentData', {
      value: { mobile: true, platform: 'Android' },
      configurable: true,
    });
    const prompt = vi.fn(() => Promise.reject(new Error('blocked')));
    window.dispatchEvent(
      Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
        prompt,
        userChoice: Promise.resolve({ outcome: 'dismissed' as const }),
      }),
    );
    const { container } = renderContent();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Installieren' }));
    });

    expect(prompt).toHaveBeenCalledTimes(1);
    // The section stays and says why, without the button that cannot work.
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Der Browser konnte den Installationsdialog nicht öffnen. Du kannst die App über das Browser-Menü hinzufügen.',
    );
    expect(screen.queryByRole('button', { name: 'Installieren' })).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: 'Startbildschirm' })).toBeInTheDocument();
    expect(container).toHaveTextContent('Clavis ist kostenlos, und der Quellcode ist öffentlich. Der Verkauf ist nicht erlaubt. Lizenz: Clavis Noncommercial License 1.0.');
  });

  it('shows the two steps in Safari, in English too', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    );
    await act(async () => {
      await i18n.changeLanguage('en');
    });
    renderContent();

    expect(screen.getByRole('heading', { name: 'Home screen' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('has no offer where there is no way to install', () => {
    renderContent();
    expect(screen.queryByRole('heading', { name: 'Startbildschirm' })).toBeNull();
  });
});
