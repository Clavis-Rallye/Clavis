import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetInstallPromptForTests,
  closeInstallHint,
  getInstallState,
  isInstallHintHidden,
  isInstallPromptFailed,
  promptInstall,
  startInstallPromptListener,
} from './installPrompt';

const UA = {
  iphoneSafari:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  macSafari:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  iosChrome:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0 Mobile/15E148 Safari/604.1',
  iosFirefox:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/120.0 Mobile/15E148 Safari/605.1.15',
  iosEdge:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/120.0 Version/17.0 Mobile/15E148 Safari/604.1',
  iosInstagram:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 300.0.0',
  iosFacebook:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/440.0]',
  iosWhatsApp:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1 WhatsApp/23.0',
  androidChrome:
    'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',
  desktopChrome:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
};

interface Device {
  ua: string;
  touchPoints?: number;
  coarse?: boolean;
  displayMode?: string;
  standalone?: boolean;
  uaData?: { mobile: boolean; platform: string };
}

const EXTRA = ['maxTouchPoints', 'standalone', 'userAgentData'];

function useDevice({ ua, touchPoints = 0, coarse = false, displayMode, standalone, uaData }: Device) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);
  const values: Record<string, unknown> = {
    maxTouchPoints: touchPoints,
    standalone,
    userAgentData: uaData,
  };
  for (const name of EXTRA) {
    Object.defineProperty(navigator, name, { value: values[name], configurable: true });
  }
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches:
      query === `(display-mode: ${displayMode})` || (coarse && query === '(any-pointer: coarse)'),
  }));
}

const android: Device = { ua: UA.androidChrome, uaData: { mobile: true, platform: 'Android' } };

function offer(outcome: 'accepted' | 'dismissed' = 'accepted') {
  const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
    prompt: vi.fn(() => Promise.resolve()),
    userChoice: Promise.resolve({ outcome }),
  });
  window.dispatchEvent(event);
  return event;
}

startInstallPromptListener();

beforeEach(() => {
  localStorage.clear();
  __resetInstallPromptForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const name of EXTRA) Reflect.deleteProperty(navigator, name);
});

describe('install state from the device', () => {
  it.each<[string, Device, string]>([
    ['Safari on an iPhone', { ua: UA.iphoneSafari }, 'ios'],
    ['Safari on an iPad that says it is a Mac', { ua: UA.macSafari, touchPoints: 5 }, 'ios'],
    ['Safari on a Mac', { ua: UA.macSafari }, 'none'],
    ['Chrome on iOS', { ua: UA.iosChrome }, 'none'],
    ['Firefox on iOS', { ua: UA.iosFirefox }, 'none'],
    ['Edge on iOS', { ua: UA.iosEdge }, 'none'],
    ['Instagram on iOS', { ua: UA.iosInstagram }, 'none'],
    ['Facebook on iOS', { ua: UA.iosFacebook }, 'none'],
    ['WhatsApp on iOS', { ua: UA.iosWhatsApp }, 'none'],
    ['Chrome on Android before the event', android, 'none'],
    ['Chrome on a desktop', { ua: UA.desktopChrome }, 'none'],
    ['an installed app on iOS', { ua: UA.iphoneSafari, standalone: true }, 'none'],
  ])('%s', (_name, device, expected) => {
    useDevice(device);
    expect(getInstallState()).toBe(expected);
  });

  it.each(['standalone', 'fullscreen', 'minimal-ui'])('is none in display mode %s', (mode) => {
    useDevice({ ...android, displayMode: mode });
    offer();
    expect(getInstallState()).toBe('none');
  });
});

describe('the event of the browser', () => {
  it('is kept and stops the own banner of the browser', () => {
    useDevice(android);
    const event = offer();
    expect(event.defaultPrevented).toBe(true);
    expect(getInstallState()).toBe('prompt');
  });

  it.each<[string, Device, string]>([
    ['an Android tablet', { ua: UA.desktopChrome, uaData: { mobile: false, platform: 'Android' } }, 'prompt'],
    ['a desktop with user agent data', { ua: UA.desktopChrome, uaData: { mobile: false, platform: 'Windows' } }, 'none'],
    ['a phone without user agent data', { ua: UA.androidChrome, coarse: true }, 'prompt'],
    ['a fine pointer only', { ua: UA.androidChrome }, 'none'],
    ['a desktop with a touch screen', { ua: UA.desktopChrome, coarse: true }, 'none'],
  ])('offers by the device: %s', (_name, device, expected) => {
    useDevice(device);
    offer();
    expect(getInstallState()).toBe(expected);
  });

  it('can be used once', async () => {
    useDevice(android);
    const event = offer('dismissed');
    await promptInstall();
    await promptInstall();
    expect(event.prompt).toHaveBeenCalledTimes(1);
    expect(getInstallState()).toBe('none');
  });

  it('brings the offer back when it fires again', async () => {
    useDevice(android);
    offer('dismissed');
    await promptInstall();
    offer();
    expect(getInstallState()).toBe('prompt');
    // The hint on the welcome page stays away for this visit.
    expect(isInstallHintHidden()).toBe(true);
    expect(localStorage.length).toBe(0);
  });

  it('keeps the hint away after an accepted install', async () => {
    useDevice(android);
    offer('accepted');
    await promptInstall();
    __resetInstallPromptForTests();
    expect(isInstallHintHidden()).toBe(true);
  });

  it('is gone after appinstalled', () => {
    useDevice(android);
    offer();
    window.dispatchEvent(new Event('appinstalled'));
    expect(getInstallState()).toBe('none');
    expect(isInstallHintHidden()).toBe(true);
  });
});

describe('the answer of a prompt', () => {
  it('names an accepted dialog', async () => {
    useDevice(android);
    offer('accepted');
    await expect(promptInstall()).resolves.toBe('accepted');
    expect(isInstallPromptFailed()).toBe(false);
  });

  it('names a dismissed dialog, and shows no failure', async () => {
    useDevice(android);
    offer('dismissed');
    await expect(promptInstall()).resolves.toBe('dismissed');
    expect(isInstallPromptFailed()).toBe(false);
  });

  it('names a prompt the browser could not open', async () => {
    useDevice(android);
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: vi.fn(() => Promise.reject(new Error('blocked'))),
      userChoice: Promise.resolve({ outcome: 'dismissed' as const }),
    });
    window.dispatchEvent(event);

    await expect(promptInstall()).resolves.toBe('failed');
    expect(isInstallPromptFailed()).toBe(true);
    // The event is still used once, as after an answer.
    await promptInstall();
    expect(event.prompt).toHaveBeenCalledTimes(1);
    expect(getInstallState()).toBe('none');
  });

  it('shows no failure where no event was kept', async () => {
    useDevice(android);
    await expect(promptInstall()).resolves.toBe('unavailable');
    expect(isInstallPromptFailed()).toBe(false);
  });

  it('shows no failure when only the choice cannot be read', async () => {
    useDevice(android);
    // The dialog opened, so "could not open" would be wrong.
    const userChoice = Promise.reject(new Error('lost'));
    userChoice.catch(() => {});
    window.dispatchEvent(
      Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
        prompt: vi.fn(() => Promise.resolve()),
        userChoice,
      }),
    );

    await expect(promptInstall()).resolves.toBe('dismissed');
    expect(isInstallPromptFailed()).toBe(false);
  });

  it('clears the failure when a new offer arrives', async () => {
    useDevice(android);
    const failing = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: vi.fn(() => Promise.reject(new Error('blocked'))),
      userChoice: Promise.resolve({ outcome: 'dismissed' as const }),
    });
    window.dispatchEvent(failing);
    await promptInstall();
    expect(isInstallPromptFailed()).toBe(true);

    offer();
    expect(isInstallPromptFailed()).toBe(false);
  });

  it('clears the failure when the hint is closed', async () => {
    useDevice(android);
    const failing = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: vi.fn(() => Promise.reject(new Error('blocked'))),
      userChoice: Promise.resolve({ outcome: 'dismissed' as const }),
    });
    window.dispatchEvent(failing);
    await promptInstall();

    closeInstallHint();

    expect(isInstallPromptFailed()).toBe(false);
  });
});

describe('where something is missing or blocked', () => {
  it('does not throw without matchMedia', () => {
    useDevice(android);
    vi.stubGlobal('matchMedia', undefined);
    offer();
    expect(getInstallState()).toBe('prompt');
  });

  it('does not throw with blocked storage', () => {
    const blocked = () => {
      throw new DOMException('blocked', 'SecurityError');
    };
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
    expect(isInstallHintHidden()).toBe(false);
    closeInstallHint();
    expect(isInstallHintHidden()).toBe(true);
  });
});
