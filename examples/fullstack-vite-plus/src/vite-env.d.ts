interface ImportMetaEnv {
  readonly DEV: boolean;
  readonly PROD: boolean;
  readonly MODE: string;
  readonly VITE_NORMALIZED_ROUTES?: string;
  readonly VITE_STATIC_DEMO?: string;
  readonly VITE_PULSE_PREFIX?: string;
  readonly VITE_PULSE_BUNDLE?: string;
  readonly VITE_ENABLE_DEVTOOLS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
  readonly hot?: {
    dispose(cb: () => void): void;
  };
}
