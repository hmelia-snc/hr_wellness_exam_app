import { describe, expect, it } from "vitest";
import { verifyPhysicalRecord, sweepUnverifiedRecords, OCR_UNAVAILABLE_NOTE } from "../src/services/verifyRecord.js";
import { createFakePrisma } from "./fakePrisma.js";
import { createFakeBlobStorage, createFakeFormVerifier } from "./fakes.js";

async function seedRecord(prisma: ReturnType<typeof createFakePrisma>, overrides: Partial<Record<string, unknown>> = {}) {
  const employee = await prisma.employee.upsert({
    where: { email: "verify-test@example.com" },
    create: { email: "verify-test@example.com", fullName: "Verify Test", cycleYear: 2026, active: true },
    update: {},
  });
  const record = {
    id: "rec-1",
    employeeId: employee.id,
    cycleYear: 2026,
    tokenHash: "unused-hash",
    tokenExpiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 30),
    status: "needs_review",
    uploadedBlobPath: "uploads/2026/rec-1/original.pdf",
    receivedAt: new Date(),
    ...overrides,
  };
  prisma._state.physicalRecords.push(record);
  return record;
}

describe("verifyPhysicalRecord", () => {
  it("records a passing result as a note without approving the record", async () => {
    const prisma = createFakePrisma();
    const record = await seedRecord(prisma, { status: "needs_review" });
    const verifier = createFakeFormVerifier({ result: { passed: true, summary: "looks good" } });

    await verifyPhysicalRecord(prisma as any, verifier, record.id, record.uploadedBlobPath, Buffer.from("pdf"), "application/pdf", 2026);

    const updated = prisma._state.physicalRecords.find((r: any) => r.id === record.id);
    expect(updated.status).toBe("needs_review");
    expect(updated.verificationResult).toBe("looks good");
    expect(updated.completedAt).toBeUndefined();
    expect(verifier.calls).toHaveLength(1);
  });

  it("records a failing result as a note and leaves the record in needs_review", async () => {
    const prisma = createFakePrisma();
    const record = await seedRecord(prisma, { status: "needs_review" });
    const verifier = createFakeFormVerifier({ result: { passed: false, summary: "no signature detected" } });

    await verifyPhysicalRecord(prisma as any, verifier, record.id, record.uploadedBlobPath, Buffer.from("pdf"), "application/pdf", 2026);

    const updated = prisma._state.physicalRecords.find((r: any) => r.id === record.id);
    expect(updated.status).toBe("needs_review");
    expect(updated.verificationResult).toBe("no signature detected");
  });

  it("does not overwrite the note or status of a record HR already approved", async () => {
    const prisma = createFakePrisma();
    const record = await seedRecord(prisma, { status: "completed", verificationResult: "Manually approved by hr@example.com." });
    const verifier = createFakeFormVerifier({ result: { passed: true, summary: "late OCR result" } });

    await verifyPhysicalRecord(prisma as any, verifier, record.id, record.uploadedBlobPath, Buffer.from("pdf"), "application/pdf", 2026);

    const updated = prisma._state.physicalRecords.find((r: any) => r.id === record.id);
    expect(updated.status).toBe("completed");
    expect(updated.verificationResult).toBe("Manually approved by hr@example.com.");
  });

  it("skips the update when a newer upload has superseded this one", async () => {
    const prisma = createFakePrisma();
    const record = await seedRecord(prisma);
    const staleBlobPath = record.uploadedBlobPath;
    const verifier = createFakeFormVerifier({ result: { passed: true, summary: "stale result" } });

    // Simulate a second upload landing before this (stale) verification resolves.
    // `current` is the same object reference `record` points to (fakePrisma
    // stores it directly), so mutating it here also changes what
    // `record.uploadedBlobPath` reads as — hence capturing staleBlobPath above.
    const current = prisma._state.physicalRecords.find((r: any) => r.id === record.id);
    current.uploadedBlobPath = "uploads/2026/rec-1/newer.pdf";
    current.status = "needs_review";

    await verifyPhysicalRecord(prisma as any, verifier, record.id, staleBlobPath, Buffer.from("pdf"), "application/pdf", 2026);

    const updated = prisma._state.physicalRecords.find((r: any) => r.id === record.id);
    expect(updated.status).toBe("needs_review");
    expect(updated.verificationResult).toBeUndefined();
  });

  it("logs and swallows an error instead of throwing when the verifier rejects", async () => {
    const prisma = createFakePrisma();
    const record = await seedRecord(prisma, { status: "needs_review" });
    const verifier = { verify: async () => { throw new Error("OCR service unavailable"); } };

    await expect(
      verifyPhysicalRecord(prisma as any, verifier, record.id, record.uploadedBlobPath, Buffer.from("pdf"), "application/pdf", 2026)
    ).resolves.toBeUndefined();

    const updated = prisma._state.physicalRecords.find((r: any) => r.id === record.id);
    expect(updated.status).toBe("needs_review");
  });
});

describe("verifyPhysicalRecord when the check itself fails", () => {
  it("leaves HR a note saying the automatic check could not run", async () => {
    const prisma = createFakePrisma();
    const record = await seedRecord(prisma, { status: "needs_review" });
    const verifier = createFakeFormVerifier({ throws: new Error("OCR service unavailable") });

    await verifyPhysicalRecord(prisma as any, verifier, record.id, record.uploadedBlobPath, Buffer.from("pdf"), "application/pdf", 2026);

    const updated = prisma._state.physicalRecords.find((r: any) => r.id === record.id);
    expect(updated.verificationResult).toBe(OCR_UNAVAILABLE_NOTE);
    expect(updated.status).toBe("needs_review");
  });

  it("does not put a failure note on a newer upload or an approved record", async () => {
    const prisma = createFakePrisma();
    const newer = await seedRecord(prisma, { status: "needs_review", uploadedBlobPath: "uploads/new.pdf" });
    const verifier = createFakeFormVerifier({ throws: new Error("boom") });
    await verifyPhysicalRecord(prisma as any, verifier, newer.id, "uploads/old.pdf", Buffer.from("pdf"), "application/pdf", 2026);
    expect(prisma._state.physicalRecords.find((r: any) => r.id === newer.id).verificationResult).toBeUndefined();

    const approved = await seedRecord(prisma, { id: "rec-ok", status: "completed", verificationResult: "Manually approved by hr." });
    await verifyPhysicalRecord(prisma as any, verifier, approved.id, approved.uploadedBlobPath, Buffer.from("pdf"), "application/pdf", 2026);
    expect(prisma._state.physicalRecords.find((r: any) => r.id === approved.id).verificationResult).toBe("Manually approved by hr.");
  });
});

describe("sweepUnverifiedRecords", () => {
  const longAgo = new Date(Date.now() - 60 * 60 * 1000);

  it("re-runs the check for an upload that never got a note, and only for those", async () => {
    const prisma = createFakePrisma();
    const blobStorage = createFakeBlobStorage();
    const lost = await seedRecord(prisma, { id: "lost", status: "needs_review", receivedAt: longAgo });
    await blobStorage.uploadForm(Buffer.from("pdf"), lost.uploadedBlobPath, "application/pdf");
    await seedRecord(prisma, { id: "noted", status: "needs_review", receivedAt: longAgo, verificationResult: "fine" });
    await seedRecord(prisma, { id: "fresh", status: "needs_review", receivedAt: new Date() });
    await seedRecord(prisma, { id: "approved", status: "completed", receivedAt: longAgo });
    const verifier = createFakeFormVerifier({ result: { passed: true, summary: "re-checked ok" } });

    const count = await sweepUnverifiedRecords(prisma as any, blobStorage, verifier);

    expect(count).toBe(1);
    expect(verifier.calls).toHaveLength(1);
    const byId = (id: string) => prisma._state.physicalRecords.find((r: any) => r.id === id);
    expect(byId("lost").verificationResult).toBe("re-checked ok");
    expect(byId("fresh").verificationResult).toBeUndefined();
    expect(byId("noted").verificationResult).toBe("fine");
  });

  it("marks a record whose file can't be read instead of leaving it looking unchecked", async () => {
    const prisma = createFakePrisma();
    await seedRecord(prisma, { id: "missing-blob", status: "needs_review", receivedAt: longAgo });
    const verifier = createFakeFormVerifier({ result: { passed: true, summary: "x" } });

    const count = await sweepUnverifiedRecords(prisma as any, createFakeBlobStorage(), verifier);

    expect(count).toBe(0);
    expect(prisma._state.physicalRecords.find((r: any) => r.id === "missing-blob").verificationResult).toBe(OCR_UNAVAILABLE_NOTE);
  });
});
