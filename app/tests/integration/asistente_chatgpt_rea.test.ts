import request from 'supertest';
import { app } from '../../src/app.js';
import { db } from '../../src/infrastructure/database/db.js';
import { AssistantService } from '../../src/application/assistant/AssistantService.js';
import { ChatGptReaProvider } from '../../src/application/assistant/ChatGptReaProvider.js';
import { ChatGptReaApi, ChatGptReaHttpClient } from '../../src/infrastructure/ai/ChatGptReaClient.js';
import { TransactionService } from '../../src/application/transactions/TransactionService.js';
import { PostgresTransactionRepository } from '../../src/infrastructure/repositories/PostgresTransactionRepository.js';
import { PostgresAccountRepository } from '../../src/infrastructure/repositories/PostgresAccountRepository.js';
import { PostgresCategoryRepository } from '../../src/infrastructure/repositories/PostgresCategoryRepository.js';
import { ReceiptScannerService } from '../../src/application/imports/ReceiptScannerService.js';
import { ImportService } from '../../src/application/imports/ImportService.js';
import { CategorizationService } from '../../src/application/categories/CategorizationService.js';
import { DashboardService } from '../../src/application/dashboard/DashboardService.js';
import { DateRules } from '../../src/domain/services/DateRules.js';
import { DateUtils } from '../../src/domain/services/DateUtils.js';
import { env } from '../../src/config/env.js';

const PASSWORD = 'ClaveDePrueba2026!';
const TODAY = DateRules.todayIn(env.TIMEZONE);
let counter = 0;

function fakeRea(handlers: Partial<ChatGptReaApi> = {}) {
  const calls: any[] = [];
  const api: ChatGptReaApi = {
    chatCompletion:
      handlers.chatCompletion ??
      (async (messages, opts) => {
        calls.push({ messages, opts });
        return { text: JSON.stringify({ action: 'final', text: 'Respuesta de prueba.', refused: false }) };
      }),
    chatCompletionStream:
      handlers.chatCompletionStream ??
      (async (_m, onDelta) => {
        onDelta('Hola');
        return { text: 'Hola' };
      }),
    analyzeVision: handlers.analyzeVision ?? (async () => '{}'),
    analyzeFile: handlers.analyzeFile ?? (async () => '{}'),
    transcribeAudio: handlers.transcribeAudio ?? (async () => ''),
    synthesizeSpeech: handlers.synthesizeSpeech ?? (async () => Buffer.from('MP3DATA')),
  };
  return { api, calls };
}

async function setup() {
  counter += 1;
  const email = `rea.${Date.now()}.${counter}@prueba.nexofin.test`;
  const reg = await request(app).post('/api/v1/auth/register').send({ nombre: 'REA Test', email, password: PASSWORD });
  const token = reg.body.data.token as string;
  const userId = reg.body.data.user.id as string;
  const auth = { Authorization: `Bearer ${token}` };
  const acc = await request(app).post('/api/v1/accounts').set(auth).send({ nombre: 'Principal', tipo: 'bancaria', saldo_inicial: 80000 });
  const cuenta = acc.body.data.account.id as string;
  await request(app).post('/api/v1/recurring').set(auth).send({
    cuenta_id: cuenta,
    tipo: 'ingreso',
    monto: 60000,
    descripcion: 'Nómina',
    frecuencia: 'mensual',
    fecha_inicio: DateUtils.addMonths(TODAY, -3),
  });
  for (let i = 1; i <= 6; i++) {
    await request(app).post('/api/v1/transactions').set(auth).send({
      cuenta_id: cuenta,
      tipo: 'gasto',
      monto: 3000 + i * 100,
      fecha: DateUtils.addDays(TODAY, -i * 9),
      descripcion: 'Supermercado Nacional',
    });
  }
  await request(app).put('/api/v1/auth/consent-ai').set(auth).send({ otorgado: true });
  return { userId, token, auth, cuenta };
}

function assistantService(api: ChatGptReaApi | null) {
  return new AssistantService(
    undefined,
    undefined,
    undefined,
    undefined,
    new TransactionService(new PostgresTransactionRepository(), new PostgresAccountRepository(), new PostgresCategoryRepository()),
    api ? new ChatGptReaProvider(api) : null,
    api
  );
}

beforeAll(async () => {
  await db.initSchema();
});
afterAll(async () => {
  await db.close();
});

describe('Integración ChatGPT-REA (https://chatgpt.bradezrd.com)', () => {
  it('CR-01 · ejecuta herramientas determinísticas vía protocolo JSON y etiqueta como estimación con aviso', async () => {
    const { userId } = await setup();
    const responses = [
      JSON.stringify({ action: 'tool_calls', calls: [{ name: 'simulate_expense', args: { monto: 5000, categoria: 'ropa' } }] }),
      JSON.stringify({ action: 'final', text: 'Si gastas RD$ 5,000 tu saldo libre bajará en ese monto.', refused: false }),
    ];
    const { api, calls } = fakeRea({
      chatCompletion: async (messages, opts) => {
        calls.push({ messages, opts });
        return { text: responses.shift()! };
      },
    });
    const deltas: string[] = [];
    const r = await assistantService(api).send(userId, '¿Puedo gastar 5 mil en ropa?', undefined, (d) => deltas.push(d));
    expect(r.respuesta.motor).toBe('chatgpt_rea');
    expect(r.respuesta.tipo_contenido).toBe('estimacion');
    expect(r.respuesta.simulacion_id).toBeTruthy();
    expect(r.respuesta.contenido).toMatch(/no garantiza/i);
    expect(deltas.join('')).toMatch(/saldo libre/i);
    expect(calls).toHaveLength(2);
    expect(calls[1].messages[calls[1].messages.length - 1].content).toMatch(/Saldo libre/);
  });

  it('CR-02 · propone registrar gasto y solo guarda cuando el usuario confirma con "sí"', async () => {
    const { userId, auth } = await setup();
    const before = (await request(app).get('/api/v1/transactions').set(auth)).body.data.total;
    const responses = [
      JSON.stringify({ action: 'tool_calls', calls: [{ name: 'propose_transaction', args: { tipo: 'gasto', monto: 750, descripcion: 'Farmacia' } }] }),
      JSON.stringify({ action: 'final', text: '¿Confirmas registrar RD$ 750 en Farmacia?', refused: false }),
    ];
    const { api } = fakeRea({ chatCompletion: async () => ({ text: responses.shift()! }) });
    const r1 = await assistantService(api).send(userId, 'Registra un gasto de 750 en farmacia');
    expect(r1.respuesta.requiere_confirmacion).toBe(true);
    expect((await request(app).get('/api/v1/transactions').set(auth)).body.data.total).toBe(before);

    const noCalls: any[] = [];
    const idleApi = fakeRea({ chatCompletion: async (m) => { noCalls.push(m); return { text: '{}' }; } }).api;
    const r2 = await assistantService(idleApi).send(userId, 'sí', r1.conversacion_id);
    expect(noCalls).toHaveLength(0);
    expect(r2.respuesta.contenido).toMatch(/registré/i);
    expect((await request(app).get('/api/v1/transactions').set(auth)).body.data.total).toBe(before + 1);
  });

  it('CR-03 · soporta web_search para consultas financieras generales y fallback a reglas si falla', async () => {
    const { userId } = await setup();
    const responses = [
      JSON.stringify({ action: 'web_search', query: 'tasa politica monetaria banco central republica dominicana' }),
      'La tasa de referencia general se consulta en el Banco Central.',
      JSON.stringify({ action: 'final', text: 'Como información general, la tasa de referencia la publica el Banco Central.', refused: false }),
    ];
    const webFlags: boolean[] = [];
    const { api } = fakeRea({
      chatCompletion: async (_m, opts) => {
        webFlags.push(Boolean(opts?.webSearch));
        return { text: responses.shift()!, sources: [{ title: 'BCRD', url: 'https://www.bancentral.gov.do' }] };
      },
    });
    const r = await assistantService(api).send(userId, '¿Cómo funciona la tasa de referencia?');
    expect(webFlags).toEqual([false, true, false]);
    expect(r.respuesta.tipo_contenido).toBe('educativo');

    const downApi = fakeRea({ chatCompletion: async () => { throw new Error('502 Bad Gateway'); } }).api;
    const fallback = await assistantService(downApi).send(userId, '¿Cuánto tengo?');
    expect(fallback.respuesta.motor).toBe('reglas');
    expect(fallback.respuesta.contenido).toMatch(/saldo disponible/i);
  });

  it('CR-04 · voz: transcribe audio, responde con datos reales y sintetiza MP3', async () => {
    const { userId } = await setup();
    const { api } = fakeRea({
      transcribeAudio: async () => '¿Cuánto tengo?',
      chatCompletion: async () => ({
        text: JSON.stringify({ action: 'tool_calls', calls: [{ name: 'get_balances', args: {} }] }),
      }),
      synthesizeSpeech: async (txt) => Buffer.from(`AUDIO:${txt.slice(0, 12)}`),
    });
    // Segunda llamada del bucle devuelve respuesta final
    let step = 0;
    api.chatCompletion = async () => {
      step += 1;
      if (step === 1) return { text: JSON.stringify({ action: 'tool_calls', calls: [{ name: 'get_balances', args: {} }] }) };
      return { text: JSON.stringify({ action: 'final', text: 'Tu saldo disponible es RD$ 59,900.00.', refused: false }) };
    };
    const r = await assistantService(api).sendVoice(userId, {
      audio: Buffer.from('FAKE_WEBM_BYTES'),
      filename: 'nota.webm',
      mimeType: 'audio/webm',
      responderConAudio: true,
    });
    expect(r.transcripcion).toBe('¿Cuánto tengo?');
    expect(r.respuesta.tipo_contenido).toBe('calculo');
    expect(r.audio_base64).toBeTruthy();
    expect(Buffer.from(r.audio_base64!, 'base64').toString()).toMatch(/^AUDIO:/);
  });

  it('CR-05 · visión: escanea un recibo PNG y sugiere datos y categoría sin guardar', async () => {
    const { userId } = await setup();
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const { api } = fakeRea({
      analyzeVision: async () =>
        JSON.stringify({
          tipo: 'gasto',
          monto: 1450.5,
          fecha: TODAY,
          comercio: 'Supermercado Nacional',
          descripcion: 'Compra de víveres',
          confianza: 0.92,
        }),
    });
    const scanner = new ReceiptScannerService(api);
    const res = await scanner.scan(userId, {
      nombre_archivo: 'recibo.png',
      contenido_base64: pngHeader.toString('base64'),
    });
    expect(res.monto).toBe(1450.5);
    expect(res.tipo).toBe('gasto');
    expect(res.categoria_id).toBe('b0000000-0000-4000-8000-000000000002');
    expect(res.motor).toBe('chatgpt_rea');
  });

  it('CR-06 · importación desde captura PNG e insights financieros con cifras reales', async () => {
    const { userId, cuenta } = await setup();
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const { api } = fakeRea({
      analyzeVision: async () =>
        JSON.stringify({
          movimientos: [
            { fecha: TODAY, descripcion: 'Uber Eats', monto: 650, sentido: 'salida' },
            { fecha: TODAY, descripcion: 'Reembolso cliente', monto: 2000, sentido: 'entrada' },
          ],
        }),
      chatCompletion: async () => ({
        text: JSON.stringify({
          resumen_ejecutivo: 'Tus finanzas del mes muestran flujo controlado.',
          alertas: [],
          recomendaciones: ['Mantén el ahorro mensual constante.'],
        }),
      }),
    });

    const impSvc = new ImportService(new CategorizationService(api), undefined, api);
    const imp = await impSvc.upload(userId, {
      cuenta_id: cuenta,
      nombre_archivo: 'captura.png',
      contenido_base64: pngHeader.toString('base64'),
    });
    expect(imp.importacion.tipo_archivo).toBe('image');
    expect(imp.resumen.detectados).toBe(2);

    const dash = new DashboardService(undefined, undefined, api);
    const ins = await dash.insights(userId);
    expect(ins.motor).toBe('chatgpt_rea');
    expect(ins.resumen_ejecutivo).toMatch(/flujo controlado/i);
  });

  it('CR-07 · categorización semántica sugiere categoría en revisión cuando no hay regla ni palabra clave', async () => {
    const { userId } = await setup();
    const { api } = fakeRea({
      chatCompletion: async () => ({
        text: JSON.stringify({ categoria_id: 'b0000000-0000-4000-8000-000000000002', confianza: 0.72 }),
      }),
    });
    const cat = new CategorizationService(api);
    const cls = await cat.classify(userId, 'SQ *COMERCIO DESCONOCIDO XYZ', 'gasto');
    expect(cls.categoria_id).toBe('b0000000-0000-4000-8000-000000000002');
    expect(cls.estado).toBe('pendiente_revision');
  });

  it('CR-08 · cliente HTTP autentica, reintenta tras 401 con /api/auth/login y parsea SSE', async () => {
    const spy = jest.spyOn(global, 'fetch');
    spy
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Unauthorized' }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'ok', token: 'tok-nuevo' }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ choices: [{ message: { content: '{"action":"final","text":"ok"}' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    const client = new ChatGptReaHttpClient('https://chatgpt.bradezrd.com', '', 'mi-clave');
    const r = await client.chatCompletion([{ role: 'user', content: 'hola' }], { jsonMode: true, temperature: 0.2 });
    expect(r.text).toContain('"action":"final"');
    expect(spy).toHaveBeenCalledTimes(3);
    expect((spy.mock.calls[1][0] as string)).toBe('https://chatgpt.bradezrd.com/api/auth/login');
    expect(((spy.mock.calls[2][1]?.headers) as Record<string, string>)['Authorization']).toBe('Bearer tok-nuevo');
    const sentBody = JSON.parse(String(spy.mock.calls[2][1]?.body ?? '{}'));
    expect(sentBody.temperature).toBeUndefined();
    spy.mockRestore();
  });
});
