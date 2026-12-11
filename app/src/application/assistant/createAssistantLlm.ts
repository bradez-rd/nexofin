import { env } from '../../config/env.js';
import { createLlmClient } from '../../infrastructure/ai/LlmClient.js';
import { createChatGptReaClient } from '../../infrastructure/ai/ChatGptReaClient.js';
import { AssistantLlm } from './AssistantLlm.js';
import { ChatGptReaProvider } from './ChatGptReaProvider.js';
import { ClaudeProvider } from './ClaudeAssistant.js';
import { GeminiHttpClient, GeminiProvider } from './GeminiProvider.js';

/**
 * Elige el proveedor de IA según la configuración:
 * LLM_PROVIDER = auto | chatgpt_rea | gemini | claude | reglas.
 * En "auto": usa ChatGPT-REA si está configurado CHATGPT_REA_URL (por defecto https://chatgpt.bradezrd.com),
 * si no Gemini si hay GEMINI_API_KEY, si no Claude si hay ANTHROPIC_API_KEY, si no el motor de reglas local.
 */
export function createAssistantLlm(): AssistantLlm | null {
  const choice = env.LLM_PROVIDER;
  if (choice === 'reglas') return null;
  if (choice === 'chatgpt_rea' || (choice === 'auto' && env.CHATGPT_REA_URL)) {
    const rea = createChatGptReaClient();
    if (rea) return new ChatGptReaProvider(rea);
    if (choice === 'chatgpt_rea') return null;
  }
  if ((choice === 'gemini' || choice === 'auto') && env.GEMINI_API_KEY) {
    return new GeminiProvider(new GeminiHttpClient(env.GEMINI_API_KEY));
  }
  if (choice === 'gemini') return null;
  const claude = createLlmClient();
  return claude ? new ClaudeProvider(claude) : null;
}
