import type { AppRecord } from "./apps.js";

/** Route info used by the proxy server to map hostnames to ports. */
export interface RouteInfo {
  hostname: string;
  port: number;
  appId?: string;
  runId?: string;
  /**
   * Public Tailscale Serve/Funnel URL for this route, when one is active
   * (e.g. "https://my-device.tail1234.ts.net"). Requests whose Host header
   * matches this URL's hostname are routed to the same upstream.
   */
  tailscaleUrl?: string;
}

export interface ProxyServerOptions {
  /** Called on each request to get the current route table. */
  getRoutes: () => RouteInfo[];
  /** The port the proxy is listening on (used to build correct URLs). */
  proxyPort: number;
  /** TLD suffix used for hostnames (default: "localhost"). */
  tld?: string;
  /** All TLD suffixes used for hostnames. The first one is used for examples. */
  tlds?: string[];
  /**
   * When true, only exact hostname matches are used. Unregistered subdomain
   * prefixes return 404 instead of falling back to the base service.
   * Defaults to true.
   */
  strict?: boolean;
  /** Optional error logger; defaults to console.error. */
  onError?: (message: string) => void;
  /** Current persisted app history for the local dashboard. */
  getApps?: () => AppRecord[];
  /** True when the unprivileged launcher is ready to accept actions. */
  isLauncherOnline?: () => boolean;
  /** Dispatches a validated dashboard action to the unprivileged launcher. */
  onDashboardAction?: (
    action: "run" | "delete" | "stop-delete",
    appId: string
  ) => Promise<{ ok: boolean; message: string }>;
  /** Per-proxy CSRF token embedded only in the local dashboard. */
  dashboardToken?: string;
  /** When provided, enables HTTP/2 over TLS (HTTPS). */
  tls?: {
    cert: Buffer;
    key: Buffer;
    /** CA certificate to include in the chain so clients can verify the leaf. */
    ca?: Buffer;
    /** SNI callback for per-hostname certificate selection. */
    SNICallback?: (
      servername: string,
      cb: (err: Error | null, ctx?: import("node:tls").SecureContext) => void
    ) => void;
  };
}
