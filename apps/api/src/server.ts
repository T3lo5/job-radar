import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import { matchLabelFor, MATCH_LABELS, type MatchScore } from '@job-radar/shared';
import { prisma } from './db/prisma.js';
import { redis } from './db/redis.js';
import { profileRoutes } from './routes/profile.js';
import { settingsRoutes } from './routes/settings.js';
import { setupRoutes } from './routes/setup.js';
import { authRoutes } from './routes/auth.js';
import { authGuard } from './plugins/auth-guard.js';
import { adminRoutes } from './routes/admin.js';
import { jobsRoutes } from './routes/jobs.js';
import { resumeRoutes } from './routes/resumes.js';
import { aiRoutes } from './routes/ai.js';
import { aiProviderRoutes } from './routes/ai-providers.js';
import { applicationRoutes } from './routes/applications.js';
import { notificationRoutes } from './routes/notifications.js';
import { reportRoutes } from './routes/reports.js';
import { analyticsRoutes } from './routes/analytics.js';
import { cvOptimizerRoutes } from './routes/cv-optimizer.js';
import { pdfExportRoutes } from './routes/pdf-export.js';
import { auditLogRoutes } from './routes/audit.js';
import {
  createJobCollectionWorker,
  setupCronSchedule,
  jobCollectionQueue,
} from './workers/job-collection.js';
import { createProcessingWorker, processingQueue } from './workers/processing.js';
import { startTelegramBot, stopTelegramBot } from './services/telegram-bot.js';
import { settingsService } from './services/settings-service.js';
import { getEnv } from './config/env.js';
import {
  GLOBAL_RATE_LIMIT,
  authRateLimitFor,
  parseTrustProxy,
  rateLimitErrorResponse,
  resolveCorsOrigins,
} from './config/http-security.js';

const env = getEnv();

const matchLabelParams = z.object({
  score: z.coerce.number().int().min(0).max(100),
});

const PORT = env.APP_PORT;
const HOST = env.APP_HOST;

async function buildServer() {
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
    },
    // Atrás do nginx, sem isto `request.ip` é sempre o IP do proxy e o rate
    // limit vira um bucket único para todo mundo.
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    genReqId: () => `req-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Sem este handler, o fallback do Fastify devolve `error.message` crua ao
  // cliente — incluindo mensagens de banco e o corpo de resposta do provedor
  // de IA. Erros de validação são seguros de expor; o resto é logado com
  // reqId e devolvido genérico.
  app.setErrorHandler((error, request, reply) => {
    const err = error as unknown as { validation?: unknown; statusCode?: number };

    if (err.validation) {
      return reply.status(400).send({
        error: 'Dados inválidos',
        details: err.validation,
      });
    }

    if (err.statusCode === 429) {
      return reply.status(429).send({ error: 'Muitas requisições. Tente novamente em instantes.' });
    }

    request.log.error({ err: error, reqId: request.id, url: request.url }, 'erro não tratado');

    const status =
      err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    return reply.status(status).send({
      error:
        status === 500 ? 'Erro interno do servidor' : 'Não foi possível processar a requisição',
    });
  });

  await app.register(cookie);

  // CORS: antes era `origin: true`, que reflete qualquer origem. Como o login
  // usa cookie, a origem precisa ser explícita e credenciais habilitadas —
  // browser não envia cookie para origem coringa. Em produção, lista vazia
  // falha o boot (`resolveCorsOrigins`); em dev, só localhost.
  await app.register(cors, {
    origin: resolveCorsOrigins(env.CORS_ORIGINS, env.NODE_ENV),
    credentials: true,
  });

  // Limites por rota de auth: 20/min em `/api/auth/*` e 5/min em
  // login/signup/setup (definido na própria rota; o plugin respeita o mais
  // restritivo). Sem isto, brute force cabia no limite global de 100/min.
  //
  // Precisa ser registrado ANTES do @fastify/rate-limit: ele lê
  // `route.config.rateLimit` em um `onRoute` próprio, e hooks `onRoute` rodam
  // na ordem de registro — se o nosso viesse depois, a rota já teria sido
  // capturada com o limite global.
  app.addHook('onRoute', (route) => {
    const rule = authRateLimitFor(route.url);
    if (!rule) return;
    route.config ??= {};
    route.config.rateLimit ??= rule;
  });

  await app.register(rateLimit, {
    ...GLOBAL_RATE_LIMIT,
    redis,
    // IP real (respeitando `trustProxy`): cada cliente atrás do nginx tem o
    // próprio bucket.
    keyGenerator: (request) => request.ip,
    errorResponseBuilder: (_request, context) => rateLimitErrorResponse(context),
  });

  await app.register(multipart, {
    limits: { fileSize: 10 * 1024 * 1024 },
  });

  // Rotas de auth com limite próprio: 20/min em `/api/auth/*` e 5/min em
  // login/signup/setup (definido na própria rota; o plugin respeita o mais
  // restritivo). O `onRoute` está registrado acima, antes do plugin.
  await app.register(authRoutes);
  await app.register(profileRoutes);
  await app.register(settingsRoutes);
  await app.register(setupRoutes);
  await app.register(adminRoutes);
  await app.register(jobsRoutes);
  await app.register(resumeRoutes);
  await app.register(aiRoutes);
  await app.register(aiProviderRoutes);
  await app.register(applicationRoutes);
  await app.register(notificationRoutes);
  await app.register(reportRoutes);
  await app.register(analyticsRoutes);
  await app.register(cvOptimizerRoutes);
  await app.register(pdfExportRoutes);
  await app.register(auditLogRoutes);

  // A guarda vem depois das rotas: o hook global precisa existir, e as rotas
  // públicas de auth/setup são liberadas por prefixo dentro do próprio guard.
  await authGuard(app);
  app.get('/health', async () => ({
    status: 'ok',
    service: 'job-radar-api',
    timestamp: new Date().toISOString(),
  }));

  app.get('/health/ready', async (_request, reply) => {
    const checks: Record<string, { ok: boolean }> = {};

    try {
      await prisma.$queryRaw`SELECT 1`;
      checks.postgres = { ok: true };
    } catch {
      // Mensagem crua do Prisma pode expor host/credenciais parciais: só o ok
      // vai na resposta, o detalhe fica no log.
      checks.postgres = { ok: false };
      _request.log.error('health/ready: postgres indisponível');
    }

    try {
      const pong = await redis.ping();
      checks.redis = { ok: pong === 'PONG' };
    } catch {
      checks.redis = { ok: false };
      _request.log.error('health/ready: redis indisponível');
    }

    const allOk = Object.values(checks).every((c) => c.ok);
    return reply.status(allOk ? 200 : 503).send({
      status: allOk ? 'ok' : 'degraded',
      checks,
      timestamp: new Date().toISOString(),
    });
  });

  app.get(
    '/match/:score/label',
    {
      schema: {
        params: matchLabelParams,
      },
    },
    async (request) => {
      const { score } = request.params;
      const n = score as MatchScore;
      const label = matchLabelFor(n);
      const visual = MATCH_LABELS[label];
      return { score: n, label, labelText: visual.label, emoji: visual.emoji };
    },
  );

  return app;
}

async function main() {
  const app = await buildServer();

  // Ticket 23: o cache L2 antigo guardava valores decifrados. Limpa o plaintext
  // das chaves legadas antes de qualquer leitura; falha aqui não impede o boot.
  await settingsService
    .purgeLegacyCache()
    .then((removidas) => {
      if (removidas > 0) {
        app.log.info({ removidas }, 'cache legado de settings (texto claro) removido');
      }
    })
    .catch((err) => app.log.warn({ err }, 'não foi possível limpar o cache legado de settings'));

  const worker = createJobCollectionWorker();
  const processingWorker = createProcessingWorker();
  await setupCronSchedule();

  worker.on('error', (err) => {
    app.log.error({ err }, 'Job collection worker error');
  });

  processingWorker.on('error', (err) => {
    app.log.error({ err }, 'Processing worker error');
  });

  app.log.info('Job collection worker started');
  app.log.info('Processing worker started');

  // Start Telegram bot
  await startTelegramBot();

  // Encerramento gracioso.
  //
  // Sem isto, um `docker restart`/deploy mata o processo no meio de um job:
  // os workers BullMQ são cortados e as vagas ficam travadas em MATCHING/
  // ANALYZING para sempre, sem fila de reprocessamento. Fechar na ordem
  // certa dá tempo de o job corrente terminar.
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'encerrando...');

    // Ordem: para de aceitar trabalho, deixa o corrente terminar, e só então
    // fecha as conexões.
    await app.close().catch((err) => app.log.warn({ err }, 'erro ao fechar app'));
    await processingWorker
      .close()
      .catch((err) => app.log.warn({ err }, 'erro ao fechar processingWorker'));
    await worker.close().catch((err) => app.log.warn({ err }, 'erro ao fechar worker'));
    await processingQueue
      .close()
      .catch((err) => app.log.warn({ err }, 'erro ao fechar processingQueue'));
    await jobCollectionQueue
      .close()
      .catch((err) => app.log.warn({ err }, 'erro ao fechar jobCollectionQueue'));
    await stopTelegramBot().catch((err) => app.log.warn({ err }, 'erro ao parar telegram bot'));
    await prisma.$disconnect().catch((err) => app.log.warn({ err }, 'erro ao desconectar prisma'));
    redis.disconnect();

    app.log.info('encerrado com sucesso');
    process.exit(0);
  };

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      void shutdown(signal);
    });
  }

  try {
    await app.listen({ port: PORT, host: HOST });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

main().catch((err) => {
  // Sem isto, uma falha no boot vira unhandledRejection silencioso.
  console.error('Falha ao iniciar o Job Radar:', err);
  process.exit(1);
});
