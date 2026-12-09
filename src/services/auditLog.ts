import type { PrismaClient } from "@prisma/client";

/**
 * What HR did. One row per affected person/record (a bulk action writes one
 * row each), so the trail answers "who did what to Jane Doe, when" directly.
 * Viewing an uploaded file is recorded separately in file_access_logs
 * (fileAccessLog.ts).
 */
export const AUDIT_ACTION_LABELS = {
  approve: "Approved form",
  reject: "Rejected form",
  resend: "Resent link (reset record)",
  get_link: "Viewed/shared link",
  export_csv: "Exported CSV",
  add_employee: "Added employee",
  add_spouse: "Added spouse",
  import_csv: "Imported CSV",
  deactivate: "Deactivated",
  reactivate: "Reactivated",
  delete_employee: "Deleted (permanently)",
} as const;

export type AuditAction = keyof typeof AUDIT_ACTION_LABELS;

export interface AuditEntry {
  // Email of the signed-in HR user.
  actor: string;
  action: AuditAction;
  // The person the action was about, by name at the time — kept as text
  // because the row it describes may be deleted.
  subject?: string | null;
  targetId?: string | null;
  cycleYear?: number | null;
  detail?: string | null;
}

// Columns are NVARCHAR(1000); a long free-text reason must not make the
// audit write itself fail.
function clip(value: string | null | undefined, max = 900): string | null {
  if (value == null) return null;
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * Writes one audit row. Never throws: an audit-table problem must not stop HR
 * from doing their work, but it is logged loudly so it can't go unnoticed.
 */
export async function recordAudit(prisma: PrismaClient, entry: AuditEntry): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        actor: entry.actor,
        action: entry.action,
        subject: clip(entry.subject),
        targetId: entry.targetId ?? null,
        cycleYear: entry.cycleYear ?? null,
        detail: clip(entry.detail),
      },
    });
  } catch (err) {
    console.error(`[audit] FAILED to record ${entry.action} by ${entry.actor}:`, err instanceof Error ? err.message : err);
  }
}

/** Name and cycle of the person a physical record belongs to, for audit rows about that record. */
export async function describeRecord(
  prisma: PrismaClient,
  physicalRecordId: string
): Promise<{ subject: string | null; cycleYear: number | null }> {
  try {
    const record = await prisma.physicalRecord.findUnique({ where: { id: physicalRecordId } });
    if (!record) return { subject: null, cycleYear: null };
    const employee = await prisma.employee.findUnique({ where: { id: record.employeeId } });
    return { subject: employee?.fullName ?? null, cycleYear: record.cycleYear };
  } catch {
    return { subject: null, cycleYear: null };
  }
}

export interface AuditRow {
  id: string;
  actor: string;
  action: string;
  subject: string | null;
  targetId: string | null;
  cycleYear: number | null;
  detail: string | null;
  createdAt: Date;
}

export async function listAudit(
  prisma: PrismaClient,
  options: { cycleYear?: number; action?: string; limit?: number } = {}
): Promise<AuditRow[]> {
  return prisma.auditLog.findMany({
    where: {
      ...(options.cycleYear ? { cycleYear: options.cycleYear } : {}),
      ...(options.action ? { action: options.action } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: options.limit ?? 300,
  });
}
