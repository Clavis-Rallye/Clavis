import { act, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { axe } from 'vitest-axe';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import theme from '../theme';
import i18n from '../i18n';
import InstallHint from './InstallHint';
import {
  __resetInstallPromptForTests,
  startInstallPromptListener,
} from '../utils/installPrompt';

startInstallPromptListener();

const renderHint = () =>
  render(
    <ThemeProvider theme={theme}>
      <InstallHint />
    </ThemeProvider>,
  );

const useAndroid = () => {
  Object.defineProperty(navigator, 'userAgentData', {
    value: { mobile: true, platform: 'Android' },
    configurable: true,
  });
  const prompt = vi.fn(() => Promise.resolve());
  window.dispatchEvent(
    Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt,
      userChoice: Promise.resolve({ outcome: 'accepted' as const }),
    }),
  );
  return prompt;
};

// The dialog of this browser never opens.
const useAndroidBlocked = () => {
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
  return prompt;
};

// The dialog opens and the person dismisses it.
const useAndroidDismissed = () => {
  Object.defineProperty(navigator, 'userAgentData', {
    value: { mobile: true, platform: 'Android' },
    configurable: true,
  });
  const prompt = vi.fn(() => Promise.resolve());
  window.dispatchEvent(
    Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt,
      userChoice: Promise.resolve({ outcome: 'dismissed' as const }),
    }),
  );
  return prompt;
};

const useIphone = () =>
  vi
    .spyOn(navigator, 'userAgent', 'get')
    .mockReturnValue(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    );

const texts = {
  de: {
    lead: 'Leg Clavis auf deinen Startbildschirm. Dann findest du die App schnell wieder.',
    button: 'Installieren',
    steps: ['Tippe auf das Teilen-Symbol.', 'Wähle ‚Zum Home-Bildschirm‘.'],
    close: 'Hinweis schließen',
    failed:
      'Der Browser konnte den Installationsdialog nicht öffnen. Du kannst die App über das Browser-Menü hinzufügen.',
  },
  en: {
    lead: 'Put Clavis on your home screen. Then you can find the app again quickly.',
    button: 'Install',
    steps: ['Tap the share button.', "Choose 'Add to Home Screen'."],
    close: 'Close hint',
    failed: 'The browser could not open its install dialog. You can add the app from the browser menu.',
  },
};

beforeEach(() => {
  localStorage.clear();
  __resetInstallPromptForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'userAgentData');
});

describe('InstallHint', () => {
  it('shows nothing where there is no way to install', () => {
    const { container } = renderHint();
    expect(container).toBeEmptyDOMElement();
  });

  describe.each(['de', 'en'] as const)('in %s', (language) => {
    const text = texts[language];
    beforeEach(async () => {
      await act(async () => {
        await i18n.changeLanguage(language);
      });
    });

    it('offers the dialog of the browser', async () => {
      const prompt = useAndroid();
      const { container } = renderHint();
      expect(screen.getByText(text.lead)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: text.close })).toBeInTheDocument();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.body).toHaveFocus();
      expect(await axe(container)).toHaveNoViolations();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: text.button }));
      });
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(container).toBeEmptyDOMElement();
    });

    it('says that the browser could not open its dialog', async () => {
      const prompt = useAndroidBlocked();
      const { container } = renderHint();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: text.button }));
      });

      expect(prompt).toHaveBeenCalledTimes(1);
      // The card stays and says why, without the button that cannot work.
      expect(await screen.findByRole('status')).toHaveTextContent(text.failed);
      expect(screen.queryByRole('button', { name: text.button })).toBeNull();
      expect(container).not.toBeEmptyDOMElement();
      expect(await axe(container)).toHaveNoViolations();
    });

    it('shows no message when the person dismisses the dialog', async () => {
      useAndroidDismissed();
      const { container } = renderHint();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: text.button }));
      });

      expect(container).toBeEmptyDOMElement();
    });

    it('explains the two steps in Safari', async () => {
      useIphone();
      const { container } = renderHint();
      expect(screen.getByText(text.lead)).toBeInTheDocument();
      expect(screen.getAllByRole('listitem').map((li) => li.textContent?.trim())).toEqual(
        text.steps,
      );
      expect(screen.getByTestId('IosShareIcon')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: text.button })).toBeNull();
      expect(await axe(container)).toHaveNoViolations();
    });
  });

  it('goes away with the close button', () => {
    useIphone();
    const { container } = renderHint();
    fireEvent.click(screen.getByRole('button', { name: 'Hinweis schließen' }));
    expect(container).toBeEmptyDOMElement();
  });
});
