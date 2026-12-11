import type { PublicTunnelProvider } from "./types.js";

/**
 * Public tunnel providers to try, best first. The configured provider leads; the other one is the
 * fallback. ngrok is only usable with an authtoken, so it is skipped without one.
 */
export function buildProviderOrder(
  configured: PublicTunnelProvider,
  hasNgrokToken: boolean,
): PublicTunnelProvider[] {
  const order: PublicTunnelProvider[] =
    configured === "cloudflare" ? ["cloudflare", "ngrok"] : ["ngrok", "cloudflare"];
  return order.filter((p) => p !== "ngrok" || hasNgrokToken);
}
