/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

/** The version of package.json, set at build time (`vite.config.ts`). */
declare const __APP_VERSION__: string;

// Browser features that the DOM types of TypeScript lack.
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<unknown>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

interface WindowEventMap {
  beforeinstallprompt: BeforeInstallPromptEvent;
}

interface Navigator {
  /** Safari on iOS: true in an app opened from the home screen. */
  readonly standalone?: boolean;
  readonly userAgentData?: { readonly mobile?: boolean; readonly platform?: string };
}
