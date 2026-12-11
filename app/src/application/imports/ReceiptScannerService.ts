import { db } from '../../infrastructure/database/db.js';
import { ForbiddenError, ValidationError } from '../../domain/errors/DomainError.js';
import { DateRules } from '../../domain/services/DateRules.js';
import { FinancialCalculator } from '../../domain/services/FinancialCalculator.js';
import { env } from '../../config/env.js';
import { ChatGptReaApi, createChatGptReaClient, extractJsonObject } from '../../infrastructure/ai/ChatGptReaClient.js';
import { CategorizationService } from '../categories/CategorizationService.js';

export interface ScannedReceipt {
  tipo: 'gasto' | 'ingreso';
  monto: number | null;
  fecha: string;
  descripcion: string;
  comercio: string | null;
  categoria_id: string | null;
  confianza: number;
  motor: 'chatgpt_rea';
}

function detectMime(filename: string, buffer: Buffer): string | null {
  if (buffer.length < 16) return null;
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (
    buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buffer.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (ext === 'png') return 'image/png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  return null;
}

/**
 * Escaneo de recibos y facturas mediante visión multimodal (ChatGPT-REA).
 * Extrae monto, fecha, comercio y sugiere categoría sin guardar nada automáticamente.
 */
export class ReceiptScannerService {
  constructor(
    private readonly aiClient: ChatGptReaApi | null = createChatGptReaClient(),
    private readonly categorization = new CategorizationService(aiClient)
  ) {}

  public async scan(
    userId: string,
    data: { nombre_archivo: string; contenido_base64: string }
  ): Promise<ScannedReceipt> {
    const u = await db.query<any>(`SELECT consentimiento_ia_en FROM usuario WHERE id = $1`, [userId]);
    if (!u.rows[0]?.consentimiento_ia_en) {
      throw new ForbiddenError('Para escanear recibos con IA debes aceptar el consentimiento (PUT /auth/consent-ai)');
    }
    if (!this.aiClient) {
      throw new ValidationError('El servicio de visión IA no está configurado en el servidor');
    }

    const buffer = Buffer.from(data.contenido_base64, 'base64');
    if (buffer.length > 5 * 1024 * 1024) {
      throw new ValidationError('La imagen supera el máximo permitido de 5 MB');
    }
    const mimeType = detectMime(data.nombre_archivo, buffer);
    if (!mimeType) {
      throw new ValidationError('Formato de imagen no válido: usa PNG, JPG o WEBP');
    }

    const prompt = `Analiza esta factura, recibo o comprobante de pago y extrae los datos en JSON estricto (sin texto adicional ni markdown):
{
  "tipo": "gasto" | "ingreso",
  "monto": numero_decimal_positivo_o_null,
  "fecha": "AAAA-MM-DD" o null,
  "comercio": "nombre del comercio o entidad" o null,
  "descripcion": "resumen corto del gasto o ingreso (máx 100 caracteres)",
  "confianza": 0.0_a_1.0
}
Si el recibo muestra un total final, usa ese total en "monto". Si no puedes leer la fecha o es ilegible, devuelve null en "fecha".`;

    const rawReply = await this.aiClient.analyzeVision(buffer, data.nombre_archivo, mimeType, { prompt });
    const parsed = extractJsonObject<{
      tipo?: string;
      monto?: number | string | null;
      fecha?: string | null;
      comercio?: string | null;
      descripcion?: string | null;
      confianza?: number;
    }>(rawReply);

    if (!parsed) {
      throw new ValidationError('No se pudieron extraer datos legibles de la imagen del recibo');
    }

    const tipo: 'gasto' | 'ingreso' = parsed.tipo === 'ingreso' ? 'ingreso' : 'gasto';
    const rawAmount = typeof parsed.monto === 'string' ? Number(parsed.monto.replace(/[^0-9.]/g, '')) : Number(parsed.monto);
    const monto = Number.isFinite(rawAmount) && rawAmount > 0 ? FinancialCalculator.roundMoney(rawAmount) : null;

    const today = DateRules.todayIn(env.TIMEZONE);
    const fecha =
      typeof parsed.fecha === 'string' && DateRules.isRealDate(parsed.fecha) && parsed.fecha <= today
        ? parsed.fecha
        : today;

    const comercio = typeof parsed.comercio === 'string' && parsed.comercio.trim() ? parsed.comercio.trim().slice(0, 80) : null;
    const descripcion =
      (typeof parsed.descripcion === 'string' && parsed.descripcion.trim()) ||
      comercio ||
      (tipo === 'gasto' ? 'Compra escaneada' : 'Ingreso escaneado');

    const cls = await this.categorization.classify(userId, `${comercio ?? ''} ${descripcion}`.trim(), tipo);

    return {
      tipo,
      monto,
      fecha,
      descripcion: descripcion.slice(0, 200),
      comercio,
      categoria_id: cls.categoria_id,
      confianza: Math.min(1, Math.max(0, Number(parsed.confianza ?? 0.8))),
      motor: 'chatgpt_rea',
    };
  }
}

