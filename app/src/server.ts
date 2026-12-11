import { app } from './app.js';
import { env } from './config/env.js';
import { db } from './infrastructure/database/db.js';
import { RecurringService } from './application/recurring/RecurringService.js';
import { NotificationService } from './application/notifications/NotificationService.js';
import { DateRules } from './domain/services/DateRules.js';

async function runPeriodicMaintenance() {
  try {
    const today = DateRules.todayIn(env.TIMEZONE);
    const recurring = new RecurringService();
    const users = await db.query<{ id: string }>(`SELECT id FROM usuario LIMIT 500`);
    for (const u of users.rows) {
      await recurring.generateDue(u.id, today);
      await NotificationService.refreshDueAlerts(u.id, today);
    }
    await db.query(
      `DELETE FROM movimiento_importado WHERE importacion_id IN (
         SELECT id FROM importacion WHERE estado IN ('confirmada','cancelada','revertida')
           AND eliminar_documento_en IS NOT NULL AND eliminar_documento_en < now()
       )`
    );
  } catch (err: any) {
    console.warn('[Maintenance] Error en ciclo periódico:', err?.message ?? err);
  }
}

async function bootstrap() {
  try {
    console.log('----------------------------------------------------');
    console.log('Iniciando servidor NexoFin AI API...');
    console.log(`Entorno: ${env.NODE_ENV}`);
    console.log(`Zona horaria: ${env.TIMEZONE}`);
    console.log(`Proveedor IA: ${env.LLM_PROVIDER} (${env.CHATGPT_REA_URL || 'local'})`);

    // Inicializar esquema relacional y semillas en la base de datos
    await db.initSchema();

    const server = app.listen(env.PORT, () => {
      console.log(`Servidor activo y escuchando en http://localhost:${env.PORT}`);
      console.log(`Endpoint de Salud: http://localhost:${env.PORT}/api/v1/health`);
      console.log('----------------------------------------------------');
    });

    const maintenanceTimer =
      env.NODE_ENV !== 'test' ? setInterval(() => void runPeriodicMaintenance(), 6 * 3_600_000) : null;
    maintenanceTimer?.unref();

    const shutdown = async (signal: string) => {
      console.log(`\nRecibida señal ${signal}. Cerrando servidor graceful...`);
      if (maintenanceTimer) clearInterval(maintenanceTimer);
      server.close(async () => {
        await db.close();
        console.log('Conexiones cerradas. Salida completada.');
        process.exit(0);
      });
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  } catch (error) {
    console.error('Error fatal al iniciar el servidor:', error);
    process.exit(1);
  }
}

bootstrap();
