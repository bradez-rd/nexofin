import express, { Router } from 'express';
import { AssistantService } from '../../application/assistant/AssistantService.js';
import { SimulationService } from '../../application/simulation/SimulationService.js';
import { BudgetService } from '../../application/budgets/BudgetService.js';
import { GoalService } from '../../application/goals/GoalService.js';
import { DebtService } from '../../application/debts/DebtService.js';
import { TransactionService } from '../../application/transactions/TransactionService.js';
import { PostgresTransactionRepository } from '../../infrastructure/repositories/PostgresTransactionRepository.js';
import { PostgresAccountRepository } from '../../infrastructure/repositories/PostgresAccountRepository.js';
import { PostgresCategoryRepository } from '../../infrastructure/repositories/PostgresCategoryRepository.js';
import { createAssistantLlm } from '../../application/assistant/createAssistantLlm.js';
import { authMiddleware } from '../middlewares/auth.middleware.js';
import { validate } from '../middlewares/validate.middleware.js';
import { handler, ok } from '../http.js';
import { AssistantMessageSchema, VoiceAssistantSchema, SynthesizeVoiceSchema } from '../dtos/index.js';

const router = Router();
const assistant = new AssistantService(
  new SimulationService(),
  new BudgetService(),
  new GoalService(),
  new DebtService(),
  new TransactionService(
    new PostgresTransactionRepository(),
    new PostgresAccountRepository(),
    new PostgresCategoryRepository()
  ),
  // ChatGPT-REA, Gemini o Claude interpretan la pregunta si hay configuración; si no, responde el motor de reglas
  createAssistantLlm()
);

router.use(express.json({ limit: '9mb' }));
router.use(authMiddleware);

router.post(
  '/messages',
  validate(AssistantMessageSchema),
  handler(async (req, res) => ok(res, await assistant.send(req.user!.id, req.body.mensaje, req.body.conversacion_id), undefined, 201))
);
router.post(
  '/messages/stream',
  validate(AssistantMessageSchema),
  async (req, res, next) => {
    try {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      const result = await assistant.send(req.user!.id, req.body.mensaje, req.body.conversacion_id, (chunk) => {
        res.write(`event: delta\ndata: ${JSON.stringify({ delta: chunk })}\n\n`);
      });
      res.write(`event: done\ndata: ${JSON.stringify({ success: true, data: result })}\n\n`);
      res.end();
    } catch (err) {
      if (res.headersSent) {
        res.write(`event: error\ndata: ${JSON.stringify({ message: (err as Error)?.message ?? 'Error al responder' })}\n\n`);
        res.end();
      } else {
        next(err);
      }
    }
  }
);
router.post(
  '/voice',
  validate(VoiceAssistantSchema),
  handler(async (req, res) => {
    const audio = req.body.audio_base64 ? Buffer.from(req.body.audio_base64, 'base64') : undefined;
    const data = await assistant.sendVoice(req.user!.id, {
      audio,
      filename: req.body.nombre_archivo,
      mimeType: req.body.mime_type,
      mensaje: req.body.mensaje,
      conversacionId: req.body.conversacion_id,
      voz: req.body.voz,
      responderConAudio: req.body.responder_con_audio,
    });
    ok(res, data, undefined, 201);
  })
);
router.post(
  '/synthesize',
  validate(SynthesizeVoiceSchema),
  handler(async (req, res) => {
    const mp3 = await assistant.synthesize(req.user!.id, req.body.texto, req.body.voz);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.status(200).send(mp3);
  })
);
router.get(
  '/conversations',
  handler(async (req, res) => ok(res, { conversaciones: await assistant.listConversations(req.user!.id) }))
);
router.get(
  '/conversations/:id/messages',
  handler(async (req, res) => ok(res, { mensajes: await assistant.messages(req.user!.id, req.params.id as string) }))
);
router.delete(
  '/conversations/:id',
  handler(async (req, res) => {
    await assistant.deleteConversation(req.user!.id, req.params.id as string);
    ok(res, {}, 'Conversación eliminada');
  })
);

export default router;
