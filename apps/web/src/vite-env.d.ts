/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  /** 'true' liga o MSW e roda o front sem backend nem banco. */
  readonly VITE_MOCK?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** Identificador do build, o mesmo de `/version.json` (vite.config.ts); 'dev' em desenvolvimento. */
declare const __APP_BUILD__: string;
