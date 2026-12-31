// Ambient type definitions for SSH Remote Studio's zero-build vanilla JS
// renderer. Used strictly by `tsc --noEmit` alongside JSDoc annotations.

interface TauriInternals {
  invoke(command: string, args?: Record<string, any>): Promise<any>;
  transformCallback(callback: (payload: any) => void): number;
  unregisterCallback(id: number): void;
}

interface TauriEventPluginInternals {
  unregisterListener(event: string, eventId: number): void;
}

interface SrsErrorEnvelope {
  code?: string | null;
  message?: string;
  [key: string]: any;
}

interface SrsReconnectState {
  state: 'waiting' | 'connecting' | 'failed' | null;
  attempt?: number;
  delayMs?: number;
  nextRetryAt?: number;
  lastError?: { code?: string; message?: string };
}

interface SrsSessionState {
  state: 'connected' | 'connecting' | 'disconnected' | 'error' | string;
  reconnect?: SrsReconnectState | null;
}

interface SrsApi {
  connections: {
    list(): Promise<any[]>;
    save(input: Record<string, any>): Promise<any>;
    delete(id: string): Promise<boolean>;
    setRestoreForwards(id: string, enabled: boolean): Promise<boolean>;
  };
  sshconfig: {
    preview(): Promise<any>;
    import(names: string[]): Promise<any[]>;
  };
  session: {
    connect(configOrId: string | Record<string, any>): Promise<string>;
    disconnect(id: string): Promise<void>;
    reconnect(id: string): Promise<string>;
    status(): Promise<Array<{ id: string; state: string }>>;
  };
  hostkey: {
    reset(host: string, port: number): Promise<boolean>;
  };
  ai: {
    saveProvider(input: Record<string, any>): Promise<Record<string, any>>;
    setHostPolicy(hostId: string, policy: string): Promise<string>;
    checkCommandRisk(command: string): Promise<{ level: string; reasons: string[] }>;
    generateForward(input: Record<string, any>): Promise<{
      type: 'local' | 'remote' | 'dynamic';
      bindHost: string;
      bindPort: number;
      destHost?: string | null;
      destPort?: number | null;
      label: string;
    }>;
    deleteProvider(providerId: string): Promise<boolean>;
    testProvider(providerId: string): Promise<{ ok: boolean; latencyMs: number; modelCount?: number | null }>;
    previewRedact(input: Record<string, any>): Promise<{ redactedCount: number; text: string }>;
    cancel(requestId: string): Promise<boolean>;
    diagnose(request: Record<string, any>, onEvent: (evt: any) => void): Promise<{ requestId: string; channel: any; cancel(): Promise<boolean> }>;
  };
  fs: Record<string, any>;
  transfer: Record<string, any>;
  exec(id: string, command: string, opts?: Record<string, any>): Promise<any>;
  terminal: Record<string, any>;
  localTerminal: Record<string, any>;
  forward: Record<string, any>;
  settings: {
    get(key: string, fallback?: any): Promise<any>;
    set(key: string, value: any): Promise<void>;
  };
  dialog: Record<string, any>;
  app: {
    info(): Promise<Record<string, any>>;
    rebuildMenu(): Promise<void>;
  };
  window: {
    setMini(mini: boolean, pinned: boolean): Promise<{ mini: boolean; pinned: boolean }>;
    state(): Promise<{ mini: boolean; pinned: boolean }>;
  };
  on(event: string, handler: (payload: any) => void): () => void;
}

interface SrsMarkdownApi {
  render(text: string, opts?: Record<string, any>): string;
  [key: string]: any;
}

interface Window {
  __TAURI_INTERNALS__?: TauriInternals;
  __TAURI_EVENT_PLUGIN_INTERNALS__?: TauriEventPluginInternals;
  api: SrsApi;
  App: Record<string, any>;
  AppMarkdown?: SrsMarkdownApi;
  AppContract?: Record<string, any>;
  RemotePath?: Record<string, any>;
  mermaid?: Record<string, any>;
  Terminal?: any;
  FitAddon?: any;
  getLang?: () => string;
  setLang?: (lang: string) => void;
  applyI18n?: (root?: ParentNode) => void;
}

// Pragmatic DOM relaxations for classic vanilla JS files checked via checkJs.
interface EventTarget {
  closest?(selector: string): Element | null;
}

interface Element {
  dataset: DOMStringMap;
  title: string;
  placeholder: string;
  focus?(options?: FocusOptions): void;
}

declare var App: Record<string, any>;
declare var api: SrsApi;
declare var AppMarkdown: SrsMarkdownApi;
declare var RemotePath: Record<string, any>;
declare function getLang(): string;
declare function setLang(lang: string): void;
declare function applyI18n(root?: ParentNode): void;
declare function t(key: string, params?: Record<string, any>): string;
declare function hasText(key: string): boolean;
declare function el(tag: string, attrs?: Record<string, any>, ...children: any[]): HTMLElement;
declare function icon(name: string, cls?: string): SVGSVGElement;
declare function fmtBytes(n: number): string;
declare function fmtRate(n: number): string;
declare function fmtTime(ms: number): string;
