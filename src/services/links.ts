// The upload link for a record: sending it, resending it, showing it to HR.
// (Roster: roster.ts. Approve/reject: review.ts.)
import type { PrismaClient } from "@prisma/client";
import { generateToken, tokenExpiryDate } from "../lib/token.js";
import type { EmailSender } from "../lib/email/types.js";
import type { BlobStorage } from "../lib/blobStorage.js";
import { getEnv } from "../config/env.js";
import { deleteBlobQuietly } from "./roster.js";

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

