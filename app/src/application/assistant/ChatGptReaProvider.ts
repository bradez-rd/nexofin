import { ChatGptReaApi, ChatMessage, extractJsonObject } from '../../infrastructure/ai/ChatGptReaClient.js';
import {
  AssistantLlm,
  ASSISTANT_SYSTEM_PROMPT,
  HistoryMessage,
  LOOP_EXHAUSTED_TEXT,
  MAX_TOOL_ITERATIONS,
  REFUSAL_TEXT,
  TOOL_SPECS,
  ToolExecutor,
  TurnResult,
} from './AssistantLlm.js';

interface ModelEnvelope {
  action?: 'tool_calls' | 'web_search' | 'final';
  calls?: { name?: string; args?: Record<string, unknown> }[];
  query?: string;
  text?: string;
  refused?: boolean;
}

const TOOL_CATALOG = TOOL_SPECS.map(
  (t) => `- ${t.name}: ${t.description} Parámetros JSON: ${JSON.stringify(t.parameters)}`
).join('\n');

const REACT_PROTOCOL_PROMPT = `${ASSISTANT_SYSTEM_PROMPT}

Protocolo obligatorio de herramientas (responde SIEMPRE con un único objeto JSON válido, sin texto fuera del JSON):
1) Si necesitas consultar saldos, gastos, deudas, presupuestos, metas, simular un escenario o preparar el registro de una transacción, responde:
{"action":"tool_calls","calls":[{"name":"nombre_herramienta","args":{...}}]}

2) Si el usuario pregunta por conceptos financieros generales o información pública actual (por ejemplo tasas de referencia, inflación o temas bancarios generales en RD sin enviar datos privados del usuario) y necesitas buscar en internet, responde:
{"action":"web_search","query":"consulta breve en español"}

3) Cuando ya tengas los resultados de las herramientas, o si es una pregunta educativa que ya puedes explicar, o si debes rechazar una consulta fuera de ámbito, responde:
{"action":"final","text":"Tu respuesta clara en español para el usuario","refused":false}

Reglas adicionales del protocolo:
- Si la consulta NO es sobre finanzas personales, responde con {"action":"final","text":"${REFUSAL_TEXT}","refused":true} y NO llames herramientas.
- Nunca inventes cifras: cualquier monto, saldo, porcentaje o cuota debe provenir de los resultados de las herramientas ejecutadas.
- Si el usuario pregunta por conceptos financieros generales o normativa/mercados locales actualizados que no dependen de sus datos privados, puedes responder en "final" aclarando que es información general.

Herramientas disponibles:
${TOOL_CATALOG}`;

/**
 * Proveedor del asistente respaldado por la API chatgpt-rea (https://chatgpt.bradezrd.com).
 * Como chatgpt-rea no implementa tool_calls nativo en /v1/chat/completions, orquesta un bucle
 * estructurado JSON para invocar exclusivamente las herramientas determinísticas de NexoFin.
 */
export class ChatGptReaProvider implements AssistantLlm {
  public readonly name = 'chatgpt_rea' as const;

  constructor(private readonly client: ChatGptReaApi) {}

  public async runTurn(
    history: HistoryMessage[],
    userMessage: string,
    execute: ToolExecutor,
    onDelta?: (chunk: string) => void
  ): Promise<TurnResult> {
    const messages: ChatMessage[] = [
      { role: 'system', content: REACT_PROTOCOL_PROMPT },
      ...history.map((h) => ({ role: h.role, content: h.content })),
      { role: 'user', content: userMessage },
    ];
    const toolsUsed: string[] = [];

    for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
      const response = await this.client.chatCompletion(messages, {
        jsonMode: true,
        temperature: 0.2,
      });

      const parsed = extractJsonObject<ModelEnvelope>(response.text);

      // Si el modelo devolvió texto plano (sin sobre JSON), se entrega de forma segura si no parece error técnico
      if (!parsed) {
        const plain = response.text.trim();
        if (!plain) throw new Error('ChatGPT-REA devolvió una respuesta vacía');
        if (onDelta) onDelta(plain);
        return { text: plain, toolsUsed, refused: false };
      }

      if (parsed.action === 'tool_calls' && Array.isArray(parsed.calls) && parsed.calls.length > 0) {
        messages.push({ role: 'assistant', content: JSON.stringify(parsed) });
        const observations: string[] = [];
        for (const c of parsed.calls) {
          const toolName = String(c?.name ?? '').trim();
          if (!toolName) continue;
          toolsUsed.push(toolName);
          try {
            const res = await execute(toolName, (c?.args ?? {}) as Record<string, unknown>);
            observations.push(
              `[${toolName}] (${res.isError ? 'ERROR' : 'OK'}): ${res.content}`
            );
          } catch (e: any) {
            observations.push(`[${toolName}] (ERROR): ${e?.message ?? 'error al ejecutar'}`);
          }
        }
        messages.push({
          role: 'user',
          content: `Resultados de herramientas:\n${observations.join('\n\n')}\n\nAhora responde al usuario usando {"action":"final","text":"...","refused":false} con las cifras exactas anteriores.`,
        });
        continue;
      }

      if (parsed.action === 'web_search' && typeof parsed.query === 'string' && parsed.query.trim()) {
        toolsUsed.push('web_search');
        messages.push({ role: 'assistant', content: JSON.stringify(parsed) });
        try {
          const webRes = await this.client.chatCompletion(
            [
              {
                role: 'system',
                content: 'Responde en español de forma concisa y objetiva con información financiera general actualizada.',
              },
              { role: 'user', content: parsed.query.trim() },
            ],
            { webSearch: true, temperature: 0.2 }
          );
          const sourcesTxt =
            webRes.sources && webRes.sources.length > 0
              ? `\nFuentes: ${webRes.sources.slice(0, 4).map((s) => `${s.title} (${s.url})`).join(', ')}`
              : '';
          messages.push({
            role: 'user',
            content: `Resultado de búsqueda web (información general):\n${webRes.text}${sourcesTxt}\n\nResponde al usuario con {"action":"final","text":"...","refused":false} aclarando que es información general.`,
          });
        } catch (e: any) {
          messages.push({
            role: 'user',
            content: `La búsqueda web no estuvo disponible (${e?.message ?? 'error'}). Responde con conocimiento financiero general usando {"action":"final","text":"...","refused":false}.`,
          });
        }
        continue;
      }

      const refused = Boolean(parsed.refused);
      const finalText = String(parsed.text ?? '').trim() || (refused ? REFUSAL_TEXT : '');
      if (finalText) {
        if (onDelta) onDelta(finalText);
        return { text: finalText, toolsUsed, refused };
      }
      throw new Error('ChatGPT-REA no devolvió contenido final');
    }

    if (onDelta) onDelta(LOOP_EXHAUSTED_TEXT);
    return { text: LOOP_EXHAUSTED_TEXT, toolsUsed, refused: false };
  }
}
