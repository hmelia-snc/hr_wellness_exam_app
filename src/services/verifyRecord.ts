import type { PrismaClient } from "@prisma/client";
import type { FormVerifier } from "../lib/verification/types.js";
import type { BlobStorage } from "../lib/blobStorage.js";

/** Shown to HR when the automatic check couldn't run, so a missing note never looks like "nothing to flag". */
export const OCR_UNAVAILABLE_NOTE = "Automatic check could not run — please review this file yourself.";

/**
 * Writes a note for HR on the record — but only if `blobPath` is still the
 * record's current upload (a newer upload makes this result stale) and HR
 * hasn't approved it meanwhile (so a slow run can't overwrite that note).
 */
async function writeNoteIfCurrent(prisma: PrismaClient, recordId: string, blobPath: string, note: string): Promise<void> {
  const current = await prisma.physicalRecord.findUnique({ where: { id: recordId } });
  if (!current || current.uploadedBlobPath !== blobPath) {
    console.log(`[verifyPhysicalRecord] record ${recordId} superseded by a newer upload — skipping stale result.`);
    return;
  }

  if (current.status === "completed") {
    console.log(`[verifyPhysicalRecord] record ${recordId} already approved by HR — not overwriting its note.`);
    return;
  }

  await prisma.physicalRecord.update({
    where: { id: recordId },
    data: { verificationResult: note },
  });
}

/**
 * Runs OCR-based verification for a just-uploaded form and records the
 * outcome as a note for HR on the record. It never changes the record's
 * status: every upload lands in `needs_review` (set by the upload route) and
 * only an HR approval moves it to `completed`. Called fire-and-forget from
 * the upload route (real OCR calls take a few seconds — the employee's
 * request shouldn't wait on that), so failures are handled here rather than
 * thrown to a caller that's long gone. A failure is logged AND written as a
 * note on the record, so HR can tell "the check didn't run" from "the check
 * found nothing".
 */
export async function verifyPhysicalRecord(
  prisma: PrismaClient,
  formVerifier: FormVerifier,
  recordId: string,
  blobPath: string,
  buffer: Buffer,
  contentType: string,
  cycleYear: number
): Promise<void> {
  try {
    const result = await formVerifier.verify(buffer, contentType, cycleYear);
    await writeNoteIfCurrent(prisma, recordId, blobPath, result.summary);
  } catch (err) {
    console.error(`[verifyPhysicalRecord] verification failed for record ${recordId}:`, err instanceof Error ? err.message : err);
    try {
      await writeNoteIfCurrent(prisma, recordId, blobPath, OCR_UNAVAILABLE_NOTE);
    } catch (noteErr) {
      console.error(
        `[verifyPhysicalRecord] could not record the failure note for ${recordId}:`,
        noteErr instanceof Error ? noteErr.message : noteErr
      );
    }
  }
}

export interface SweepOptions {
  // Only records received at least this long ago are considered, so a check
  // that is still running for a fresh upload isn't started a second time.
  olderThanMs?: number;
  // Bounds one sweep (OCR is a paid call).
  limit?: number;
}

/**
 * Re-runs the automatic check for uploads that never got a note. OCR runs in
 * this process after the upload response, so a restart or deploy in those few
 * seconds silently drops it; failures now leave a note, so a record in
 * `needs_review` with a file and no note at all means the work was lost.
 * Returns how many records were re-checked.
 */
export async function sweepUnverifiedRecords(
  prisma: PrismaClient,
  blobStorage: BlobStorage,
  formVerifier: FormVerifier,
  options: SweepOptions = {}
): Promise<number> {
  const cutoff = new Date(Date.now() - (options.olderThanMs ?? 5 * 60 * 1000));
  const records = await prisma.physicalRecord.findMany({
    where: {
      status: "needs_review",
      verificationResult: null,
      uploadedBlobPath: { not: null },
      receivedAt: { lt: cutoff },
    },
    orderBy: { receivedAt: "asc" },
    take: options.limit ?? 25,
  });

  let rechecked = 0;
  for (const record of records) {
    if (!record.uploadedBlobPath) continue;
    try {
      const buffer = await blobStorage.downloadForm(record.uploadedBlobPath);
      await verifyPhysicalRecord(
        prisma,
        formVerifier,
        record.id,
        record.uploadedBlobPath,
        buffer,
        record.uploadedContentType ?? "application/pdf",
        record.cycleYear
      );
      rechecked++;
    } catch (err) {
      // The file couldn't even be read: say so on the record instead of
      // leaving it looking unchecked forever.
      console.error(`[sweepUnverifiedRecords] could not re-check record ${record.id}:`, err instanceof Error ? err.message : err);
      try {
        await prisma.physicalRecord.update({ where: { id: record.id }, data: { verificationResult: OCR_UNAVAILABLE_NOTE } });
      } catch (noteErr) {
        console.error(`[sweepUnverifiedRecords] could not annotate record ${record.id}:`, noteErr instanceof Error ? noteErr.message : noteErr);
      }
    }
  }
  return rechecked;
}
