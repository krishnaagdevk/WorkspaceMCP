import type { ToolProfile } from "../../mcp/toolDefinitions.js";
import type { WizardClientId, WizardClientSpec } from "./wizardState.js";

/** Turns `https://host/mcp` into `https://host/mcp/lite` (keeps any query string). `full` keeps `/mcp`. */
export function profileUrl(baseUrl: string, profile: ToolProfile): string {
  const url = new URL(baseUrl);
  const trimmed = url.pathname.replace(/\/+$/, "").replace(/\/(lite|core|full)$/, "");
  url.pathname = profile === "full" ? trimmed : `${trimmed}/${profile}`;
  return url.toString();
}

const SESSION_KEYWORDS: Record<WizardClientId, RegExp | undefined> = {
  claude: /claude|anthropic/i,
  "gemini-web": /gemini|google/i,
  "gemini-cli": /gemini|google/i,
  chatgpt: /chatgpt|openai|gpt/i,
  grok: /grok|xai/i,
  kimi: /kimi|moonshot/i,
  other: undefined,
};

/** True when a connected MCP session (client name or token label) looks like the client being set up. */
export function sessionMatchesClient(
  clientId: WizardClientId,
  session: { clientName?: string; tokenName?: string },
): boolean {
  const re = SESSION_KEYWORDS[clientId];
  if (!re) {
    return true;
  }
  return re.test(session.clientName ?? "") || re.test(session.tokenName ?? "");
}

/** Clients that sign in through the browser OAuth page, which asks you to paste the WorkspaceMCP token. */
export function usesOAuthSignIn(spec: WizardClientSpec): boolean {
  return spec.supportsOAuth && spec.defaultReachability === "public";
}

/** Clients that cannot send headers, so they need a personal URL token embedded in the address. */
export function usesUrlToken(spec: WizardClientSpec): boolean {
  return !spec.supportsOAuth && spec.defaultReachability === "public";
}

export function formatWizardSteps(spec: WizardClientSpec, endpoint: string): string {
  const steps = spec.steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
  return `${steps}\n\nAddress: ${endpoint}`;
}
