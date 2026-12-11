import { env } from '../../config/env.js';

export interface ChatMessage {
  role: 'system' | 'developer' | 'user' | 'assistant';
  content: string;
}

export interface ChatCompletionOptions {
  model?: string;
  backend?: 'chatgpt' | 'codex' | 'guest';
  serverId?: string;
  jsonMode?: boolean;
  webSearch?: boolean;
  deepResearch?: boolean;
  temperature?: number;
  timeoutMs?: number;
}

export interface ChatCompletionResult {
  text: string;
  sources?: { title: string; url: string }[];
  raw?: unknown;
}

export interface VisionAnalyzeOptions {
  prompt: string;
  model?: string;
  timeoutMs?: number;
}

export interface VoiceSynthesizeOptions {
  voice?: string;
  rate?: string;
  pitch?: string;
}

/** Contrato mínimo del cliente ChatGPT-REA; permite sustituirlo en pruebas sin red. */
export interface ChatGptReaApi {
  chatCompletion(messages: ChatMessage[], options?: ChatCompletionOptions): Promise<ChatCompletionResult>;
  chatCompletionStream(
    messages: ChatMessage[],
    onDelta: (delta: string) => void,
    options?: ChatCompletionOptions
  ): Promise<ChatCompletionResult>;
  analyzeVision(image: Buffer, filename: string, mimeType: string, options: VisionAnalyzeOptions): Promise<string>;
  analyzeFile(file: Buffer, filename: string, mimeType: string, prompt: string): Promise<string>;
  transcribeAudio(audio: Buffer, filename: string, mimeType: string): Promise<string>;
  synthesizeSpeech(text: string, options?: VoiceSynthesizeOptions): Promise<Buffer>;
}

/**
 * Cliente HTTP para la API de chatgpt-rea (ej. https://chatgpt.bradezrd.com).
 * Gestiona autenticación opcional por Bearer token o contraseña del portal (X-Portal-Password / /api/auth/login),
 * streaming SSE, visión multimodal, análisis de archivos y voz STT/TTS.
 */
export class ChatGptReaHttpClient implements ChatGptReaApi {
  private cachedToken: string | null = null;

  constructor(
    private readonly baseUrl = env.CHATGPT_REA_URL,
    private readonly token = env.CHATGPT_REA_TOKEN,
    private readonly password = env.CHATGPT_REA_PASSWORD
  ) {
    if (this.token) this.cachedToken = this.token;
  }

  private get root(): string {
    return this.baseUrl.replace(/\/+$/, '');
  }

  private buildHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    const bearer = this.cachedToken || this.token;
    if (bearer) {
      headers['Authorization'] = `Bearer ${bearer}`;
    }
    if (this.password) {
      headers['X-Portal-Password'] = this.password;
    }
    return headers;
  }

  private async refreshPortalToken(): Promise<boolean> {
    if (!this.password) return false;
    try {
      const res = await fetch(`${this.root}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: this.password }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return false;
      const data = (await res.json().catch(() => ({}))) as { token?: string };
      if (data.token) {
        this.cachedToken = data.token;
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  private async requestWithAuth(path: string, init: RequestInit, timeoutMs = env.CHATGPT_REA_TIMEOUT_MS): Promise<Response> {
    const run = () =>
      fetch(`${this.root}${path}`, {
        ...init,
        headers: this.buildHeaders((init.headers as Record<string, string>) ?? {}),
        signal: AbortSignal.timeout(timeoutMs),
      });

    let res = await run();
    if (res.status === 401 && (await this.refreshPortalToken())) {
      res = await run();
    }
    if (!res.ok) {
      const detail = await res.json().catch(async () => ({ detail: await res.text().catch(() => '') }));
      const msg =
        (detail as any)?.error?.message ||
        (detail as any)?.detail?.error?.message ||
        (typeof (detail as any)?.detail === 'string' ? (detail as any).detail : '') ||
        res.statusText;
      throw new Error(`ChatGPT-REA respondió ${res.status}: ${msg || 'Error en la API de IA'}`);
    }
    return res;
  }

  private normalizeMessagesForBackend(messages: ChatMessage[], backend: string): ChatMessage[] {
    if (backend === 'codex') return messages;
    // En el backend WebKit ("chatgpt" / "guest") de chatgpt-rea, los mensajes role="system" no se reenvían al prompt;
    // por eso se anteponen explícitamente en el turno de usuario junto con el contexto.
    const systemBlocks = messages
      .filter((m) => m.role === 'system' || m.role === 'developer')
      .map((m) => m.content.trim())
      .filter(Boolean);
    const nonSystem = messages.filter((m) => m.role !== 'system' && m.role !== 'developer');
    if (systemBlocks.length === 0) return nonSystem;

    const header = `[INSTRUCCIONES DEL SISTEMA — CUMPLIR ESTRICTAMENTE]\n${systemBlocks.join('\n\n')}\n[/INSTRUCCIONES DEL SISTEMA]`;
    if (nonSystem.length === 0) {
      return [{ role: 'user', content: header }];
    }
    const copy = nonSystem.map((m) => ({ ...m }));
    copy[0] = { role: copy[0].role, content: `${header}\n\n${copy[0].content}` };
    return copy;
  }

  private cleanReplyText(raw: string): string {
    return raw
      .replace(/\n*!\[Imagen generada\]\(https:\/\/chatgpt\.com\/backend-api\/files\/library\/mounted\/[^)]+\)\s*/gi, '')
      .trim();
  }

  private completionBody(messages: ChatMessage[], stream: boolean, options: ChatCompletionOptions = {}) {
    const backend = options.backend ?? env.CHATGPT_REA_BACKEND;
    const prepared = this.normalizeMessagesForBackend(messages, backend);
    // chatgpt-rea rechaza explícitamente `temperature` en /v1/chat/completions (HTTP 422),
    // y el backend `codex` exige `password` en el cuerpo cuando hay clave de portal/workspace.
    return {
      model: options.model ?? env.CHATGPT_REA_MODEL,
      messages: prepared,
      stream,
      ephemeral: true,
      temporary: true,
      backend,
      ...(options.serverId || env.CHATGPT_REA_SERVER_ID ? { server_id: options.serverId || env.CHATGPT_REA_SERVER_ID } : {}),
      ...(backend === 'guest' ? { guest: true } : {}),
      ...(backend === 'codex' && this.password ? { password: this.password } : {}),
      ...(options.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      ...(options.webSearch ? { web_search: true } : {}),
      ...(options.deepResearch ? { deep_research: true } : {}),
      fallback_between_accounts: env.CHATGPT_REA_FALLBACK_ACCOUNTS,
      fallback_cloud_to_local: env.CHATGPT_REA_FALLBACK_LOCAL,
    };
  }

  public async chatCompletion(messages: ChatMessage[], options: ChatCompletionOptions = {}): Promise<ChatCompletionResult> {
    const res = await this.requestWithAuth(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(this.completionBody(messages, false, options)),
      },
      options.timeoutMs
    );
    const data = (await res.json()) as any;
    const text = this.cleanReplyText(String(data?.choices?.[0]?.message?.content ?? ''));
    const sources = Array.isArray(data?.sources) ? data.sources : undefined;
    return { text, sources, raw: data };
  }

  public async chatCompletionStream(
    messages: ChatMessage[],
    onDelta: (delta: string) => void,
    options: ChatCompletionOptions = {}
  ): Promise<ChatCompletionResult> {
    const res = await this.requestWithAuth(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(this.completionBody(messages, true, options)),
      },
      options.timeoutMs
    );

    if (!res.body) {
      return this.chatCompletion(messages, options);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let full = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const parsed = JSON.parse(payload);
          const delta = parsed?.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta.length > 0) {
            full += delta;
            onDelta(delta);
          }
        } catch {
          // Ignorar fragmentos no JSON en el stream SSE
        }
      }
    }

    return { text: full.trim() };
  }

  public async analyzeVision(
    image: Buffer,
    filename: string,
    mimeType: string,
    options: VisionAnalyzeOptions
  ): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(image)], { type: mimeType || 'image/png' }), filename || 'receipt.png');
    form.append('prompt', options.prompt);
    form.append('model', options.model ?? env.CHATGPT_REA_MODEL);

    const res = await this.requestWithAuth(
      '/api/vision/analyze',
      { method: 'POST', body: form },
      options.timeoutMs ?? env.CHATGPT_REA_TIMEOUT_MS
    );
    const data = (await res.json()) as { reply?: string };
    return String(data?.reply ?? '').trim();
  }

  public async analyzeFile(file: Buffer, filename: string, mimeType: string, prompt: string): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(file)], { type: mimeType || 'application/octet-stream' }), filename);
    form.append('prompt', prompt);
    form.append('model', env.CHATGPT_REA_MODEL);

    const res = await this.requestWithAuth('/api/files/analyze', { method: 'POST', body: form });
    const data = (await res.json()) as { reply?: string };
    return String(data?.reply ?? '').trim();
  }

  public async transcribeAudio(audio: Buffer, filename: string, mimeType: string): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(audio)], { type: mimeType || 'audio/webm' }), filename || 'audio.webm');

    const res = await this.requestWithAuth('/api/voice/transcribe', { method: 'POST', body: form });
    const data = (await res.json()) as { text?: string };
    return String(data?.text ?? '').trim();
  }

  public async synthesizeSpeech(text: string, options: VoiceSynthesizeOptions = {}): Promise<Buffer> {
    const res = await this.requestWithAuth('/api/voice/synthesize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        voice: options.voice ?? env.CHATGPT_REA_VOICE,
        rate: options.rate ?? '+0%',
        pitch: options.pitch ?? '+0Hz',
      }),
    });
    const arr = await res.arrayBuffer();
    return Buffer.from(arr);
  }
}

export function createChatGptReaClient(): ChatGptReaApi | null {
  if (!env.CHATGPT_REA_URL) return null;
  return new ChatGptReaHttpClient();
}

/** Extrae el primer objeto JSON válido desde texto que pueda incluir bloques Markdown o texto alrededor. */
export function extractJsonObject<T = Record<string, unknown>>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const cleaned = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

