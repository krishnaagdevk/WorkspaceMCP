import type { ToolProfile } from "../../mcp/toolDefinitions.js";

export type WizardClientId =
  | "claude"
  | "gemini-web"
  | "gemini-cli"
  | "chatgpt"
  | "grok"
  | "kimi"
  | "other";

export type WizardReachability = "public" | "local";
export type WizardAuthMethod = "oauth" | "url-token" | "bearer-header";
export type WizardStep = "client" | "reachability" | "auth" | "instructions" | "verify" | "done";

export interface WizardClientSpec {
  id: WizardClientId;
  label: string;
  defaultReachability: WizardReachability;
  defaultProfile: ToolProfile;
  supportsOAuth: boolean;
  steps: string[];
}

export const WIZARD_CLIENTS: Record<WizardClientId, WizardClientSpec> = {
  claude: {
    id: "claude",
    label: "Claude.ai",
    defaultReachability: "public",
    defaultProfile: "core",
    supportsOAuth: true,
    steps: [
      "Open Claude.ai -> Settings -> Connectors -> Add custom connector.",
      "Paste the WorkspaceMCP server address below.",
      "Complete sign-in when prompted, then start a chat.",
    ],
  },
  "gemini-web": {
    id: "gemini-web",
    label: "Gemini Web",
    defaultReachability: "public",
    defaultProfile: "lite",
    supportsOAuth: true,
    steps: [
      "Open Gemini Web connector / MCP settings.",
      "Paste the /mcp/lite address below and approve OAuth sign-in.",
      "Open a chat or Gem and call start_session.",
    ],
  },
  "gemini-cli": {
    id: "gemini-cli",
    label: "Gemini CLI",
    defaultReachability: "local",
    defaultProfile: "lite",
    supportsOAuth: false,
    steps: [
      "Copy the local MCP configuration snippet below into ~/.gemini/settings.json.",
      "Restart Gemini CLI or reload MCP servers.",
      "Run a prompt so Gemini CLI sends initialize / tools/list.",
    ],
  },
  chatgpt: {
    id: "chatgpt",
    label: "ChatGPT",
    defaultReachability: "public",
    defaultProfile: "core",
    supportsOAuth: true,
    steps: [
      "Open ChatGPT -> Settings -> Connectors -> Create custom connector.",
      "Paste the WorkspaceMCP /mcp/core address below.",
      "Finish OAuth sign-in and start a new chat.",
    ],
  },
  grok: {
    id: "grok",
    label: "Grok",
    defaultReachability: "public",
    defaultProfile: "lite",
    supportsOAuth: false,
    steps: [
      "Open Grok MCP / connector settings.",
      "Reveal and copy your personal URL (keep it private).",
      "Paste the URL into Grok and send a test message.",
    ],
  },
  kimi: {
    id: "kimi",
    label: "Kimi",
    defaultReachability: "public",
    defaultProfile: "lite",
    supportsOAuth: false,
    steps: [
      "Open Kimi connector / MCP settings (or Kimi CLI config for local).",
      "Reveal and copy your personal /mcp/lite URL.",
      "Save the connector and send a test prompt.",
    ],
  },
  other: {
    id: "other",
    label: "Other",
    defaultReachability: "local",
    defaultProfile: "core",
    supportsOAuth: true,
    steps: [
      "Copy the MCP endpoint URL and bearer token (or OAuth URL) below.",
      "Add it to your MCP client configuration.",
      "Connect with your client so it sends initialize or tools/list.",
    ],
  },
};

export interface WizardState {
  step: WizardStep;
  clientId: WizardClientId;
  reachability: WizardReachability;
  authMethod: WizardAuthMethod;
  tokenRevealed: boolean;
  verifyStatus: "idle" | "waiting" | "connected" | "timeout";
  connectedToolCount?: number;
}

export function createInitialWizardState(clientId: WizardClientId = "claude"): WizardState {
  const spec = WIZARD_CLIENTS[clientId];
  return {
    step: "client",
    clientId,
    reachability: spec.defaultReachability,
    authMethod: spec.supportsOAuth ? "oauth" : "url-token",
    tokenRevealed: false,
    verifyStatus: "idle",
  };
}

export function selectWizardClient(state: WizardState, clientId: WizardClientId): WizardState {
  const spec = WIZARD_CLIENTS[clientId];
  return {
    ...state,
    clientId,
    reachability: spec.defaultReachability,
    authMethod: spec.supportsOAuth ? "oauth" : "url-token",
    tokenRevealed: false,
    step: "reachability",
  };
}

export function advanceWizardStep(state: WizardState, nextStep: WizardStep): WizardState {
  return {
    ...state,
    step: nextStep,
    ...(nextStep === "verify" ? { verifyStatus: "waiting" as const } : {}),
  };
}

export function markWizardVerified(state: WizardState, toolCount: number): WizardState {
  if (toolCount <= 0) {
    return state;
  }
  return {
    ...state,
    step: "done",
    verifyStatus: "connected",
    connectedToolCount: toolCount,
  };
}

export function markWizardTimedOut(state: WizardState): WizardState {
  return {
    ...state,
    verifyStatus: "timeout",
  };
}
