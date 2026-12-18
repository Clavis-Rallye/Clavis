import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useInstallHint } from './useInstallHint';
import {
  __resetInstallPromptForTests,
  startInstallPromptListener,
  type InstallPromptResult,
} from '../utils/installPrompt';

startInstallPromptListener();

const offer = () =>
  act(() => {
    window.dispatchEvent(
      Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
        prompt: () => Promise.resolve(),
        userChoice: Promise.resolve({ outcome: 'dismissed' as const }),
      }),
    );
  });

// A browser whose dialog does not open at all.
const offerBlocked = () =>
  act(() => {
    window.dispatchEvent(
      Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
        prompt: () => Promise.reject(new Error('blocked')),
        userChoice: Promise.resolve({ outcome: 'dismissed' as const }),
      }),
    );
  });

beforeEach(() => {
  localStorage.clear();
  __resetInstallPromptForTests();
  Object.defineProperty(navigator, 'userAgentData', {
    value: { mobile: true, platform: 'Android' },
    configurable: true,
  });
});

afterEach(() => {
  Reflect.deleteProperty(navigator, 'userAgentData');
});

describe('useInstallHint', () => {
  it('sees an event that fired before the first render', () => {
    offer();
    const { result } = renderHook(() => useInstallHint());
    expect(result.current.state).toBe('prompt');
    expect(result.current.hintState).toBe('prompt');
  });

  it('follows an event that fires later', () => {
    const { result } = renderHook(() => useInstallHint());
    expect(result.current.state).toBe('none');
    offer();
    expect(result.current.state).toBe('prompt');
  });

  it('closes the hint only, and keeps it closed after a reload', async () => {
    offer();
    const { result } = renderHook(() => useInstallHint());
    act(() => result.current.closeHint());
    expect(result.current.hintState).toBe('none');
    expect(result.current.state).toBe('prompt');

    // A fresh module is what a reload of the page gives.
    vi.resetModules();
    const reloaded = await import('../utils/installPrompt');
    expect(reloaded.isInstallHintHidden()).toBe(true);
  });

  it('has no offer left after the dialog of the browser', async () => {
    offer();
    const { result } = renderHook(() => useInstallHint());
    await act(() => result.current.install());
    expect(result.current.state).toBe('none');
  });

  it('says that a dismissed dialog is no failure', async () => {
    offer();
    const { result } = renderHook(() => useInstallHint());
    let answer: InstallPromptResult | undefined;
    await act(async () => {
      answer = await result.current.install();
    });
    expect(answer).toBe('dismissed');
    expect(result.current.failed).toBe(false);
  });

  it('says that the browser could not open its dialog', async () => {
    offerBlocked();
    const { result } = renderHook(() => useInstallHint());
    let answer: InstallPromptResult | undefined;
    await act(async () => {
      answer = await result.current.install();
    });
    expect(answer).toBe('failed');
    expect(result.current.state).toBe('none');
    expect(result.current.failed).toBe(true);
  });

  it('takes the failure away with the next offer', async () => {
    offerBlocked();
    const { result } = renderHook(() => useInstallHint());
    await act(() => result.current.install());
    expect(result.current.failed).toBe(true);

    offer();

    expect(result.current.failed).toBe(false);
  });
});
