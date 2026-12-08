import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/server.js";
import { createFakePrisma } from "./fakePrisma.js";
import { createFakeBlobStorage, createFakeEmailSender } from "./fakes.js";

async function signedInAgent(app: ReturnType<typeof createApp>) {
  const agent = request.agent(app);
  await agent.post("/auth/login").type("form").send({ returnTo: "/dashboard/employees" });
  return agent;
}

describe("GET /dashboard/employees", () => {
  it("redirects unauthenticated requests to /auth/login", async () => {
    const prisma = createFakePrisma();
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get("/dashboard/employees");
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/auth\/login/);
  });

  it("shows the add-employee and CSV upload forms plus the roster", async () => {
    const prisma = createFakePrisma();
    await prisma.employee.upsert({
      where: { email: "existing@example.com" },
      create: { email: "existing@example.com", fullName: "Existing Person", cycleYear: 2026, active: true },
      update: {},
    });
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const agent = await signedInAgent(app);

    const res = await agent.get("/dashboard/employees");
    expect(res.status).toBe(200);
    expect(res.text).toContain("Add a record");
    expect(res.text).toContain("Upload CSV");
    expect(res.text).toContain("Existing Person");
  });

  it("pre-fills the cycle year with the newest cycle that has its own form", async () => {
    const prisma = createFakePrisma();
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const agent = await signedInAgent(app);

    const res = await agent.get("/dashboard/employees");
    expect(res.text).toMatch(/id="importCycleYear"[^>]*value="2027"/);
    expect(res.text).toMatch(/id="cycleYear"[^>]*value="2027"/);
  });

  // Regression coverage: this handler had no try/catch around its database
  // call, so a real failure (e.g. a transient Azure SQL connection reset)
  // would become an unhandled promise rejection and crash the whole process
  // instead of just failing this one request with a 500.
  it("returns a 500 instead of crashing the process when the database call fails", async () => {
    const prisma = createFakePrisma();
    prisma.employee.findMany = async () => {
      throw new Error("Can't reach database server");
    };
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const agent = await signedInAgent(app);

    const res = await agent.get("/dashboard/employees");
    expect(res.status).toBe(500);
  });
});

describe("GET /dashboard/employees/csv-template", () => {
  it("requires auth", async () => {
    const prisma = createFakePrisma();
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).get("/dashboard/employees/csv-template");
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/auth\/login/);
  });

  it("downloads a CSV with the expected headers and a sample row", async () => {
    const prisma = createFakePrisma();
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const agent = await signedInAgent(app);

    const res = await agent.get("/dashboard/employees/csv-template");
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toMatch(/attachment/);
    expect(res.headers["content-disposition"]).toMatch(/employee-roster-template\.csv/);
    expect(res.text.split("\n")[0]).toBe("record_type,full_name,email,employee_id_external");
  });
});

describe("POST /dashboard/employees (add one)", () => {
  it("creates the employee, sends the email, and redirects with added=added", async () => {
    const prisma = createFakePrisma();
    const emailSender = createFakeEmailSender();
    const app = createApp(prisma as any, createFakeBlobStorage(), emailSender);
    const agent = await signedInAgent(app);

    const res = await agent
      .post("/dashboard/employees")
      .type("form")
      .send({ fullName: "New Person", email: "new.person@example.com", cycleYear: "2026" });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe("/dashboard/employees?added=added&year=2026");
    expect(emailSender.sent).toHaveLength(1);
    expect(emailSender.sent[0].toEmail).toBe("new.person@example.com");
    expect(prisma._state.physicalRecords).toHaveLength(1);
  });

  it("redirects with added=exists and sends no email when a record already exists for that cycle", async () => {
    const prisma = createFakePrisma();
    const emailSender = createFakeEmailSender();
    const app = createApp(prisma as any, createFakeBlobStorage(), emailSender);
    const agent = await signedInAgent(app);

    await agent
      .post("/dashboard/employees")
      .type("form")
      .send({ fullName: "New Person", email: "new.person@example.com", cycleYear: "2026" });

    const res = await agent
      .post("/dashboard/employees")
      .type("form")
      .send({ fullName: "New Person", email: "new.person@example.com", cycleYear: "2026" });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe("/dashboard/employees?added=exists&year=2026");
    expect(emailSender.sent).toHaveLength(1);
    expect(prisma._state.physicalRecords).toHaveLength(1);
  });

  it("redirects with added=added_email_failed and surfaces the failure when the email send throws", async () => {
    const prisma = createFakePrisma();
    const emailSender = createFakeEmailSender({ failFor: new Set(["fails@example.com"]) });
    const app = createApp(prisma as any, createFakeBlobStorage(), emailSender);
    const agent = await signedInAgent(app);

    const res = await agent
      .post("/dashboard/employees")
      .type("form")
      .send({ fullName: "Fails Person", email: "fails@example.com", cycleYear: "2026" });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe("/dashboard/employees?added=added_email_failed&year=2026");
    expect(prisma._state.physicalRecords).toHaveLength(1);

    const page = await agent.get("/dashboard/employees?added=added_email_failed&year=2026");
    expect(page.text).toMatch(/email failed to send/i);
  });

  it("adds a spouse record linked to an existing employee, with no email required", async () => {
    const prisma = createFakePrisma();
    const emailSender = createFakeEmailSender();
    const app = createApp(prisma as any, createFakeBlobStorage(), emailSender);
    const agent = await signedInAgent(app);

    const employee = await prisma.employee.upsert({
      where: { email: "primary@example.com" },
      create: { email: "primary@example.com", fullName: "Primary Person", cycleYear: 2026, active: true },
      update: {},
    });

    const res = await agent
      .post("/dashboard/employees")
      .type("form")
      .send({ recordType: "spouse", fullName: "Spouse Person", linkedEmployeeId: employee.id, cycleYear: "2026" });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe("/dashboard/employees?added=added&year=2026");

    const spouse = prisma._state.employees.find((e: any) => e.recordType === "spouse");
    expect(spouse).toBeTruthy();
    expect(spouse.linkedEmployeeId).toBe(employee.id);
    expect(spouse.email).toBeFalsy();
    // No email/link ever goes out for a spouse row.
    expect(emailSender.sent).toHaveLength(0);

    const page = await agent.get("/dashboard/employees");
    expect(page.text).toContain("Spouse Person");
    expect(page.text).toContain("Spouse of Primary Person");
  });

  it("rejects adding a spouse without selecting which employee it belongs to", async () => {
    const prisma = createFakePrisma();
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const agent = await signedInAgent(app);

    const res = await agent
      .post("/dashboard/employees")
      .type("form")
      .send({ recordType: "spouse", fullName: "Spouse Person", cycleYear: "2026" });

    expect(res.status).toBe(400);
  });
});

describe("POST /dashboard/employees/import (CSV)", () => {
  it("imports the CSV, sends emails, and shows a result summary", async () => {
    const prisma = createFakePrisma();
    const emailSender = createFakeEmailSender();
    const app = createApp(prisma as any, createFakeBlobStorage(), emailSender);
    const agent = await signedInAgent(app);

    const csv = "full_name,email\nJane Doe,jane.doe@example.com\nJohn Smith,john.smith@example.com\n";
    const res = await agent
      .post("/dashboard/employees/import")
      .field("cycleYear", "2026")
      .attach("csv", Buffer.from(csv), { filename: "employees.csv", contentType: "text/csv" });

    expect(res.status).toBe(200);
    expect(res.text).toMatch(/2 created and emailed/);
    expect(emailSender.sent).toHaveLength(2);
    expect(prisma._state.physicalRecords).toHaveLength(2);
  });

  it("links a spouse row to its employee via employee_id_external", async () => {
    const prisma = createFakePrisma();
    const emailSender = createFakeEmailSender();
    const app = createApp(prisma as any, createFakeBlobStorage(), emailSender);
    const agent = await signedInAgent(app);

    const csv =
      "record_type,full_name,email,employee_id_external\n" +
      "employee,Jane Doe,jane.doe@example.com,E100\n" +
      "spouse,John Doe,,E100\n";
    const res = await agent
      .post("/dashboard/employees/import")
      .field("cycleYear", "2026")
      .attach("csv", Buffer.from(csv), { filename: "employees.csv", contentType: "text/csv" });

    expect(res.status).toBe(200);
    expect(res.text).toMatch(/1 spouse\(s\) linked/);

    const jane = prisma._state.employeesByEmail.get("jane.doe@example.com");
    const spouse = prisma._state.employees.find((e: any) => e.recordType === "spouse");
    expect(spouse.fullName).toBe("John Doe");
    expect(spouse.linkedEmployeeId).toBe(jane.id);
    expect(prisma._state.physicalRecords.filter((r: any) => r.employeeId === spouse.id)).toHaveLength(1);
    // Only the employee gets emailed a link — the spouse has none of its own.
    expect(emailSender.sent).toHaveLength(1);
    expect(emailSender.sent[0].toEmail).toBe("jane.doe@example.com");
  });

  it("links multiple spouses sharing their employee's email, regardless of row order", async () => {
    const prisma = createFakePrisma();
    const emailSender = createFakeEmailSender();
    const app = createApp(prisma as any, createFakeBlobStorage(), emailSender);
    const agent = await signedInAgent(app);

    // Mirrors a real reported bug: a spouse commonly shares its employee's
    // email (a household inbox), and a spouse row may appear before or
    // after its employee row in the file. Neither should cause a
    // "Duplicate email" row error or a failed spouse link.
    const csv =
      "record_type,full_name,email,employee_id_external\n" +
      "spouse,Britnie Martin,shared1@example.com,E100\n" +
      "employee,John Machado,shared1@example.com,E100\n" +
      "employee,Christy Cunningham,shared2@example.com,E200\n" +
      "spouse,Kelly Cunningham,shared2@example.com,E200\n";
    const res = await agent
      .post("/dashboard/employees/import")
      .field("cycleYear", "2026")
      .attach("csv", Buffer.from(csv), { filename: "employees.csv", contentType: "text/csv" });

    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/Duplicate email/);
    expect(res.text).not.toMatch(/Spouse rows not linked/);
    expect(res.text).toMatch(/2 created and emailed/);
    expect(res.text).toMatch(/2 spouse\(s\) linked/);

    const john = prisma._state.employees.find((e: any) => e.fullName === "John Machado");
    const britnie = prisma._state.employees.find((e: any) => e.fullName === "Britnie Martin");
    const christy = prisma._state.employees.find((e: any) => e.fullName === "Christy Cunningham");
    const kelly = prisma._state.employees.find((e: any) => e.fullName === "Kelly Cunningham");
    expect(britnie.linkedEmployeeId).toBe(john.id);
    expect(kelly.linkedEmployeeId).toBe(christy.id);
  });

  it("reports a spouse row whose employee_id_external doesn't match any employee", async () => {
    const prisma = createFakePrisma();
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const agent = await signedInAgent(app);

    const csv = "record_type,full_name,employee_id_external\nspouse,John Doe,E999\n";
    const res = await agent
      .post("/dashboard/employees/import")
      .field("cycleYear", "2026")
      .attach("csv", Buffer.from(csv), { filename: "employees.csv", contentType: "text/csv" });

    expect(res.status).toBe(200);
    expect(res.text).toMatch(/Spouse rows not linked/);
    expect(res.text).toMatch(/no employee found with employee_id_external/);
  });
});

describe("POST /dashboard/employees/:id/deactivate and /reactivate", () => {
  it("toggles Employee.active", async () => {
    const prisma = createFakePrisma();
    const employee = await prisma.employee.upsert({
      where: { email: "toggle@example.com" },
      create: { email: "toggle@example.com", fullName: "Toggle Person", cycleYear: 2026, active: true },
      update: {},
    });
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const agent = await signedInAgent(app);

    const deactivateRes = await agent.post(`/dashboard/employees/${employee.id}/deactivate`);
    expect(deactivateRes.status).toBe(303);
    expect((await prisma.employee.findUnique({ where: { id: employee.id } }))!.active).toBe(false);

    const reactivateRes = await agent.post(`/dashboard/employees/${employee.id}/reactivate`);
    expect(reactivateRes.status).toBe(303);
    expect((await prisma.employee.findUnique({ where: { id: employee.id } }))!.active).toBe(true);
  });
});

describe("POST /dashboard/employees/:id/delete", () => {
  it("removes the employee and their physical records, and best-effort deletes blobs", async () => {
    const prisma = createFakePrisma();
    const employee = await prisma.employee.upsert({
      where: { email: "delete-me@example.com" },
      create: { email: "delete-me@example.com", fullName: "Delete Me", cycleYear: 2026, active: true },
      update: {},
    });
    prisma._state.physicalRecords.push({
      id: "rec-delete-1",
      employeeId: employee.id,
      cycleYear: 2026,
      tokenHash: "hash-1",
      tokenExpiresAt: new Date(),
      status: "completed",
      uploadedBlobPath: "blob/path-1.pdf",
      createdAt: new Date(),
    });
    const blobStorage = createFakeBlobStorage();
    const app = createApp(prisma as any, blobStorage, createFakeEmailSender());
    const agent = await signedInAgent(app);

    const res = await agent.post(`/dashboard/employees/${employee.id}/delete`);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe("/dashboard/employees?deleted=1&year=2026");

    expect(await prisma.employee.findUnique({ where: { id: employee.id } })).toBeNull();
    expect(prisma._state.physicalRecords.filter((r: any) => r.employeeId === employee.id)).toHaveLength(0);
    expect(blobStorage.deleted).toEqual(expect.arrayContaining(["blob/path-1.pdf"]));

    const page = await agent.get("/dashboard/employees?deleted=1&year=2026");
    expect(page.text).toContain("Employee deleted.");
  });

  it("also purges a linked spouse row when deleting the primary employee", async () => {
    const prisma = createFakePrisma();
    const employee = await prisma.employee.upsert({
      where: { email: "primary2@example.com" },
      create: { email: "primary2@example.com", fullName: "Primary Two", cycleYear: 2026, active: true },
      update: {},
    });
    const spouse = await prisma.employee.create({
      data: { fullName: "Linked Spouse", recordType: "spouse", linkedEmployeeId: employee.id, cycleYear: 2026, active: true },
    });
    prisma._state.physicalRecords.push({
      id: "spouse-rec-1",
      employeeId: spouse.id,
      cycleYear: 2026,
      tokenHash: "hash-spouse",
      tokenExpiresAt: new Date(),
      status: "sent",
      createdAt: new Date(),
    });
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const agent = await signedInAgent(app);

    const res = await agent.post(`/dashboard/employees/${employee.id}/delete`);
    expect(res.status).toBe(303);

    expect(await prisma.employee.findUnique({ where: { id: employee.id } })).toBeNull();
    expect(await prisma.employee.findUnique({ where: { id: spouse.id } })).toBeNull();
    expect(prisma._state.physicalRecords.filter((r: any) => r.employeeId === spouse.id)).toHaveLength(0);
  });
});

describe("POST /dashboard/employees/bulk-delete", () => {
  it("removes multiple employees and their records", async () => {
    const prisma = createFakePrisma();
    const e1 = await prisma.employee.upsert({
      where: { email: "one@example.com" },
      create: { email: "one@example.com", fullName: "One", cycleYear: 2026, active: true },
      update: {},
    });
    const e2 = await prisma.employee.upsert({
      where: { email: "two@example.com" },
      create: { email: "two@example.com", fullName: "Two", cycleYear: 2026, active: true },
      update: {},
    });
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const agent = await signedInAgent(app);

    const res = await agent.post("/dashboard/employees/bulk-delete").type("form").send({ year: "2026", ids: [e1.id, e2.id] });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe("/dashboard/employees?bulkDeleted=2&year=2026");

    expect(await prisma.employee.findUnique({ where: { id: e1.id } })).toBeNull();
    expect(await prisma.employee.findUnique({ where: { id: e2.id } })).toBeNull();

    const page = await agent.get(res.headers.location);
    expect(page.text).toContain("Deleted 2 employee(s).");
  });

  it("requires auth", async () => {
    const prisma = createFakePrisma();
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());

    const res = await request(app).post("/dashboard/employees/bulk-delete").type("form").send({ ids: ["some-id"] });
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/auth\/login/);
  });
});

describe("per-cycle employee listings", () => {
  /** The same person on the 2026 and 2027 census, each with its own row and record. */
  async function seedTwoCycles(prisma: ReturnType<typeof createFakePrisma>) {
    const e2026 = await prisma.employee.create({
      data: { email: "pat@example.com", fullName: "Pat Both", cycleYear: 2026, active: true },
    });
    const e2027 = await prisma.employee.create({
      data: { email: "pat@example.com", fullName: "Pat Both", cycleYear: 2027, active: true },
    });
    const only2026 = await prisma.employee.create({
      data: { email: "old@example.com", fullName: "Only Twenty Six", cycleYear: 2026, active: true },
    });
    for (const [id, employee, year] of [
      ["r-2026", e2026, 2026],
      ["r-2027", e2027, 2027],
      ["r-only-2026", only2026, 2026],
    ] as const) {
      prisma._state.physicalRecords.push({
        id,
        employeeId: employee.id,
        cycleYear: year,
        tokenHash: `hash-${id}`,
        tokenExpiresAt: new Date(),
        status: "sent",
        createdAt: new Date(),
      });
    }
    return { e2026, e2027, only2026 };
  }

  it("lists only the selected cycle's employees and offers each cycle in the picker", async () => {
    const prisma = createFakePrisma();
    await seedTwoCycles(prisma);
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const agent = await signedInAgent(app);

    const y2026 = await agent.get("/dashboard/employees?year=2026");
    expect(y2026.text).toContain("2026 Cycle");
    expect(y2026.text).toContain("Only Twenty Six");
    expect(y2026.text).toContain("Pat Both");

    const y2027 = await agent.get("/dashboard/employees?year=2027");
    expect(y2027.text).toContain("2027 Cycle");
    expect(y2027.text).toContain("Pat Both");
    expect(y2027.text).not.toContain("Only Twenty Six");
    expect(y2027.text).toMatch(/<option value="2026"/);
    expect(y2027.text).toMatch(/<option value="2027" selected/);
  });

  it("defaults to the newest cycle that has a census", async () => {
    const prisma = createFakePrisma();
    await seedTwoCycles(prisma);
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const agent = await signedInAgent(app);

    const res = await agent.get("/dashboard/employees");
    expect(res.text).toContain("2027 Cycle");
    expect(res.text).not.toContain("Only Twenty Six");
  });

  it("deactivating someone in one cycle leaves their other cycle active", async () => {
    const prisma = createFakePrisma();
    const { e2026, e2027 } = await seedTwoCycles(prisma);
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const agent = await signedInAgent(app);

    const res = await agent.post(`/dashboard/employees/${e2026.id}/deactivate`);
    expect(res.headers.location).toBe("/dashboard/employees?year=2026");
    expect((await prisma.employee.findUnique({ where: { id: e2026.id } }))!.active).toBe(false);
    expect((await prisma.employee.findUnique({ where: { id: e2027.id } }))!.active).toBe(true);
  });

  it("deleting someone from one cycle leaves their other cycle (and its record) untouched", async () => {
    const prisma = createFakePrisma();
    const { e2026, e2027 } = await seedTwoCycles(prisma);
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const agent = await signedInAgent(app);

    const res = await agent.post(`/dashboard/employees/${e2026.id}/delete`);
    expect(res.headers.location).toBe("/dashboard/employees?deleted=1&year=2026");

    expect(await prisma.employee.findUnique({ where: { id: e2026.id } })).toBeNull();
    expect(await prisma.employee.findUnique({ where: { id: e2027.id } })).not.toBeNull();
    expect(prisma._state.physicalRecords.map((r: any) => r.id).sort()).toEqual(["r-2027", "r-only-2026"]);
  });

  it("only offers the selected cycle's employees when linking a spouse, and rejects a cross-cycle link", async () => {
    const prisma = createFakePrisma();
    const { e2026, only2026 } = await seedTwoCycles(prisma);
    const app = createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
    const agent = await signedInAgent(app);

    const page = await agent.get("/dashboard/employees?year=2027");
    expect(page.text).not.toContain("Only Twenty Six");

    // 2026 employee, but posted to the 2027 cycle.
    const res = await agent
      .post("/dashboard/employees")
      .type("form")
      .send({ recordType: "spouse", fullName: "Cross Cycle", linkedEmployeeId: only2026.id, cycleYear: "2027" });
    expect(res.status).toBe(400);
    expect(prisma._state.employees.some((e: any) => e.fullName === "Cross Cycle")).toBe(false);

    // Same cycle is fine, and the spouse lands in that cycle.
    const ok = await agent
      .post("/dashboard/employees")
      .type("form")
      .send({ recordType: "spouse", fullName: "Same Cycle", linkedEmployeeId: e2026.id, cycleYear: "2026" });
    expect(ok.status).toBe(303);
    const spouse = prisma._state.employees.find((e: any) => e.fullName === "Same Cycle");
    expect(spouse.cycleYear).toBe(2026);
    expect(spouse.linkedEmployeeId).toBe(e2026.id);
  });

  it("importing into a new cycle creates a separate census instead of touching the existing cycle", async () => {
    const prisma = createFakePrisma();
    const e2026 = await prisma.employee.create({
      data: { email: "pat@example.com", fullName: "Pat Both", cycleYear: 2026, active: true },
    });
    const emailSender = createFakeEmailSender();
    const app = createApp(prisma as any, createFakeBlobStorage(), emailSender);
    const agent = await signedInAgent(app);

    const csv = "record_type,full_name,email,employee_id_external\nemployee,Pat Renamed,pat@example.com,E1\n";
    const res = await agent.post("/dashboard/employees/import").field("cycleYear", "2027").attach("csv", Buffer.from(csv), "roster.csv");
    expect(res.status).toBe(200);
    expect(res.text).toContain("2027 Cycle");

    const rows = prisma._state.employees.filter((e: any) => e.email === "pat@example.com");
    expect(rows.map((e: any) => e.cycleYear).sort()).toEqual([2026, 2027]);
    // 2026's row is untouched by the 2027 import (no rename leaking back).
    expect((await prisma.employee.findUnique({ where: { id: e2026.id } }))!.fullName).toBe("Pat Both");
    expect(emailSender.sent).toHaveLength(1);
  });
});

describe("bulk delete with an employee and their spouse selected", () => {
  it("deletes both without a 500 and reports the real count", async () => {
    const prisma = createFakePrisma();
    const employee = await prisma.employee.create({
      data: { email: "pair@example.com", fullName: "Pair Person", cycleYear: 2026, active: true },
    });
    const spouse = await prisma.employee.create({
      data: { fullName: "Pair Spouse", recordType: "spouse", linkedEmployeeId: employee.id, cycleYear: 2026, active: true },
    });
    for (const [id, owner] of [["pr-1", employee], ["pr-2", spouse]] as const) {
      prisma._state.physicalRecords.push({
        id,
        employeeId: owner.id,
        cycleYear: 2026,
        tokenHash: `h-${id}`,
        tokenExpiresAt: new Date(),
        status: "needs_review",
        uploadedBlobPath: `uploads/${id}.pdf`,
        createdAt: new Date(),
      });
    }
    const blobStorage = createFakeBlobStorage();
    const app = createApp(prisma as any, blobStorage, createFakeEmailSender());
    const agent = await signedInAgent(app);

    // Employee first, then their spouse: the spouse is already gone by then.
    const res = await agent
      .post("/dashboard/employees/bulk-delete")
      .type("form")
      .send({ year: "2026", ids: [employee.id, spouse.id] });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe("/dashboard/employees?bulkDeleted=1&year=2026");

    expect(prisma._state.employees).toHaveLength(0);
    expect(prisma._state.physicalRecords).toHaveLength(0);
    expect(blobStorage.deleted.sort()).toEqual(["uploads/pr-1.pdf", "uploads/pr-2.pdf"]);
  });

  it("keeps the files when the database delete fails", async () => {
    const prisma = createFakePrisma();
    const employee = await prisma.employee.create({
      data: { email: "keep@example.com", fullName: "Keep Files", cycleYear: 2026, active: true },
    });
    prisma._state.physicalRecords.push({
      id: "keep-1",
      employeeId: employee.id,
      cycleYear: 2026,
      tokenHash: "h-keep",
      tokenExpiresAt: new Date(),
      status: "needs_review",
      uploadedBlobPath: "uploads/keep.pdf",
      createdAt: new Date(),
    });
    prisma.$transaction = async () => {
      throw new Error("database unavailable");
    };
    const blobStorage = createFakeBlobStorage();
    const app = createApp(prisma as any, blobStorage, createFakeEmailSender());
    const agent = await signedInAgent(app);

    const res = await agent.post(`/dashboard/employees/${employee.id}/delete`);
    expect(res.status).toBe(500);
    expect(blobStorage.deleted).toHaveLength(0);
  });
});
