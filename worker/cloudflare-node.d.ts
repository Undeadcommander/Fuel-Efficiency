declare module 'cloudflare:node' {
  export function httpServerHandler(options: { port: number }): ExportedHandler;
}
interface ExportedHandler {
  fetch?: (...args: unknown[]) => unknown;
}
declare module 'cloudflare:workers' {
  /** Keeps the current request's context alive until `promise` settles. */
  export function waitUntil(promise: Promise<unknown>): void;
}
