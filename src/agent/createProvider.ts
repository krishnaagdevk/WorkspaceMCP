import { AnthropicProvider } from "./providers/anthropic.js";
import { GeminiProvider } from "./providers/gemini.js";
import { OpenAiCompatibleProvider } from "./providers/openaiCompatible.js";
import type { LlmProvider } from "./types.js";

export type AgentProviderId = "gemini" | "claude" | "openai-compatible" | "kimi";

export const AGENT_SECRET_KEYS: Record<AgentProviderId, string> = {
  gemini: "workspacemcp.agent.geminiKey",
  claude: "workspacemcp.agent.claudeKey",
  "openai-compatible": "workspacemcp.agent.openaiKey",
  kimi: "workspacemcp.agent.kimiKey",
};

export interface CreateProviderConfig {
  provider: AgentProviderId;
  apiKey: string;
  model?: string;
  baseUrl?: string;
}

export function createAgentProvider(config: CreateProviderConfig): LlmProvider {
  switch (config.provider) {
    case "gemini":
      return new GeminiProvider({
        apiKey: config.apiKey,
        model: config.model,
        baseUrl: config.baseUrl || undefined,
      });
    case "claude":
      return new AnthropicProvider({
        apiKey: config.apiKey,
        model: config.model,
        baseUrl: config.baseUrl || undefined,
      });
    case "kimi":
      return new OpenAiCompatibleProvider({
        apiKey: config.apiKey,
        model: config.model || "moonshot-v1-8k",
        baseUrl: config.baseUrl || "https://api.moonshot.cn/v1",
      });
    case "openai-compatible":
    default:
      return new OpenAiCompatibleProvider({
        apiKey: config.apiKey,
        model: config.model,
        baseUrl: config.baseUrl || undefined,
      });
  }
}
