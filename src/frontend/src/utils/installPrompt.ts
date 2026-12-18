/**
 * Whether this app can be put on the home screen, and how. `prompt` means the
 * browser handed over its own dialog, `ios` means Safari on an iPhone or iPad,
 * where the person does it by hand.
 */
export type InstallState = 'prompt' | 'ios' | 'none';

const CLOSED_KEY = 'clavis_install_hint_closed';

let keptEvent: BeforeInstallPromptEvent | null = null;
// Also holds where the storage is blocked, and after a cancelled dialog.
let hintHidden = false;
// True after a prompt the browser could not open, so the interface can say so.
// A new offer or a closed hint clears it.
let promptFailed = false;
let started = false;
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

/**
 * The browser can fire its event before React renders, so `main.tsx` calls
 * this first.
 */
export function startInstallPromptListener(): void {
  if (started) return;
  started = true;
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    keptEvent = event;
    // A fresh offer answers the question the failed prompt left open.
    promptFailed = false;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    keptEvent = null;
    closeInstallHint();
  });
}

export function subscribeInstall(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const matches = (query: string): boolean => window.matchMedia?.(query)?.matches === true;

const isInstalled = (): boolean =>
  navigator.standalone === true ||
  ['standalone', 'fullscreen', 'minimal-ui'].some((mode) => matches(`(display-mode: ${mode})`));

// An iPad reports itself as a Mac, but no Mac has touch points.
const isIos = (): boolean =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

function isPhoneOrTablet(): boolean {
  const data = navigator.userAgentData;
  // An Android tablet says it is not mobile, so its platform counts too.
  if (data && typeof data.mobile === 'boolean') return data.mobile || data.platform === 'Android';
  return (isIos() || /Android/.test(navigator.userAgent)) && matches('(any-pointer: coarse)');
}

// Other browsers and in-app browsers on iOS name themselves before or after
// the parts that Safari sends, and they may lack the menu entry.
const isIosSafari = (): boolean =>
  isIos() &&
  /Version\/[\d.]+ (Mobile\/\S+ )?Safari\/[\d.]+$/.test(navigator.userAgent) &&
  !/CriOS|FxiOS|EdgiOS|OPiOS|OPT\//.test(navigator.userAgent);

export function getInstallState(): InstallState {
  if (isInstalled()) return 'none';
  // A desktop browser fires the event too, and gets no offer.
  if (keptEvent) return isPhoneOrTablet() ? 'prompt' : 'none';
  return isIosSafari() ? 'ios' : 'none';
}

/** Whether the hint on the welcome page stays away. */
export function isInstallHintHidden(): boolean {
  if (hintHidden) return true;
  try {
    return localStorage.getItem(CLOSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function closeInstallHint(): void {
  hintHidden = true;
  // A closed hint says the question is answered, also the failed one.
  promptFailed = false;
  try {
    localStorage.setItem(CLOSED_KEY, '1');
  } catch {
    // Blocked storage: the hint stays away until the next load.
  }
  notify();
}

/** What asking the browser for its install dialog ended in. */
export type InstallPromptResult = 'accepted' | 'dismissed' | 'failed' | 'unavailable';

/** True after a prompt the browser could not open, until the next try. */
export function isInstallPromptFailed(): boolean {
  return promptFailed;
}

/**
 * Opens the dialog of the browser. Call it straight from a click. The answer
 * says what happened: `accepted` and `dismissed` name the person's choice in
 * the dialog, `failed` says the browser could not open it, and `unavailable`
 * says there was no offer to open.
 */
export async function promptInstall(): Promise<InstallPromptResult> {
  const event = keptEvent;
  // A second click lands here while the first dialog is open: nothing failed.
  if (!event) return 'unavailable';
  // The browser allows one use per event.
  keptEvent = null;
  try {
    const shown = event.prompt();
    notify();
    await shown;
  } catch {
    // The dialog did not open. The event still counts as used once.
    promptFailed = true;
    hintHidden = true;
    notify();
    return 'failed';
  }
  promptFailed = false;
  // The dialog was open, so a choice that cannot be read counts as a dismissal.
  const outcome = await event.userChoice.then(
    (choice) => choice.outcome,
    () => 'dismissed' as const,
  );
  if (outcome === 'accepted') {
    closeInstallHint();
    return 'accepted';
  }
  hintHidden = true;
  notify();
  return 'dismissed';
}

export function __resetInstallPromptForTests(): void {
  keptEvent = null;
  hintHidden = false;
  promptFailed = false;
  notify();
}
