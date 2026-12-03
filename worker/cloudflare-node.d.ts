declare module 'cloudflare:node' {
  export function httpServerHandler(options: { port: number }): ExportedHandler;
}
interface ExportedHandler {
  fetch?: (...args: unknown[]) => unknown;
}
