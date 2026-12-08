import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/server.js";
import { generateToken } from "../src/lib/token.js";
import { createFakePrisma } from "./fakePrisma.js";
import { createFakeBlobStorage, createFakeEmailSender, createFakeFormVerifier } from "./fakes.js";

function daysFromNow(days: number): Date {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date;
}

async function seedRecord(
  prisma: ReturnType<typeof createFakePrisma>,
  overrides: Partial<Record<string, unknown>> = {},
  employeeOverrides: Partial<Record<string, unknown>> = {}
) {
  const employee = await prisma.employee.upsert({
    where: { email: "physical-test@example.com" },
    create: { email: "physical-test@example.com", fullName: "Physical Test", active: true, ...employeeOverrides },
    update: { ...employeeOverrides },
  });
  const { rawToken, tokenHash } = generateToken();
  const record = {
    id: "rec-1",
    employeeId: employee.id,
    cycleYear: 2026,
    tokenHash,
    tokenExpiresAt: daysFromNow(10),
    status: "sent",
    ...overrides,
  };
  prisma._state.physicalRecords.push(record);
  return { rawToken, record, employee };
}

describe("GET /wellness-exam/:token", () => {
  it("404s with a generic message for an unknown token", async () => {
    const prisma = createFakePrisma();
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get("/wellness-exam/not-a-real-token");
    expect(res.status).toBe(404);
    expect(res.text).toMatch(/couldn't find this link/i);
  });

  it("returns 410 for an expired token", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma, { tokenExpiresAt: daysFromNow(-1) });
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get(`/wellness-exam/${rawToken}`);
    expect(res.status).toBe(410);
    expect(res.text).toMatch(/expired/i);
  });

  it("shows a blocked page with no upload form once completed", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma, { status: "completed" });
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get(`/wellness-exam/${rawToken}`);
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/already been completed/i);
    expect(res.text).not.toContain("<form");
  });

  it("shows download links and an upload form for a valid sent record", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma, { status: "sent" });
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get(`/wellness-exam/${rawToken}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain(`/wellness-exam/${encodeURIComponent(rawToken)}/download?lang=en`);
    expect(res.text).toContain(`/wellness-exam/${encodeURIComponent(rawToken)}/download?lang=es`);
    expect(res.text).toContain("<form");
  });

  // Regression coverage for a real production incident: this token lookup
  // runs on every single employee-facing page load and had no try/catch, so
  // a transient database error (Azure SQL connection reset) became an
  // unhandled promise rejection and crashed the whole Node process — taking
  // every other in-flight request down with it, not just this one.
  it("returns a 500 instead of crashing the process when the token lookup fails", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma, { status: "sent" });
    prisma.physicalRecord.findUnique = async () => {
      throw new Error("Can't reach database server");
    };
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get(`/wellness-exam/${rawToken}`);
    expect(res.status).toBe(500);
  });
});

describe("employee page after a rejection, and upload problems", () => {
  it("shows the rejection reason (in both languages) instead of printing 'undefined'", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma, { status: "rejected", rejectionReason: "Signature is missing" });
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get(`/wellness-exam/${rawToken}`);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain("undefined");
    expect(res.text).toContain("HR could not accept your form.");
    expect(res.text).toContain("Reason: Signature is missing");
    expect(res.text).toContain("Motivo: Signature is missing");
    expect(res.text).toContain('type="file"');
  });

  it("escapes the rejection reason", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma, { status: "rejected", rejectionReason: "<script>alert(1)</script>" });
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get(`/wellness-exam/${rawToken}`);
    expect(res.text).not.toContain("<script>alert(1)</script>");
    expect(res.text).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("shows a rejected spouse form's reason on the employee's page", async () => {
    const prisma = createFakePrisma();
    const { rawToken, employee } = await seedRecord(prisma);
    const spouse = await prisma.employee.create({
      data: { fullName: "Spouse", recordType: "spouse", linkedEmployeeId: employee.id, cycleYear: 2026, active: true },
    });
    prisma._state.physicalRecords.push({
      id: "spouse-rec",
      employeeId: spouse.id,
      cycleYear: 2026,
      tokenHash: "spouse-hash",
      tokenExpiresAt: daysFromNow(10),
      status: "rejected",
      rejectionReason: "Wrong year",
    });
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get(`/wellness-exam/${rawToken}`);
    expect(res.text).toContain("Spouse form: HR could not accept it.");
    expect(res.text).toContain("Reason: Wrong year");
  });

  it("says the size limit on the page and blocks double-submit client-side", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma);
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get(`/wellness-exam/${rawToken}`);
    expect(res.text).toMatch(/up to 20 MB/);
    expect(res.text).toContain('id="upload-form"');
    expect(res.text).toContain("button.disabled = true");
  });

  it("shows a readable bilingual page with a back link when no file was chosen", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma, { status: "needs_review" });
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).post(`/wellness-exam/${rawToken}/upload`);
    expect(res.status).toBe(400);
    expect(res.text).toContain("No file was chosen");
    expect(res.text).toContain("No se eligió ningún archivo");
    expect(res.text).toContain(`href="/wellness-exam/${rawToken}"`);
  });

  it("shows the limit and a back link when the file is too large", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma);
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const big = Buffer.alloc(21 * 1024 * 1024, 1);
    const res = await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("form", big, { filename: "big.pdf", contentType: "application/pdf" });
    expect(res.status).toBe(413);
    expect(res.text).toContain("larger than 20 MB");
    expect(res.text).toContain(`href="/wellness-exam/${rawToken}"`);
  });

  it("gives an expired-link visitor an HR address to write to", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma, { tokenExpiresAt: daysFromNow(-1) });
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get(`/wellness-exam/${rawToken}`);
    expect(res.status).toBe(410);
    expect(res.text).toMatch(/href="mailto:[^"]+@[^"]+"/);
  });
});

describe("GET /wellness-exam/:token/download", () => {
  it("streams the English PDF by default and with lang=en", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma);
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const expected = readFileSync(path.resolve(process.cwd(), "assets/forms/wellness-exam-en.pdf"));

    const res = await request(app).get(`/wellness-exam/${rawToken}/download`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["content-disposition"]).toMatch(/English/);
    expect(Number(res.headers["content-length"])).toBe(expected.length);
  });

  it("streams the Spanish PDF with lang=es", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma);
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const expected = readFileSync(path.resolve(process.cwd(), "assets/forms/wellness-exam-es.pdf"));

    const res = await request(app).get(`/wellness-exam/${rawToken}/download?lang=es`);
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toMatch(/Spanish/);
    expect(Number(res.headers["content-length"])).toBe(expected.length);
  });

  it("serves each cycle's own form: a 2027 record gets the 2027 PDFs, a 2026 record keeps the original", async () => {
    const prisma = createFakePrisma();
    const { rawToken: token2027 } = await seedRecord(prisma, { id: "rec-2027", cycleYear: 2027 });
    const { rawToken: token2026 } = await seedRecord(prisma, { id: "rec-2026", cycleYear: 2026 });
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const form = (name: string) => readFileSync(path.resolve(process.cwd(), `assets/forms/${name}`));

    for (const lang of ["en", "es"] as const) {
      const r2027 = await request(app).get(`/wellness-exam/${token2027}/download?lang=${lang}`);
      expect(r2027.status).toBe(200);
      expect(Number(r2027.headers["content-length"])).toBe(form(`wellness-exam-${lang}-2027.pdf`).length);
      expect(r2027.headers["content-disposition"]).toMatch(/2027/);

      const r2026 = await request(app).get(`/wellness-exam/${token2026}/download?lang=${lang}`);
      expect(Number(r2026.headers["content-length"])).toBe(form(`wellness-exam-${lang}.pdf`).length);
      expect(r2026.headers["content-disposition"]).not.toMatch(/2027/);
    }
  });

  it("blocks a download for a completed record", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma, { status: "completed" });
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get(`/wellness-exam/${rawToken}/download`);
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/already been completed/i);
  });
});

describe("POST /wellness-exam/:token/upload", () => {
  it("uploads the file, puts the record in needs_review, and redirects back to the page", async () => {
    const prisma = createFakePrisma();
    const { rawToken, record } = await seedRecord(prisma);
    const blobStorage = createFakeBlobStorage();
    const app = createApp(prisma as any, blobStorage, createFakeEmailSender());

    const res = await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("form", Buffer.from("%PDF-1.4 fake content"), { filename: "signed.pdf", contentType: "application/pdf" });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/wellness-exam/${encodeURIComponent(rawToken)}`);

    expect(blobStorage.uploads).toHaveLength(1);
    expect(blobStorage.uploads[0].blobPath).toContain(`uploads/2026/${record.id}/`);
    expect(blobStorage.uploads[0].contentType).toBe("application/pdf");

    const updated = prisma._state.physicalRecords.find((r: any) => r.id === record.id);
    expect(updated.status).toBe("needs_review");
    expect(updated.receivedAt).toBeInstanceOf(Date);
    expect(updated.uploadedFileUrl).toBe(`https://fake-blob.test/${blobStorage.uploads[0].blobPath}`);
    expect(updated.uploadedBlobPath).toBe(blobStorage.uploads[0].blobPath);
    expect(updated.uploadedContentType).toBe("application/pdf");
  });

  it("rejects an unsupported file type with 400 and doesn't touch the record", async () => {
    const prisma = createFakePrisma();
    const { rawToken, record } = await seedRecord(prisma);
    const blobStorage = createFakeBlobStorage();
    const app = createApp(prisma as any, blobStorage, createFakeEmailSender());

    const res = await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("form", Buffer.from("hello"), { filename: "notes.txt", contentType: "text/plain" });

    expect(res.status).toBe(400);
    // A readable bilingual page with a way back, not bare text.
    expect(res.text).toMatch(/PDF, JPG, or PNG/);
    expect(res.text).toMatch(/Suba un archivo PDF/);
    expect(res.text).toContain(`href="/wellness-exam/${rawToken}"`);
    expect(blobStorage.uploads).toHaveLength(0);
    const untouched = prisma._state.physicalRecords.find((r: any) => r.id === record.id);
    expect(untouched.status).toBe("sent");
  });

  it("blocks an upload for a completed record before any file parsing", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma, { status: "completed" });
    const blobStorage = createFakeBlobStorage();
    const app = createApp(prisma as any, blobStorage, createFakeEmailSender());

    const res = await request(app).post(`/wellness-exam/${rawToken}/upload`);
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/already been completed/i);
    expect(blobStorage.uploads).toHaveLength(0);
  });

  it("kicks off verification without blocking the upload response, and keeps the record in needs_review even when OCR passes", async () => {
    const prisma = createFakePrisma();
    const { rawToken, record } = await seedRecord(prisma);
    const blobStorage = createFakeBlobStorage();
    const formVerifier = createFakeFormVerifier({ result: { passed: true, summary: "looks complete" } });
    const app = createApp(prisma as any, blobStorage, createFakeEmailSender(), formVerifier);

    const res = await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("form", Buffer.from("%PDF-1.4 fake content"), { filename: "signed.pdf", contentType: "application/pdf" });

    expect(res.status).toBe(303);
    // The response above already came back — verification is fire-and-forget,
    // so give its background promise chain a tick to land before asserting.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(formVerifier.calls).toHaveLength(1);
    // The OCR date-vs-cycle-year check needs the record's actual cycle
    // year, not a hardcoded one — confirm it's really threaded through from
    // the route down to the verifier call.
    expect(formVerifier.calls[0].cycleYear).toBe(2026);
    const updated = prisma._state.physicalRecords.find((r: any) => r.id === record.id);
    expect(updated.status).toBe("needs_review");
    expect(updated.completedAt).toBeFalsy();
    expect(updated.verificationResult).toBe("looks complete");
  });

  it("sends a thank-you confirmation email to the employee (cc HR) once the upload succeeds", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma);
    const blobStorage = createFakeBlobStorage();
    const emailSender = createFakeEmailSender();
    const app = createApp(prisma as any, blobStorage, emailSender);

    const res = await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("form", Buffer.from("%PDF-1.4 fake content"), { filename: "signed.pdf", contentType: "application/pdf" });

    expect(res.status).toBe(303);
    // Fire-and-forget, same as verification — give it a tick to land.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(emailSender.confirmationsSent).toHaveLength(1);
    expect(emailSender.confirmationsSent[0]).toMatchObject({
      toEmail: "physical-test@example.com",
      toName: "Physical Test",
      cycleYear: 2026,
      submitterRole: "employee",
      isComplete: true,
    });
    expect(emailSender.confirmationsSent[0].link).toContain(`/wellness-exam/${rawToken}`);
  });

  it("doesn't fail the upload response when the confirmation email send throws", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma);
    const blobStorage = createFakeBlobStorage();
    const emailSender = createFakeEmailSender({ failFor: new Set(["physical-test@example.com"]) });
    const app = createApp(prisma as any, blobStorage, emailSender);

    const res = await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("form", Buffer.from("%PDF-1.4 fake content"), { filename: "signed.pdf", contentType: "application/pdf" });

    expect(res.status).toBe(303);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(emailSender.confirmationsSent).toHaveLength(0);
  });
});

describe("POST /wellness-exam/:token/upload replacing an earlier file", () => {
  it("clears the previous automatic-check note and deletes the replaced file", async () => {
    const prisma = createFakePrisma();
    const { rawToken, record } = await seedRecord(prisma, {
      status: "rejected",
      receivedAt: new Date(),
      uploadedBlobPath: "uploads/2026/rec-1/old.pdf",
      uploadedContentType: "application/pdf",
      verificationResult: "Looks signed and dated.",
      rejectionReason: "Wrong form",
    });
    const blobStorage = createFakeBlobStorage();
    const app = createApp(prisma as any, blobStorage, createFakeEmailSender());

    const res = await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("form", Buffer.from("%PDF-1.4 new"), { filename: "new.pdf", contentType: "application/pdf" });
    expect(res.status).toBe(303);

    const updated = prisma._state.physicalRecords.find((r: any) => r.id === record.id);
    expect(updated.status).toBe("needs_review");
    expect(updated.verificationResult).toBeNull();
    expect(updated.uploadedBlobPath).not.toBe("uploads/2026/rec-1/old.pdf");
    expect(blobStorage.deleted).toEqual(["uploads/2026/rec-1/old.pdf"]);
  });
});

describe("POST /wellness-exam/:token/upload with no spouse on file", () => {
  it("does not show the spouse file input", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma);
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get(`/wellness-exam/${rawToken}`);
    expect(res.text).not.toContain('name="spouseForm"');
  });

  it("rejects a spouse file", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma);
    const blobStorage = createFakeBlobStorage();
    const app = createApp(prisma as any, blobStorage, createFakeEmailSender());

    const res = await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("spouseForm", Buffer.from("%PDF-1.4 spouse content"), {
        filename: "spouse.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(400);
    expect(blobStorage.uploads).toHaveLength(0);
  });
});

describe("POST /wellness-exam/:token/upload with a linked spouse roster record", () => {
  async function seedLinkedSpouse(prisma: ReturnType<typeof createFakePrisma>, employeeId: string) {
    const spouse = await prisma.employee.create({
      data: { fullName: "Linked Spouse", recordType: "spouse", linkedEmployeeId: employeeId, active: true },
    });
    return spouse;
  }

  it("shows the spouse file input for an employee with a linked spouse row", async () => {
    const prisma = createFakePrisma();
    const { rawToken, employee } = await seedRecord(prisma);
    await seedLinkedSpouse(prisma, employee.id);
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get(`/wellness-exam/${rawToken}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('name="spouseForm"');
  });

  it("routes the spouse's uploaded file to the spouse's own PhysicalRecord, leaving the employee's own record untouched", async () => {
    const prisma = createFakePrisma();
    const { rawToken, record, employee } = await seedRecord(prisma);
    const spouse = await seedLinkedSpouse(prisma, employee.id);
    const blobStorage = createFakeBlobStorage();
    const app = createApp(prisma as any, blobStorage, createFakeEmailSender());

    const res = await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("spouseForm", Buffer.from("%PDF-1.4 spouse content"), {
        filename: "spouse.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(303);

    const employeeRecord = prisma._state.physicalRecords.find((r: any) => r.id === record.id);
    expect(employeeRecord.status).toBe("sent");
    expect(employeeRecord.uploadedBlobPath).toBeFalsy();

    const spouseRecord = prisma._state.physicalRecords.find((r: any) => r.employeeId === spouse.id);
    expect(spouseRecord).toBeTruthy();
    expect(spouseRecord.status).toBe("needs_review");
    expect(spouseRecord.receivedAt).toBeInstanceOf(Date);
    expect(spouseRecord.uploadedContentType).toBe("application/pdf");
  });

  it("still emails the employee (not the spouse, who has none) when the spouse's file arrives", async () => {
    const prisma = createFakePrisma();
    const { rawToken, employee } = await seedRecord(prisma);
    await seedLinkedSpouse(prisma, employee.id);
    const emailSender = createFakeEmailSender();
    const app = createApp(prisma as any, createFakeBlobStorage(), emailSender);

    await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("spouseForm", Buffer.from("%PDF-1.4 spouse content"), {
        filename: "spouse.pdf",
        contentType: "application/pdf",
      });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(emailSender.confirmationsSent).toHaveLength(1);
    expect(emailSender.confirmationsSent[0]).toMatchObject({ toEmail: "physical-test@example.com", submitterRole: "spouse" });
  });

  it("runs OCR on the spouse's own upload too, leaving it in needs_review", async () => {
    const prisma = createFakePrisma();
    const { rawToken, employee } = await seedRecord(prisma);
    const spouse = await seedLinkedSpouse(prisma, employee.id);
    const formVerifier = createFakeFormVerifier();
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender(), formVerifier);

    await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("spouseForm", Buffer.from("%PDF-1.4 spouse content"), {
        filename: "spouse.pdf",
        contentType: "application/pdf",
      });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(formVerifier.calls).toHaveLength(1);
    const spouseRecord = prisma._state.physicalRecords.find((r: any) => r.employeeId === spouse.id);
    expect(spouseRecord.status).toBe("needs_review");
    expect(spouseRecord.verificationResult).toBe("fake verifier: passed");
  });

  it("accepts both the employee's and spouse's files in the same request", async () => {
    const prisma = createFakePrisma();
    const { rawToken, record, employee } = await seedRecord(prisma);
    const spouse = await seedLinkedSpouse(prisma, employee.id);
    const blobStorage = createFakeBlobStorage();
    const app = createApp(prisma as any, blobStorage, createFakeEmailSender());

    const res = await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("form", Buffer.from("%PDF-1.4 employee content"), { filename: "mine.pdf", contentType: "application/pdf" })
      .attach("spouseForm", Buffer.from("%PDF-1.4 spouse content"), {
        filename: "spouse.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(303);
    expect(blobStorage.uploads).toHaveLength(2);
    const employeeRecord = prisma._state.physicalRecords.find((r: any) => r.id === record.id);
    expect(employeeRecord.status).toBe("needs_review");
    expect(employeeRecord.receivedAt).toBeInstanceOf(Date);
    const spouseRecord = prisma._state.physicalRecords.find((r: any) => r.employeeId === spouse.id);
    expect(spouseRecord.status).toBe("needs_review");
    expect(spouseRecord.receivedAt).toBeInstanceOf(Date);
  });

  it("clears a stale rejection reason on the spouse's own record when resubmitted", async () => {
    const prisma = createFakePrisma();
    const { rawToken, employee } = await seedRecord(prisma);
    const spouse = await seedLinkedSpouse(prisma, employee.id);
    prisma._state.physicalRecords.push({
      id: "spouse-rec-rejected",
      employeeId: spouse.id,
      cycleYear: 2026,
      tokenHash: "spouse-hash-rejected",
      tokenExpiresAt: daysFromNow(10),
      status: "rejected",
      rejectionReason: "Old spouse-side reason",
      createdAt: new Date(),
    });
    const blobStorage = createFakeBlobStorage();
    const app = createApp(prisma as any, blobStorage, createFakeEmailSender());

    const res = await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("spouseForm", Buffer.from("%PDF-1.4 spouse content"), {
        filename: "spouse.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(303);
    const updated = prisma._state.physicalRecords.find((r: any) => r.id === "spouse-rec-rejected");
    expect(updated.status).toBe("needs_review");
    expect(updated.rejectionReason).toBeNull();
  });

  it("tells the employee their own form is still outstanding when only the spouse's form is submitted", async () => {
    const prisma = createFakePrisma();
    const { rawToken, employee } = await seedRecord(prisma);
    await seedLinkedSpouse(prisma, employee.id);
    const blobStorage = createFakeBlobStorage();
    const emailSender = createFakeEmailSender();
    const app = createApp(prisma as any, blobStorage, emailSender);

    await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("spouseForm", Buffer.from("%PDF-1.4 spouse content"), {
        filename: "spouse.pdf",
        contentType: "application/pdf",
      });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(emailSender.confirmationsSent[0].isComplete).toBe(false);
    expect(emailSender.confirmationsSent[0].link).toContain(`/wellness-exam/${rawToken}`);
  });

  it("tells the employee the spouse's form is still outstanding when only their own is submitted", async () => {
    const prisma = createFakePrisma();
    const { rawToken, employee } = await seedRecord(prisma);
    await seedLinkedSpouse(prisma, employee.id);
    const blobStorage = createFakeBlobStorage();
    const emailSender = createFakeEmailSender();
    const app = createApp(prisma as any, blobStorage, emailSender);

    await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("form", Buffer.from("%PDF-1.4 employee content"), { filename: "mine.pdf", contentType: "application/pdf" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(emailSender.confirmationsSent).toHaveLength(1);
    expect(emailSender.confirmationsSent[0]).toMatchObject({ submitterRole: "employee", isComplete: false });
    expect(emailSender.confirmationsSent[0].link).toContain(`/wellness-exam/${rawToken}`);
  });

  it("marks the confirmation complete once the spouse's form arrives after the employee's own was already received", async () => {
    const prisma = createFakePrisma();
    const { rawToken, employee } = await seedRecord(prisma, { receivedAt: new Date() });
    await seedLinkedSpouse(prisma, employee.id);
    const blobStorage = createFakeBlobStorage();
    const emailSender = createFakeEmailSender();
    const app = createApp(prisma as any, blobStorage, emailSender);

    await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("spouseForm", Buffer.from("%PDF-1.4 spouse content"), {
        filename: "spouse.pdf",
        contentType: "application/pdf",
      });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(emailSender.confirmationsSent[0]).toMatchObject({ submitterRole: "spouse", isComplete: true });
  });

  it("sends two separate confirmation emails, both marked complete, when both files arrive in the same request", async () => {
    const prisma = createFakePrisma();
    const { rawToken, employee } = await seedRecord(prisma);
    await seedLinkedSpouse(prisma, employee.id);
    const blobStorage = createFakeBlobStorage();
    const emailSender = createFakeEmailSender();
    const app = createApp(prisma as any, blobStorage, emailSender);

    const res = await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("form", Buffer.from("%PDF-1.4 employee content"), { filename: "mine.pdf", contentType: "application/pdf" })
      .attach("spouseForm", Buffer.from("%PDF-1.4 spouse content"), {
        filename: "spouse.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(303);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(emailSender.confirmationsSent.every((e) => e.isComplete)).toBe(true);
    expect(emailSender.confirmationsSent).toHaveLength(2);
    expect(emailSender.confirmationsSent.map((e) => e.submitterRole).sort()).toEqual(["employee", "spouse"]);
  });

  describe("when only one of the two forms has been approved", () => {
    async function seedSpouseRecord(prisma: ReturnType<typeof createFakePrisma>, spouseId: string, status: string) {
      const { tokenHash } = generateToken();
      const record = { id: "rec-spouse", employeeId: spouseId, cycleYear: 2026, tokenHash, tokenExpiresAt: daysFromNow(10), status, receivedAt: new Date() };
      prisma._state.physicalRecords.push(record);
      return record;
    }

    it("keeps the employee's link usable for the spouse's form after the employee's own is approved", async () => {
      const prisma = createFakePrisma();
      const { rawToken, employee } = await seedRecord(prisma, { status: "completed", receivedAt: new Date() });
      await seedLinkedSpouse(prisma, employee.id);
      const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

      const res = await request(app).get(`/wellness-exam/${rawToken}`);
      expect(res.status).toBe(200);
      expect(res.text).not.toMatch(/already been completed/i);
      expect(res.text).toMatch(/Your form has been approved/);
      expect(res.text).toContain('name="spouseForm"');
      expect(res.text).not.toContain('name="form"');
    });

    it("accepts the spouse's upload through that link and leaves the approved employee record alone", async () => {
      const prisma = createFakePrisma();
      const { rawToken, record, employee } = await seedRecord(prisma, { status: "completed", receivedAt: new Date() });
      const spouse = await seedLinkedSpouse(prisma, employee.id);
      const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

      const res = await request(app)
        .post(`/wellness-exam/${rawToken}/upload`)
        .attach("spouseForm", Buffer.from("%PDF-1.4 spouse"), { filename: "spouse.pdf", contentType: "application/pdf" });

      expect(res.status).toBe(303);
      expect(prisma._state.physicalRecords.find((r: any) => r.id === record.id).status).toBe("completed");
      expect(prisma._state.physicalRecords.find((r: any) => r.employeeId === spouse.id).status).toBe("needs_review");
    });

    it("refuses a replacement of the employee's already-approved form", async () => {
      const prisma = createFakePrisma();
      const { rawToken, employee } = await seedRecord(prisma, { status: "completed", receivedAt: new Date() });
      await seedLinkedSpouse(prisma, employee.id);
      const blobStorage = createFakeBlobStorage();
      const app = createApp(prisma as any, blobStorage, createFakeEmailSender());

      const res = await request(app)
        .post(`/wellness-exam/${rawToken}/upload`)
        .attach("form", Buffer.from("%PDF-1.4 again"), { filename: "again.pdf", contentType: "application/pdf" });

      expect(res.status).toBe(400);
      expect(blobStorage.uploads).toHaveLength(0);
    });

    it("keeps the employee's link usable for their own form when only the spouse's is approved", async () => {
      const prisma = createFakePrisma();
      const { rawToken, employee } = await seedRecord(prisma);
      const spouse = await seedLinkedSpouse(prisma, employee.id);
      await seedSpouseRecord(prisma, spouse.id, "completed");
      const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

      const res = await request(app).get(`/wellness-exam/${rawToken}`);
      expect(res.status).toBe(200);
      expect(res.text).toContain('name="form"');
      expect(res.text).not.toContain('name="spouseForm"');
      expect(res.text).toMatch(/Spouse form: approved/);
    });

    it("shows the 'already completed' page only once both forms are approved", async () => {
      const prisma = createFakePrisma();
      const { rawToken, employee } = await seedRecord(prisma, { status: "completed", receivedAt: new Date() });
      const spouse = await seedLinkedSpouse(prisma, employee.id);
      await seedSpouseRecord(prisma, spouse.id, "completed");
      const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

      const res = await request(app).get(`/wellness-exam/${rawToken}`);
      expect(res.text).toMatch(/already been completed/i);
    });

    it("treats a spouse form that is only awaiting review as still outstanding", async () => {
      const prisma = createFakePrisma();
      const { rawToken, employee } = await seedRecord(prisma, { status: "completed", receivedAt: new Date() });
      const spouse = await seedLinkedSpouse(prisma, employee.id);
      await seedSpouseRecord(prisma, spouse.id, "needs_review");
      const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

      const res = await request(app).get(`/wellness-exam/${rawToken}`);
      expect(res.text).not.toMatch(/already been completed/i);
      expect(res.text).toMatch(/Spouse form: received/);
    });
  });
});

describe("GET /wellness-exam/:token/uploaded-file", () => {
  it("404s before any file has been uploaded", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma);
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get(`/wellness-exam/${rawToken}/uploaded-file`);
    expect(res.status).toBe(404);
  });

  it("streams the uploaded file with its stored content type after upload", async () => {
    const prisma = createFakePrisma();
    const { rawToken } = await seedRecord(prisma);
    const blobStorage = createFakeBlobStorage();
    const app = createApp(prisma as any, blobStorage, createFakeEmailSender());

    await request(app)
      .post(`/wellness-exam/${rawToken}/upload`)
      .attach("form", Buffer.from("%PDF-1.4 fake content"), { filename: "signed.pdf", contentType: "application/pdf" });

    const res = await request(app).get(`/wellness-exam/${rawToken}/uploaded-file`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["content-disposition"]).toBe("inline");

    expect(prisma._state.fileAccessLogs).toHaveLength(1);
    expect(prisma._state.fileAccessLogs[0]).toMatchObject({
      fileType: "employee",
      viewedBy: "physical-test@example.com",
    });
  });
});
