import zlib from 'zlib';
import ExcelJS from 'exceljs';
import { ValidationError } from '../../domain/errors/DomainError.js';
import { StatementParser } from '../../domain/services/StatementParser.js';

export type StatementKind = 'csv' | 'xlsx' | 'pdf' | 'image';

export interface RawStatement {
  kind: StatementKind;
  /** Filas de tabla (CSV y Excel). */
  rows?: unknown[][];
  /** Líneas de texto (PDF). */
  lines?: string[];
  /** Imagen en bruto para extracción visual con IA. */
  image?: { buffer: Buffer; filename: string; mimeType: string };
}

function imageMimeOf(filename: string, content: Buffer): string | null {
  if (content.length < 16) return null;
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  const isPng = content[0] === 0x89 && content[1] === 0x50 && content[2] === 0x4e && content[3] === 0x47;
  const isJpg = content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff;
  const isWebp =
    content.subarray(0, 4).toString('latin1') === 'RIFF' &&
    content.subarray(8, 12).toString('latin1') === 'WEBP';
  if (ext === 'png' && isPng) return 'image/png';
  if ((ext === 'jpg' || ext === 'jpeg') && isJpg) return 'image/jpeg';
  if (ext === 'webp' && isWebp) return 'image/webp';
  return null;
}

function decodePdfLiteral(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\([()\\])/g, '$1');
}

function decodePdfHex(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  if (clean.length % 2 !== 0) return '';
  const bytes = Buffer.from(clean, 'hex');
  return bytes.toString('latin1');
}

/**
 * Extractor ligero de respaldo cuando pdf-parse falla por tablas xref no estándar (p. ej. PDFKit).
 * Descomprime streams FlateDecode y reconstruye texto de operadores Tj / TJ dentro de bloques BT..ET.
 */
function extractPdfLinesFallback(content: Buffer): string[] {
  const text = content.toString('latin1');
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  const lines: string[] = [];
  let match: RegExpExecArray | null;

  while ((match = streamRe.exec(text)) !== null) {
    let raw = Buffer.from(match[1], 'latin1');
    try {
      raw = zlib.inflateSync(raw);
    } catch {
      // Puede ser un stream sin compresión FlateDecode
    }
    const decoded = raw.toString('latin1');
    if (!decoded.includes('Tj') && !decoded.includes('TJ')) continue;

    const blocks = decoded.match(/BT[\s\S]*?ET/g) ?? [decoded];
    for (const block of blocks) {
      let line = '';
      const tokenRe = /\[([\s\S]*?)\]\s*TJ|\(([^)]*(?:\\.[^)]*)*)\)\s*Tj|<([0-9A-Fa-f\s]+)>\s*Tj/g;
      let tok: RegExpExecArray | null;
      while ((tok = tokenRe.exec(block)) !== null) {
        if (tok[1] !== undefined) {
          const innerRe = /\(([^)]*(?:\\.[^)]*)*)\)|<([0-9A-Fa-f\s]+)>/g;
          let inner: RegExpExecArray | null;
          while ((inner = innerRe.exec(tok[1])) !== null) {
            line += inner[1] !== undefined ? decodePdfLiteral(inner[1]) : decodePdfHex(inner[2]);
          }
        } else if (tok[2] !== undefined) {
          line += decodePdfLiteral(tok[2]);
        } else if (tok[3] !== undefined) {
          line += decodePdfHex(tok[3]);
        }
      }
      const cleanLine = line.replace(/\s+/g, ' ').trim();
      if (cleanLine) lines.push(cleanLine);
    }
  }
  return lines;
}

/** Convierte el archivo recibido en filas, líneas o imagen validada, rechazando formatos no soportados o corruptos. */
export class DocumentReader {
  public static kindOf(filename: string): StatementKind {
    const ext = filename.toLowerCase().split('.').pop() ?? '';
    if (ext === 'csv' || ext === 'txt') return 'csv';
    if (ext === 'xlsx') return 'xlsx';
    if (ext === 'pdf') return 'pdf';
    if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp') return 'image';
    if (ext === 'xls') {
      throw new ValidationError('El formato XLS antiguo no es compatible: guarda el archivo como XLSX o CSV e inténtalo de nuevo');
    }
    throw new ValidationError('Formato no soportado: sube un archivo CSV, XLSX, PDF o imagen (PNG/JPG/WEBP)');
  }

  public static async read(filename: string, content: Buffer): Promise<RawStatement> {
    const kind = this.kindOf(filename);
    if (content.length === 0) throw new ValidationError('El archivo está vacío');
    try {
      if (kind === 'image') {
        const mimeType = imageMimeOf(filename, content);
        if (!mimeType) {
          throw new ValidationError('La imagen está dañada o no corresponde a un PNG, JPG o WEBP válido');
        }
        return { kind, image: { buffer: content, filename, mimeType } };
      }
      if (kind === 'csv') {
        const text = content.toString('utf-8');
        if (text.includes('\u0000')) throw new Error('binario');
        return { kind, rows: StatementParser.parseCsv(text) };
      }
      if (kind === 'xlsx') {
        if (content.subarray(0, 2).toString('latin1') !== 'PK') throw new Error('firma xlsx inválida');
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(content as any);
        const ws = wb.worksheets[0];
        if (!ws) throw new Error('sin hojas');
        const rows: unknown[][] = [];
        ws.eachRow({ includeEmpty: false }, (row) => {
          const values = (row.values as unknown[]).slice(1).map((v: any) =>
            v && typeof v === 'object' && !(v instanceof Date) && 'result' in v ? v.result : v && typeof v === 'object' && 'text' in v ? v.text : v
          );
          rows.push(values);
        });
        return { kind, rows };
      }
      if (content.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('firma pdf inválida');
      const mod: any = await import('pdf-parse/lib/pdf-parse.js');
      const pdfParse = (mod.default ?? mod) as (b: Buffer, options?: { version: string }) => Promise<{ text: string }>;
      const versions = ['v1.10.100', 'v1.10.88', 'v1.9.426', 'v2.0.550'];
      let parsed: { text: string } | null = null;
      let lastError: unknown;
      for (let attempt = 0; attempt < versions.length && !parsed; attempt++) {
        try {
          const own = Buffer.alloc(content.length);
          content.copy(own);
          parsed = await pdfParse(own, { version: versions[attempt] });
        } catch (e) {
          lastError = e;
        }
      }
      if (parsed && parsed.text.trim().length > 0) {
        return { kind, lines: parsed.text.split(/\r?\n/) };
      }
      const fallbackLines = extractPdfLinesFallback(content);
      if (fallbackLines.length > 0) {
        return { kind, lines: fallbackLines };
      }
      if (!parsed && lastError) throw lastError;
      return { kind, lines: [] };
    } catch (err: any) {
      if (err instanceof ValidationError) throw err;
      throw new ValidationError('El archivo está dañado o no se puede leer. Descarga de nuevo el estado de cuenta e inténtalo otra vez');
    }
  }
}
