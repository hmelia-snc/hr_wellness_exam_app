import type { PrismaClient } from "@prisma/client";
import type { FormVerifier } from "../lib/verification/types.js";

/**
 * Runs OCR-based verification for a just-uploaded form and records the
 * outcome as a note for HR on the record. It never changes the record's
 * status: every upload lands in `needs_review` (set by the upload route) and
 * only an HR approval moves it to `completed`. Called fire-and-forget from
 * the upload route (real OCR calls take a few seconds — the employee's
 * request shouldn't wait on that), so failures are logged here rather than
 * thrown to a caller that's long gone.
 *
 * Guards against a race where the employee re-uploads a newer file while
 * this is still running: only writes the note if `blobPath` still matches
 * the record's current uploadedBlobPath. Also leaves a record alone if HR
 * has already approved it, so a slow OCR run can't overwrite that note.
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
      data: { verificationResult: result.summary },
    });
  } catch (err) {
    console.error(`[verifyPhysicalRecord] verification failed for record ${recordId}:`, err instanceof Error ? err.message : err);
  }
}
