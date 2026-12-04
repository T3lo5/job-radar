import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  listAiProviders,
  getActiveAiProvider,
  createAiProvider,
  updateAiProvider,
  deleteAiProvider,
  setActiveAiProvider,
  getDecryptedApiKey,
} from '../services/ai-providers.js';
import { testConnection } from '../services/ai/factory.js';
import { prisma } from '../db/prisma.js';
import { httpUrl } from '../utils/validation.js';
import { auditLogService } from '../services/audit-log.js';
import { getCurrentUserId } from '../lib/current-user.js';

const aiProviderSchema = z.object({
  name: z.string().min(1).max(100),
  baseUrl: httpUrl(),
  apiKey: z.string().min(1),
  model: z.string().min(1),
  isActive: z.boolean().default(false),
});

const aiProviderUpdateSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  baseUrl: httpUrl().optional(),
  apiKey: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  isActive: z.boolean().optional(),
});

export async function aiProviderRoutes(app: FastifyInstance) {
  // GET /api/ai-providers — list all (sem expor apiKey)
  app.get('/api/ai-providers', async () => {
    const providers = await listAiProviders();
    return { providers };
  });

  // GET /api/ai-providers/active — get active provider (sem expor apiKey)
  app.get('/api/ai-providers/active', async () => {
    const provider = await getActiveAiProvider();
    return { provider };
  });

  // POST /api/ai-providers — create
  app.post('/api/ai-providers', { schema: { body: aiProviderSchema } }, async (request, reply) => {
    const data = request.body as z.infer<typeof aiProviderSchema>;
    const provider = await createAiProvider(data);
    await auditLogService.log({
      userId: getCurrentUserId(request),
      action: 'ai_provider_change',
      entity: 'ai_provider',
      entityId: provider.id,
      details: { op: 'create', name: provider.name },
      ip: request.ip,
      userAgent: request.headers['user-agent'],
    });
    return reply.status(201).send(provider);
  });

  // PUT /api/ai-providers/:id — update
  app.put(
    '/api/ai-providers/:id',
    {
      schema: {
        params: z.object({ id: z.string().min(1) }),
        body: aiProviderUpdateSchema,
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const data = request.body as z.infer<typeof aiProviderUpdateSchema>;

      try {
        const provider = await updateAiProvider(id, data);
        await auditLogService.log({
          userId: getCurrentUserId(request),
          action: 'ai_provider_change',
          entity: 'ai_provider',
          entityId: id,
          details: { op: 'update', name: provider.name },
          ip: request.ip,
          userAgent: request.headers['user-agent'],
        });
        return provider;
      } catch {
        return reply.status(404).send({ error: 'Provider not found' });
      }
    },
  );

  // POST /api/ai-providers/:id/activate — set active
  app.post(
    '/api/ai-providers/:id/activate',
    { schema: { params: z.object({ id: z.string().min(1) }) } },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      try {
        const provider = await setActiveAiProvider(id);
        await auditLogService.log({
          userId: getCurrentUserId(request),
          action: 'ai_provider_change',
          entity: 'ai_provider',
          entityId: id,
          details: { op: 'activate', name: provider.name },
          ip: request.ip,
          userAgent: request.headers['user-agent'],
        });
        return provider;
      } catch {
        return reply.status(404).send({ error: 'Provider not found' });
      }
    },
  );

  // POST /api/ai-providers/:id/test — test a saved provider
  app.post(
    '/api/ai-providers/:id/test',
    { schema: { params: z.object({ id: z.string().min(1) }) } },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      const provider = await prisma.aiProvider.findUnique({ where: { id } });
      if (!provider) {
        return reply.status(404).send({ error: 'Provider not found' });
      }

      const apiKey = await getDecryptedApiKey(id);
      if (!apiKey) {
        return reply.status(422).send({ ok: false, error: 'API key not configured' });
      }

      const result = await testConnection({
        baseUrl: provider.baseUrl,
        apiKey,
        model: provider.model,
      });

      await auditLogService.log({
        userId: getCurrentUserId(request),
        action: 'ai_provider_change',
        entity: 'ai_provider',
        entityId: id,
        details: {
          op: 'test',
          ok: result.ok,
          error: result.ok ? null : ((result as any).error ?? null),
        },
        ip: request.ip,
        userAgent: request.headers['user-agent'],
      });

      if (!result.ok) {
        return reply.status(422).send(result);
      }
      return result;
    },
  );

  // DELETE /api/ai-providers/:id — delete
  app.delete(
    '/api/ai-providers/:id',
    { schema: { params: z.object({ id: z.string().min(1) }) } },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      try {
        await deleteAiProvider(id);
        await auditLogService.log({
          userId: getCurrentUserId(request),
          action: 'ai_provider_change',
          entity: 'ai_provider',
          entityId: id,
          details: { op: 'delete' },
          ip: request.ip,
          userAgent: request.headers['user-agent'],
        });
        return reply.status(204).send();
      } catch {
        return reply.status(404).send({ error: 'Provider not found' });
      }
    },
  );
}
