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

interface EmployeeRecord {
  id: string;
  fullName: string;
  // Nullable: a spouse row (recordType "spouse") commonly has none, since
  // it never gets independent link/email delivery of its own.
  email: string | null;
  recordType: string;
}
interface ResetRecordResult {
  rawToken: string;
  cycleYear: number;
  employee: EmployeeRecord;
}

/**
 * Gives a record a new token and expiry and nothing else — the upload,
 * status, review and notes are all left exactly as they were. Used when a
 * link just needs replacing (it expired, or no plain-text copy was kept) so
 * that HR looking at a link, or rejecting a form, can never destroy what the
 * employee submitted. Compare resetRecordWithFreshToken, which also wipes
 * the submission and is only for an explicit "Resend".
 */
async function refreshTokenOnly(prisma: PrismaClient, physicalRecordId: string): Promise<ResetRecordResult> {
  const env = getEnv();
  const record = await prisma.physicalRecord.findUnique({ where: { id: physicalRecordId } });
  if (!record) {
    throw new Error(`No physical record found with id ${physicalRecordId}`);
  }
  const employee = await prisma.employee.findUnique({ where: { id: record.employeeId } });
  if (!employee) {
    throw new Error(`No employee found with id ${record.employeeId}`);
  }

  const { rawToken, tokenHash } = generateToken();
  await prisma.physicalRecord.update({
    where: { id: physicalRecordId },
    data: { tokenHash, rawToken, tokenExpiresAt: tokenExpiryDate(new Date(), env.TOKEN_EXPIRY_DAYS) },
  });
  return { rawToken, cycleYear: record.cycleYear, employee };
}

/**
 * Used only by an explicit "Resend": regenerates a fresh token for an
 * existing PhysicalRecord (invalidating the old one) and resets it to a
 * clean `sent` state — nothing uploaded yet, no email sent yet either
 * (callers decide separately whether to email it). Returns the previous
 * blob path so the caller can delete the now-unreferenced file.
 */
async function resetRecordWithFreshToken(
  prisma: PrismaClient,
  physicalRecordId: string
): Promise<ResetRecordResult & { previousBlobPath: string | null }> {
  const env = getEnv();
  const record = await prisma.physicalRecord.findUnique({ where: { id: physicalRecordId } });
  if (!record) {
    throw new Error(`No physical record found with id ${physicalRecordId}`);
  }
  const employee = await prisma.employee.findUnique({ where: { id: record.employeeId } });
  if (!employee) {
    throw new Error(`No employee found with id ${record.employeeId}`);
  }

  // Read before the update below so it is the file being discarded, not the cleared field.
  const previousBlobPath = record.uploadedBlobPath;

  const { rawToken, tokenHash } = generateToken();
  await prisma.physicalRecord.update({
    where: { id: physicalRecordId },
    data: {
      tokenHash,
      rawToken,
      tokenExpiresAt: tokenExpiryDate(new Date(), env.TOKEN_EXPIRY_DAYS),
      status: "sent",
      sentAt: null,
      receivedAt: null,
      completedAt: null,
      uploadedFileUrl: null,
      uploadedBlobPath: null,
      uploadedContentType: null,
      verificationResult: null,
      rejectionReason: null,
      reviewedBy: null,
      reviewedAt: null,
    },
  });

  return { rawToken, cycleYear: record.cycleYear, employee, previousBlobPath };
}

/**
 * Marks a record `completed`. This is the only path to `completed` — uploads
 * always land in `needs_review` and OCR never approves on its own. Shared by
 * the single-record and bulk "Approve" actions. Works the same for an employee's
 * own record or a spouse's own record — each is just a PhysicalRecord.
 *
 * Only a record that has an uploaded file and is awaiting review can be
 * approved: a `sent` record has nothing to approve (and a bulk "select all"
 * would otherwise happily mark never-uploaded rows complete), a `rejected`
 * one must be resubmitted first, and a `completed` one is already done.
 * Returns whether it approved, so callers can report skipped rows.
 */
export async function approveRecord(prisma: PrismaClient, physicalRecordId: string, reviewedBy: string): Promise<boolean> {
  const record = await prisma.physicalRecord.findUnique({ where: { id: physicalRecordId } });
  if (!record || !record.uploadedBlobPath) return false;
  // "received" is the legacy pre-Needs-Review name for an uploaded form.
  if (record.status !== "needs_review" && record.status !== "received") return false;

  await prisma.physicalRecord.update({
    where: { id: physicalRecordId },
    data: {
      status: "completed",
      completedAt: new Date(),
      reviewedBy,
      reviewedAt: new Date(),
      verificationResult: `Manually approved by ${reviewedBy}.`,
    },
  });
  return true;
}

export interface ResendLinkResult {
  emailSent: boolean;
  emailError?: string;
}

/**
 * Regenerates a fresh token for an existing PhysicalRecord (invalidating the
 * old one), resets it to a clean `sent` state, and re-sends the email.
 * Available regardless of current status: covers a lost/expired link, and
 * also doubles as "force a re-upload" for a needs_review case.
 *
 * A spouse's own record has no independent link/email of its own — the
 * spouse always submits through the linked primary employee's own upload
 * link — so for a spouse-owned physicalRecordId this resolves (and resets)
 * the primary's record for the same cycle instead, same as
 * getShareableLink. That does mean resending from either the employee's or
 * the spouse's row resets the one shared link/status they both depend on —
 * an accepted consequence of there being only one real link, not a bug.
 *
 * Checks for an email up front, before touching anything — a spouse's own
 * record commonly has none, and resetting (wiping received/completed
 * status back to "sent") is destructive, so a record with no one to notify
 * is left alone rather than reset and then just reported as unsent.
 */
export async function resendLink(
  prisma: PrismaClient,
  emailSender: EmailSender,
  physicalRecordId: string,
  // When given, the file the reset record no longer points at is deleted
  // (best-effort) instead of being left behind in storage with no database
  // reference.
  blobStorage?: BlobStorage
): Promise<ResendLinkResult> {
  const record = await prisma.physicalRecord.findUnique({ where: { id: physicalRecordId } });
  if (!record) {
    throw new Error(`No physical record found with id ${physicalRecordId}`);
  }
  const employee = await prisma.employee.findUnique({ where: { id: record.employeeId } });
  if (!employee) {
    throw new Error(`No employee found with id ${record.employeeId}`);
  }

  if (employee.recordType === "spouse" && employee.linkedEmployeeId) {
    const primaryRecord = await prisma.physicalRecord.findUnique({
      where: { employeeId_cycleYear: { employeeId: employee.linkedEmployeeId, cycleYear: record.cycleYear } },
    });
    if (primaryRecord) {
      return resendLink(prisma, emailSender, primaryRecord.id, blobStorage);
    }
  }

  if (!employee.email) {
    return { emailSent: false, emailError: "No email on file for this record." };
  }

  const env = getEnv();
  const { rawToken, cycleYear, previousBlobPath } = await resetRecordWithFreshToken(prisma, physicalRecordId);
  if (blobStorage && previousBlobPath) {
    await deleteBlobQuietly(blobStorage, previousBlobPath, "resendLink");
  }
  const link = `${env.APP_BASE_URL}/wellness-exam/${rawToken}`;
  try {
    await emailSender.send({ toEmail: employee.email, toName: employee.fullName, link, cycleYear });
    await prisma.physicalRecord.update({ where: { id: physicalRecordId }, data: { sentAt: new Date() } });
    return { emailSent: true };
  } catch (err) {
    const emailError = err instanceof Error ? err.message : String(err);
    console.error(`[resendLink] email send failed for record ${physicalRecordId} (${employee.email}):`, emailError);
    return { emailSent: false, emailError };
  }
}

export interface ShareableLinkResult {
  link: string;
  employeeName: string;
  // Nullable: a spouse row (recordType "spouse") commonly has none.
  employeeEmail: string | null;
  cycleYear: number;
  // True only when there was no usable existing token (none stored yet, or
  // it had expired) and a fresh one had to be generated — in which case any
  // link previously sent to the employee no longer works. False is the
  // common case: the employee's existing link is simply being shown again.
  regenerated: boolean;
  // "spouse" when physicalRecordId belongs to a spouse's own record — the
  // link/name/email above are already resolved to the linked primary
  // employee in that case (see below), so callers building a "your form" vs
  // "your spouse's form" email just need this flag, not the distinction
  // themselves.
  submitterRole: "employee" | "spouse";
}

/**
 * Returns the current upload link for HR to grab from the dashboard (Slack,
 * Teams, in person, etc.) — without regenerating it, so whatever link was
 * already emailed keeps working. Only falls back to generating (and thereby
 * invalidating) a fresh token when there's no usable one already: either
 * none stored (a record created before `rawToken` existed), or the stored
 * one has expired. That only replaces the link — the employee's upload and
 * its status are kept.
 *
 * A spouse's own record has no independent link/email of its own — the
 * spouse always submits (and resubmits) through the linked primary
 * employee's own upload link — so for a spouse-owned physicalRecordId this
 * resolves against the primary's record for the same cycle instead.
 */
export async function getShareableLink(prisma: PrismaClient, physicalRecordId: string): Promise<ShareableLinkResult> {
  const env = getEnv();
  const record = await prisma.physicalRecord.findUnique({ where: { id: physicalRecordId } });
  if (!record) {
    throw new Error(`No physical record found with id ${physicalRecordId}`);
  }
  const employee = await prisma.employee.findUnique({ where: { id: record.employeeId } });
  if (!employee) {
    throw new Error(`No employee found with id ${record.employeeId}`);
  }

  if (employee.recordType === "spouse" && employee.linkedEmployeeId) {
    const primaryRecord = await prisma.physicalRecord.findUnique({
      where: { employeeId_cycleYear: { employeeId: employee.linkedEmployeeId, cycleYear: record.cycleYear } },
    });
    if (primaryRecord) {
      const primaryResult = await getShareableLink(prisma, primaryRecord.id);
      return { ...primaryResult, submitterRole: "spouse" };
    }
  }

  if (record.rawToken && record.tokenExpiresAt.getTime() >= Date.now()) {
    return {
      link: `${env.APP_BASE_URL}/wellness-exam/${record.rawToken}`,
      employeeName: employee.fullName,
      employeeEmail: employee.email,
      cycleYear: record.cycleYear,
      regenerated: false,
      submitterRole: "employee",
    };
  }

  // No usable token: issue a new one, but keep everything the employee has
  // submitted — only the link changes.
  const refreshed = await refreshTokenOnly(prisma, physicalRecordId);
  return {
    link: `${env.APP_BASE_URL}/wellness-exam/${refreshed.rawToken}`,
    employeeName: refreshed.employee.fullName,
    employeeEmail: refreshed.employee.email,
    cycleYear: refreshed.cycleYear,
    regenerated: true,
    submitterRole: "employee",
  };
}

export interface RejectRecordResult {
  emailSent: boolean;
  emailError?: string;
}

/**
 * Marks a record `rejected` with a reason and emails whoever it belongs to
 * (the employee, or — for a spouse's own record — the employee, since the
 * spouse has no separate email/link of their own). Clears
 * receivedAt/completedAt so status/progress correctly show "not yet
 * received" until a corrected form comes in — but deliberately leaves the
 * uploaded file/blob alone so HR can still pull up what was rejected via
 * "View file". Reuses the existing link rather than invalidating it (same as
 * getShareableLink), so it can be fixed and resubmitted with the link
 * already on hand — only falls back to a fresh token if it expired.
 */
export async function rejectRecord(
  prisma: PrismaClient,
  emailSender: EmailSender,
  physicalRecordId: string,
  reason: string,
  reviewedBy: string
): Promise<RejectRecordResult> {
  const linkResult = await getShareableLink(prisma, physicalRecordId);

  await prisma.physicalRecord.update({
    where: { id: physicalRecordId },
    data: {
      status: "rejected",
      rejectionReason: reason,
      receivedAt: null,
      completedAt: null,
      reviewedBy,
      reviewedAt: new Date(),
    },
  });

  if (!linkResult.employeeEmail) {
    return { emailSent: false, emailError: "No email on file for this record." };
  }

  try {
    await emailSender.sendRejection({
      toEmail: linkResult.employeeEmail,
      toName: linkResult.employeeName,
      cycleYear: linkResult.cycleYear,
      reason,
      link: linkResult.link,
      submitterRole: linkResult.submitterRole,
    });
    return { emailSent: true };
  } catch (err) {
    const emailError = err instanceof Error ? err.message : String(err);
    console.error(`[rejectRecord] email send failed for record ${physicalRecordId} (${linkResult.employeeEmail}):`, emailError);
    return { emailSent: false, emailError };
  }
}

/** Best-effort blob delete: an orphaned file is low-stakes, so a storage hiccup is logged, not thrown. */
export async function deleteBlobQuietly(blobStorage: BlobStorage, blobPath: string, context: string): Promise<void> {
  try {
    await blobStorage.deleteForm(blobPath);
  } catch (err) {
    console.error(`[${context}] failed to delete blob ${blobPath}:`, err instanceof Error ? err.message : err);
  }
}

/** Deletes one employee's own records/blobs (not the Employee row itself) — shared by deleteEmployee below. */
async function purgeRecordsAndBlobs(prisma: PrismaClient, blobStorage: BlobStorage, employeeId: string): Promise<void> {
  const records = await prisma.physicalRecord.findMany({ where: { employeeId } });

  for (const record of records) {
    if (!record.uploadedBlobPath) continue;
    await deleteBlobQuietly(blobStorage, record.uploadedBlobPath, "deleteEmployee");
  }

  await prisma.physicalRecord.deleteMany({ where: { employeeId } });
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
