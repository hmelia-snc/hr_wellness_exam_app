// Who is on a cycle's census: adding/updating employees and spouses, and
// removing them. (Links and emails: links.ts. Approve/reject: review.ts.)
import type { PrismaClient } from "@prisma/client";
import { generateToken, tokenExpiryDate } from "../lib/token.js";
import type { EmailSender } from "../lib/email/types.js";
import type { BlobStorage } from "../lib/blobStorage.js";
import { getEnv } from "../config/env.js";

export interface UpsertEmployeeInput {
  fullName: string;
  email: string;
  employeeIdExternal?: string;
  cycleYear: number;
}

export interface UpsertEmployeeResult {
  employeeId: string;
  recordCreated: boolean;
  emailSent: boolean;
  emailError?: string;
}

/**
 * Upserts one employee by (email, cycleYear) — each cycle has its own census,
 * so the same person is a separate row in each cycle — and, unless a record
 * already exists, creates a fresh token + record and emails the link.
 * Shared by both the CSV bulk importer (importCycle.ts) and the dashboard's
 * single-employee "Add" action.
 */
export async function upsertEmployeeAndSendLink(
  prisma: PrismaClient,
  emailSender: EmailSender,
  input: UpsertEmployeeInput
): Promise<UpsertEmployeeResult> {
  const env = getEnv();

  // Not a plain prisma.employee.upsert({ where: { email } }) — email is only
  // unique among recordType="employee" rows within one cycle (a spouse may
  // share its employee's email, and the same person has a row in every
  // cycle), so a lookup keyed on email alone could match a same-email spouse
  // row or last year's row instead of this cycle's employee.
  const existingEmployee = await prisma.employee.findFirst({
    where: { email: input.email, cycleYear: input.cycleYear, recordType: "employee" },
  });
  const employee = existingEmployee
    ? await prisma.employee.update({
        where: { id: existingEmployee.id },
        data: {
          fullName: input.fullName,
          employeeIdExternal: input.employeeIdExternal,
          active: true,
        },
      })
    : await prisma.employee.create({
        data: {
          email: input.email,
          fullName: input.fullName,
          employeeIdExternal: input.employeeIdExternal,
          cycleYear: input.cycleYear,
          active: true,
        },
      });

  // If this employee already has a linked spouse roster row (recordType
  // "spouse"), make sure it has a PhysicalRecord too — e.g. a re-run needs
  // to catch it up. Idempotent, and deliberately runs regardless of whether
  // the employee's own record below already exists.
  const linkedSpouse = await prisma.employee.findFirst({ where: { recordType: "spouse", linkedEmployeeId: employee.id } });
  if (linkedSpouse) {
    await ensureSpousePhysicalRecordForCycle(prisma, linkedSpouse.id, input.cycleYear);
  }

  const existingRecord = await prisma.physicalRecord.findUnique({
    where: { employeeId_cycleYear: { employeeId: employee.id, cycleYear: input.cycleYear } },
  });

  if (existingRecord) {
    return { employeeId: employee.id, recordCreated: false, emailSent: false };
  }

  const { rawToken, tokenHash } = generateToken();
  const record = await prisma.physicalRecord.create({
    data: {
      employeeId: employee.id,
      cycleYear: input.cycleYear,
      tokenHash,
      rawToken,
      tokenExpiresAt: tokenExpiryDate(new Date(), env.TOKEN_EXPIRY_DAYS),
      status: "sent",
    },
  });

  const link = `${env.APP_BASE_URL}/wellness-exam/${rawToken}`;
  try {
    await emailSender.send({
      // input.email, not employee.email: this function is only ever for a
      // regular employee row (UpsertEmployeeInput.email is required), so
      // the value we just upserted with is guaranteed non-null — unlike
      // the roundtripped Employee.email column, which is nullable to allow
      // an email-less spouse row.
      toEmail: input.email,
      toName: employee.fullName,
      link,
      cycleYear: input.cycleYear,
    });
    await prisma.physicalRecord.update({ where: { id: record.id }, data: { sentAt: new Date() } });
    return { employeeId: employee.id, recordCreated: true, emailSent: true };
  } catch (err) {
    const emailError = err instanceof Error ? err.message : String(err);
    console.error(`[upsertEmployeeAndSendLink] email send failed for ${employee.email}:`, emailError);
    return { employeeId: employee.id, recordCreated: true, emailSent: false, emailError };
  }
}

export interface EnsureSpouseRecordResult {
  physicalRecordId: string;
  recordCreated: boolean;
}

/**
 * Idempotent get-or-create of a spouse's own PhysicalRecord for a cycle
 * year — the same "one record per employee per cycle" shape a regular
 * employee gets from upsertEmployeeAndSendLink, minus the email: the
 * spouse has no independent link/login of their own, so this just needs
 * *some* valid token to satisfy the schema (tokenHash is unique, non-null)
 * — it's never emailed or otherwise exposed. The spouse's actual upload
 * still comes in through the primary employee's own link (see
 * physical.ts), which resolves this record to write the file/status to.
 */
export async function ensureSpousePhysicalRecordForCycle(
  prisma: PrismaClient,
  spouseEmployeeId: string,
  cycleYear: number
): Promise<EnsureSpouseRecordResult> {
  const existing = await prisma.physicalRecord.findUnique({
    where: { employeeId_cycleYear: { employeeId: spouseEmployeeId, cycleYear } },
  });
  if (existing) {
    return { physicalRecordId: existing.id, recordCreated: false };
  }

  const env = getEnv();
  const { rawToken, tokenHash } = generateToken();
  const record = await prisma.physicalRecord.create({
    data: {
      employeeId: spouseEmployeeId,
      cycleYear,
      tokenHash,
      rawToken,
      tokenExpiresAt: tokenExpiryDate(new Date(), env.TOKEN_EXPIRY_DAYS),
      status: "sent",
      sentAt: new Date(),
    },
  });
  return { physicalRecordId: record.id, recordCreated: true };
}

export interface UpsertSpouseInput {
  fullName: string;
  email?: string;
  employeeIdExternal?: string;
  // The primary employee's row. The spouse takes that row's cycleYear — a
  // spouse always belongs to the same cycle census as its employee.
  linkedEmployeeId: string;
}

export interface UpsertSpouseResult {
  employeeId: string;
  recordCreated: boolean;
}

/**
 * Creates or updates the spouse's own roster row (recordType "spouse",
 * linked back to the primary employee) and ensures its PhysicalRecord for
 * the given cycle year. Unlike upsertEmployeeAndSendLink, there's no email
 * to upsert by — a spouse row commonly has none — so the natural key is
 * "the one spouse row already linked to this employee" instead (enforced
 * by linkedEmployeeId being @unique in the schema, at most one per
 * employee).
 */
export async function upsertSpouseRecord(prisma: PrismaClient, input: UpsertSpouseInput): Promise<UpsertSpouseResult> {
  const primary = await prisma.employee.findUnique({ where: { id: input.linkedEmployeeId } });
  if (!primary) {
    throw new Error(`No employee found with id ${input.linkedEmployeeId}`);
  }
  const cycleYear = primary.cycleYear;

  const existingSpouse = await prisma.employee.findUnique({ where: { linkedEmployeeId: input.linkedEmployeeId } });

  const employee = existingSpouse
    ? await prisma.employee.update({
        where: { id: existingSpouse.id },
        data: {
          fullName: input.fullName,
          email: input.email,
          employeeIdExternal: input.employeeIdExternal,
          active: true,
        },
      })
    : await prisma.employee.create({
        data: {
          fullName: input.fullName,
          email: input.email,
          employeeIdExternal: input.employeeIdExternal,
          active: true,
          recordType: "spouse",
          linkedEmployeeId: input.linkedEmployeeId,
          cycleYear,
        },
      });

  const { recordCreated } = await ensureSpousePhysicalRecordForCycle(prisma, employee.id, cycleYear);
  return { employeeId: employee.id, recordCreated };
}

/** Best-effort blob delete: an orphaned file is low-stakes, so a storage hiccup is logged, not thrown. */
export async function deleteBlobQuietly(blobStorage: BlobStorage, blobPath: string, context: string): Promise<void> {
  try {
    await blobStorage.deleteForm(blobPath);
  } catch (err) {
    console.error(`[${context}] failed to delete blob ${blobPath}:`, err instanceof Error ? err.message : err);
  }
}

/**
 * Full purge: deletes the employee row, its physical_records, and any
 * uploaded blobs. An employee row belongs to a single cycle (each cycle has
 * its own census), so this removes the person from that cycle only — their
 * rows in other cycles are untouched.
 *
 * The database rows go in one transaction, so a failure part-way can't leave
 * an employee without its records (or the reverse). Blobs are deleted only
 * after that succeeds, so a database failure never loses a file that is still
 * referenced; blob deletion itself is best-effort — an orphaned blob is
 * low-stakes, a delete stuck behind a flaky storage call isn't, so failures
 * are logged, not thrown. Irreversible; the caller is responsible for
 * confirming with the user.
 *
 * If this employee has a linked spouse roster row (recordType "spouse"),
 * that gets fully purged too — deleting the "family unit" together rather
 * than leaving an orphaned spouse row pointing at a now-gone employee.
 * Deleting a spouse row directly (not its primary) just purges that one
 * row, unchanged.
 *
 * Returns false (and does nothing) when the employee no longer exists —
 * e.g. a bulk delete that selected both an employee and their spouse, where
 * deleting the employee already took the spouse with it.
 */
export async function deleteEmployee(prisma: PrismaClient, blobStorage: BlobStorage, employeeId: string): Promise<boolean> {
  const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
  if (!employee) return false;

  const linkedSpouse = await prisma.employee.findFirst({ where: { recordType: "spouse", linkedEmployeeId: employeeId } });
  const rowIds = linkedSpouse ? [linkedSpouse.id, employeeId] : [employeeId];

  const records = await prisma.physicalRecord.findMany({ where: { employeeId: { in: rowIds } } });
  const blobPaths = records.map((r) => r.uploadedBlobPath).filter((path): path is string => Boolean(path));

  // The spouse's rows first: its employee link points at the primary.
  await prisma.$transaction([
    ...(linkedSpouse
      ? [
          prisma.physicalRecord.deleteMany({ where: { employeeId: linkedSpouse.id } }),
          prisma.employee.delete({ where: { id: linkedSpouse.id } }),
        ]
      : []),
    prisma.physicalRecord.deleteMany({ where: { employeeId } }),
    prisma.employee.delete({ where: { id: employeeId } }),
  ]);

  for (const blobPath of blobPaths) {
    await deleteBlobQuietly(blobStorage, blobPath, "deleteEmployee");
  }
  return true;
}
