// HR's decisions on an uploaded form: approve it or send it back.
// (Roster: roster.ts. Links: links.ts.)
import type { PrismaClient } from "@prisma/client";
import type { EmailSender } from "../lib/email/types.js";
import { isApprovableStatus } from "../lib/status.js";
import { getShareableLink } from "./links.js";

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
  if (!isApprovableStatus(record.status)) return false;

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

