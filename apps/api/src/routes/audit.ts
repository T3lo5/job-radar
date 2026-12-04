import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { auditLogService } from '../services/audit-log.js';
import { getCurrentUserId } from '../lib/current-user.js';

const listAuditLogsSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  action: z
    .enum([
      'export_data',
      'delete_data',
      'application_status_change',
      'settings_change',
      'resume_upload',
      'resume_delete',
      'cv_optimize',
      'cover_letter_generate',
      'ai_provider_change',
      'telegram_configure',
      'cron_change',
      'source_toggle',
    ])
    .optional(),
  entity: z.string().min(1).max(50).optional(),
});

export async function auditLogRoutes(app: FastifyInstance) {
  // GET /api/audit-log — histórico de ações sensíveis do usuário logado.
  app.get('/api/audit-log', { schema: { querystring: listAuditLogsSchema } }, async (request) => {
    const userId = getCurrentUserId(request);
    const query = request.query as z.infer<typeof listAuditLogsSchema>;

    return auditLogService.list({
      userId,
      action: query.action,
      entity: query.entity,
      page: query.page,
      limit: query.limit,
    });
  });
}
