import { prisma } from '../db/prisma.js';

export type AuditAction =
  | 'export_data'
  | 'delete_data'
  | 'application_status_change'
  | 'settings_change'
  | 'resume_upload'
  | 'resume_delete'
  | 'cv_optimize'
  | 'cover_letter_generate'
  | 'ai_provider_change'
  | 'telegram_configure'
  | 'cron_change'
  | 'source_toggle';

export interface LogAuditInput {
  userId: string;
  action: AuditAction;
  entity?: string;
  entityId?: string;
  details?: Record<string, unknown>;
  ip?: string;
  userAgent?: string;
}

export interface ListAuditLogsInput {
  userId: string;
  action?: AuditAction;
  entity?: string;
  page?: number;
  limit?: number;
}

export interface AuditLogEntry {
  id: string;
  action: string;
  entity: string | null;
  entityId: string | null;
  details: Record<string, unknown> | null;
  ip: string | null;
  userAgent: string | null;
  createdAt: Date;
}

export class AuditLogService {
  async log(input: LogAuditInput): Promise<void> {
    await prisma.auditLog.create({
      data: {
        userId: input.userId,
        action: input.action,
        entity: input.entity ?? null,
        entityId: input.entityId ?? null,
        ...(input.details !== undefined ? { details: input.details as any } : {}),
        ip: input.ip ?? null,
        userAgent: input.userAgent ?? null,
      },
    });
  }

  async list(input: ListAuditLogsInput): Promise<{ data: AuditLogEntry[]; total: number }> {
    const page = input.page ?? 1;
    const limit = Math.min(input.limit ?? 20, 100);
    const skip = (page - 1) * limit;

    const where: Record<string, unknown> = { userId: input.userId };
    if (input.action) where.action = input.action;
    if (input.entity) where.entity = input.entity;

    const [rows, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.auditLog.count({ where }),
    ]);

    return {
      data: rows.map((r) => ({
        id: r.id,
        action: r.action,
        entity: r.entity,
        entityId: r.entityId,
        details: r.details as Record<string, unknown> | null,
        ip: r.ip,
        userAgent: r.userAgent,
        createdAt: r.createdAt,
      })),
      total,
    };
  }
}

export const auditLogService = new AuditLogService();
