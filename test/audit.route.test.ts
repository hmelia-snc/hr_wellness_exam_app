import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/server.js";
import { createFakePrisma } from "./fakePrisma.js";
import { createFakeBlobStorage, createFakeEmailSender } from "./fakes.js";

const HR = "dev-hr@standardnutrition.com";

async function signedIn(prisma: ReturnType<typeof createFakePrisma>) {
  const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
  const agent = request.agent(app);
  await agent.post("/auth/login").type("form").send({ returnTo: "/dashboard" });
  return agent;
}

async function seedRecord(prisma: ReturnType<typeof createFakePrisma>, status: string) {
  const employee = await prisma.employee.create({
    data: { email: "jane.doe@example.com", fullName: "Jane Doe", active: true, cycleYear: 2026 },
  });
  prisma._state.physicalRecords.push({
    id: "rec-1",
    employeeId: employee.id,
    cycleYear: 2026,
    tokenHash: "h",
    tokenExpiresAt: new Date(Date.now() + 86400000),
    status,
    uploadedBlobPath: status === "needs_review" ? "uploads/2026/rec-1/form.pdf" : null,
    sentAt: new Date(),
    createdAt: new Date(),
  });
  return employee;
}

describe("HR activity log", () => {
  it("records who approved a form, for whom, and in which cycle", async () => {
    const prisma = createFakePrisma();
    await seedRecord(prisma, "needs_review");
    const agent = await signedIn(prisma);

    await agent.post("/dashboard/records/rec-1/approve?year=2026");

    expect(prisma._state.auditLogs).toHaveLength(1);
    expect(prisma._state.auditLogs[0]).toMatchObject({ actor: HR, action: "approve", subject: "Jane Doe", cycleYear: 2026, targetId: "rec-1" });
  });

  it("does not record an approval that was skipped", async () => {
    const prisma = createFakePrisma();
    await seedRecord(prisma, "sent"); // nothing uploaded, so it cannot be approved
    const agent = await signedIn(prisma);

    await agent.post("/dashboard/records/rec-1/approve?year=2026");

    expect(prisma._state.auditLogs).toHaveLength(0);
  });

  it("records a rejection with its reason", async () => {
    const prisma = createFakePrisma();
    await seedRecord(prisma, "needs_review");
    const agent = await signedIn(prisma);

    await agent.post("/dashboard/records/rec-1/reject?year=2026").type("form").send({ reason: "Unsigned" });

    expect(prisma._state.auditLogs[0]).toMatchObject({ action: "reject", subject: "Jane Doe" });
    expect(prisma._state.auditLogs[0].detail).toContain("Unsigned");
  });

  it("keeps the trail after the employee is deleted", async () => {
    const prisma = createFakePrisma();
    const employee = await seedRecord(prisma, "sent");
    const agent = await signedIn(prisma);

    await agent.post(`/dashboard/employees/${employee.id}/delete`);

    expect(prisma._state.employees).toHaveLength(0);
    expect(prisma._state.auditLogs).toHaveLength(1);
    expect(prisma._state.auditLogs[0]).toMatchObject({ action: "delete_employee", subject: "Jane Doe", cycleYear: 2026 });
  });

  it("records CSV exports", async () => {
    const prisma = createFakePrisma();
    const agent = await signedIn(prisma);

    await agent.get("/dashboard/export?year=2026");

    expect(prisma._state.auditLogs[0]).toMatchObject({ actor: HR, action: "export_csv", cycleYear: 2026 });
  });

  it("an audit write failure does not block the action", async () => {
    const prisma = createFakePrisma();
    await seedRecord(prisma, "needs_review");
    (prisma as any).auditLog.create = async () => {
      throw new Error("db down");
    };
    const agent = await signedIn(prisma);

    const res = await agent.post("/dashboard/records/rec-1/approve?year=2026");

    expect(res.status).toBe(303);
    expect(prisma._state.physicalRecords[0].status).toBe("completed");
  });

  it("shows the log to HR, filters by action, and escapes content", async () => {
    const prisma = createFakePrisma();
    prisma._state.auditLogs.push(
      { id: "a", actor: HR, action: "approve", subject: "<b>Jane</b>", targetId: "x", cycleYear: 2026, detail: null, createdAt: new Date() },
      { id: "b", actor: HR, action: "export_csv", subject: null, targetId: null, cycleYear: 2026, detail: "3 row(s)", createdAt: new Date() }
    );
    const agent = await signedIn(prisma);

    const all = await agent.get("/dashboard/audit");
    expect(all.status).toBe(200);
    expect(all.text).toContain("&lt;b&gt;Jane&lt;/b&gt;");
    expect(all.text).not.toContain("<b>Jane</b>");
    expect(all.text).toContain("Exported CSV");

    const onlyExports = await agent.get("/dashboard/audit?action=export_csv");
    expect(onlyExports.text).toContain("Exported CSV");
    expect(onlyExports.text).not.toContain("Jane");
  });

  it("requires sign-in", async () => {
    const app = createApp(createFakePrisma() as any, createFakeBlobStorage(), createFakeEmailSender());
    const res = await request(app).get("/dashboard/audit");
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/auth\/login/);
  });
});
