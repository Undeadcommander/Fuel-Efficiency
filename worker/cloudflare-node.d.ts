declare module 'cloudflare:node' {
  export function httpServerHandler(options: { port: number }): ExportedHandler;
}
interface R2ObjectBodyLike {
  arrayBuffer(): Promise<ArrayBuffer>;
  customMetadata?: Record<string, string>;
}
interface R2BucketLike {
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(key: string, value: ArrayBuffer | Uint8Array | string, options?: { customMetadata?: Record<string, string> }): Promise<unknown>;
}
interface KvNamespaceLike {
  get(key: string, type: 'arrayBuffer'): Promise<ArrayBuffer | null>;
  put(key: string, value: ArrayBuffer | Uint8Array | string, options?: { expirationTtl?: number }): Promise<void>;
}
interface WorkerEnv {
  CONTROLS_BUCKET?: R2BucketLike;
  CACHE_BUCKET?: R2BucketLike;
  VEHICLE_CACHE?: KvNamespaceLike;
  USER_DB?: import('../server/lib/userDb').D1Like;
  VEHICLE_CATALOG_URL?: string;
  CONTROL_TILES_URL?: string;
  /** Secret: Cloudflare Pages deploy hook URL (starts a production build of `main`). */
  PAGES_DEPLOY_HOOK_URL?: string;
  [key: string]: unknown;
}
interface ExportedHandler {
  fetch?: (request: Request, env: WorkerEnv, ctx: unknown) => Promise<Response> | Response;
}
declare module 'cloudflare:workers' {
  /** Keeps the current request's context alive until `promise` settles. */
  export function waitUntil(promise: Promise<unknown>): void;
}
