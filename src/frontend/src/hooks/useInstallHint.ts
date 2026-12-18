import { useSyncExternalStore } from 'react';
import {
  closeInstallHint,
  getInstallState,
  isInstallHintHidden,
  isInstallPromptFailed,
  promptInstall,
  subscribeInstall,
  type InstallState,
} from '../utils/installPrompt';

/**
 * `state` is what the app can offer now. `hintState` is the same for the hint
 * on the welcome page, which the person can close. `failed` says the browser
 * could not open its dialog, until the next try, so a surface can say so.
 */
export function useInstallHint() {
  const state = useSyncExternalStore(subscribeInstall, getInstallState);
  const hidden = useSyncExternalStore(subscribeInstall, isInstallHintHidden);
  const failed = useSyncExternalStore(subscribeInstall, isInstallPromptFailed);
  const hintState: InstallState = hidden ? 'none' : state;
  return {
    state,
    hintState,
    failed,
    install: promptInstall,
    closeHint: closeInstallHint,
  };
}
