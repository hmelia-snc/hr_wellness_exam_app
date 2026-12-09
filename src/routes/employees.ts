import { Router, type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import type { PrismaClient } from "@prisma/client";
import { requireHrAuth } from "../lib/auth.js";
import type { EmailSender } from "../lib/email/types.js";
import type { BlobStorage } from "../lib/blobStorage.js";
import { upsertEmployeeAndSendLink, upsertSpouseRecord, deleteEmployee } from "../services/roster.js";
import { importCycle } from "../services/importCycle.js";
import { renderEmployeesPage, type EmployeeRow } from "../views/employeesPage.js";
import { toIdArray } from "../lib/requestArrays.js";
import { recordAudit } from "../services/auditLog.js";
import { defaultCycleYear } from "../lib/formFiles.js";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

type RosterRow = {
  id: string;
  fullName: string;
  email: string | null;
  employeeIdExternal: string | null;
  active: boolean;
  recordType: string;
  linkedEmployee: { fullName: string } | null;
  spouseRecords: { id: string; fullName: string }[];
};

function toEmployeeRows(employees: RosterRow[]): EmployeeRow[] {
  return employees.map((e) => ({
    id: e.id,
    fullName: e.fullName,
    email: e.email,
    employeeIdExternal: e.employeeIdExternal,
    active: e.active,
    recordType: e.recordType === "spouse" ? "spouse" : "employee",
    linkedEmployeeName: e.linkedEmployee?.fullName ?? null,
    spouseName: e.spouseRecords[0]?.fullName ?? null,
  }));
}

/** Options for the "associate with employee" selector when adding a spouse (this cycle's census only). */
async function activeEmployeeOptions(prisma: PrismaClient, cycleYear: number): Promise<{ id: string; fullName: string }[]> {
  const employees = await prisma.employee.findMany({
    where: { recordType: "employee", active: true, cycleYear },
    select: { id: true, fullName: true },
    orderBy: { fullName: "asc" },
  });
  return employees;
}

/** Parses a positive-integer year from a query/body value, or undefined. */
function parseYear(value: unknown): number | undefined {
  const year = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isInteger(year) && year > 0 ? year : undefined;
}

/** Where to send the user after acting on a row: back to the same cycle's listing. */
function listingUrl(year: number | undefined, params: Record<string, string> = {}): string {
  const query = new URLSearchParams(params);
  if (year) query.set("year", String(year));
  const qs = query.toString();
  return `/dashboard/employees${qs ? `?${qs}` : ""}`;
}

export function createEmployeesRouter(prisma: PrismaClient, emailSender: EmailSender, blobStorage: BlobStorage): Router {
  const router = Router();

  /** Every cycle year that has a census, plus the upcoming/default one, newest first. */
  async function availableYears(selected: number): Promise<number[]> {
    const rows = await prisma.employee.findMany({ select: { cycleYear: true }, distinct: ["cycleYear"] });
    return [...new Set([...rows.map((r) => r.cycleYear), defaultCycleYear(), selected])].sort((a, b) => b - a);
  }

  /** Renders the census for one cycle year. */
  async function renderListing(
    req: Request,
    year: number,
    extra: Partial<Parameters<typeof renderEmployeesPage>[0]> = {}
  ): Promise<string> {
    const employees = await prisma.employee.findMany({
      where: { cycleYear: year },
      orderBy: { fullName: "asc" },
      include: { linkedEmployee: { select: { fullName: true } }, spouseRecords: { select: { id: true, fullName: true } } },
    });
    return renderEmployeesPage({
      hrUser: req.session.hrUser!,
      cycleYear: year,
      availableYears: await availableYears(year),
      importCycleYear: defaultCycleYear(),
      employees: toEmployeeRows(employees),
      employeeOptions: await activeEmployeeOptions(prisma, year),
      ...extra,
    });
  }

  router.get("/", requireHrAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      // Default to the newest cycle that has a census; fall back to the
      // upcoming cycle when nothing has been imported yet.
      let year = parseYear(req.query.year);
      if (!year) {
        const newest = await prisma.employee.findMany({ select: { cycleYear: true }, distinct: ["cycleYear"] });
        year = newest.length ? Math.max(...newest.map((r) => r.cycleYear)) : defaultCycleYear();
      }
      const addResult =
        req.query.added === "added" || req.query.added === "exists" || req.query.added === "added_email_failed"
          ? req.query.added
          : undefined;
      res.send(
        await renderListing(req, year, {
          addResult,
          deleted: req.query.deleted === "1",
          bulkDeleted: typeof req.query.bulkDeleted === "string" ? Number(req.query.bulkDeleted) || undefined : undefined,
        })
      );
    } catch (err) {
      next(err);
    }
  });

  router.get("/csv-template", requireHrAuth, (_req: Request, res: Response) => {
    const template =
      "record_type,full_name,email,employee_id_external\n" +
      "employee,Jane Doe,jane.doe@example.com,E12345\n" +
      "spouse,John Doe,,E12345\n" +
      "employee,John Smith,john.smith@example.com,E12346\n";
    res.type("text/csv").attachment("employee-roster-template.csv").send(template);
  });

  router.post("/", requireHrAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { recordType, fullName, email, employeeIdExternal, linkedEmployeeId } = req.body ?? {};
      const cycleYear = parseYear(req.body?.cycleYear);
      if (!fullName || !cycleYear) {
        res.status(400).send("fullName and cycleYear are required.");
        return;
      }

      if (recordType === "spouse") {
        if (!linkedEmployeeId) {
          res.status(400).send("Select which employee this spouse belongs to.");
          return;
        }
        const primary = await prisma.employee.findUnique({ where: { id: linkedEmployeeId } });
        if (!primary || primary.cycleYear !== cycleYear) {
          res.status(400).send("That employee is not in this cycle's census.");
          return;
        }
        await upsertSpouseRecord(prisma, {
          fullName,
          email: email || undefined,
          employeeIdExternal: employeeIdExternal || undefined,
          linkedEmployeeId,
        });
        await recordAudit(prisma, {
          actor: req.session.hrUser!.email,
          action: "add_spouse",
          subject: fullName,
          targetId: linkedEmployeeId,
          cycleYear,
          detail: `spouse of ${primary.fullName}`,
        });
        res.redirect(303, listingUrl(cycleYear, { added: "added" }));
        return;
      }

      if (!email) {
        res.status(400).send("email is required for an employee record.");
        return;
      }
      const result = await upsertEmployeeAndSendLink(prisma, emailSender, {
        fullName,
        email,
        employeeIdExternal: employeeIdExternal || undefined,
        cycleYear,
      });
      await recordAudit(prisma, {
        actor: req.session.hrUser!.email,
        action: "add_employee",
        subject: fullName,
        targetId: result.employeeId,
        cycleYear,
        detail: !result.recordCreated ? "already had a record this cycle" : result.emailSent ? "link emailed" : "link email failed",
      });
      const added = !result.recordCreated ? "exists" : result.emailSent ? "added" : "added_email_failed";
      res.redirect(303, listingUrl(cycleYear, { added }));
    } catch (err) {
      next(err);
    }
  });

  router.post("/import", requireHrAuth, upload.single("csv"), async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.file) {
        res.status(400).send("No CSV file uploaded.");
        return;
      }
      const cycleYear = parseYear(req.body?.cycleYear);
      if (!cycleYear) {
        res.status(400).send("cycleYear is required.");
        return;
      }
      const csvContent = req.file.buffer.toString("utf-8");
      const result = await importCycle(prisma, emailSender, {
        csvContent,
        cycleYear,
        uploadedBy: req.session.hrUser!.email,
      });

      await recordAudit(prisma, {
        actor: req.session.hrUser!.email,
        action: "import_csv",
        cycleYear,
        detail:
          `${result.employeesSeen} row(s): ${result.recordsCreated} created, ${result.recordsSkippedExisting} already existed, ` +
          `${result.emailsSent} emailed, ${result.spousesLinked} spouse(s) linked, ${result.rowErrors.length} row error(s)`,
      });
      res.send(await renderListing(req, cycleYear, { importResult: result }));
    } catch (err) {
      next(err);
    }
  });

  router.post("/:id/deactivate", requireHrAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employee = await prisma.employee.update({ where: { id: req.params.id }, data: { active: false } });
      await recordAudit(prisma, {
        actor: req.session.hrUser!.email,
        action: "deactivate",
        subject: employee.fullName,
        targetId: employee.id,
        cycleYear: employee.cycleYear,
      });
      res.redirect(303, listingUrl(employee.cycleYear));
    } catch (err) {
      next(err);
    }
  });

  router.post("/:id/reactivate", requireHrAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employee = await prisma.employee.update({ where: { id: req.params.id }, data: { active: true } });
      await recordAudit(prisma, {
        actor: req.session.hrUser!.email,
        action: "reactivate",
        subject: employee.fullName,
        targetId: employee.id,
        cycleYear: employee.cycleYear,
      });
      res.redirect(303, listingUrl(employee.cycleYear));
    } catch (err) {
      next(err);
    }
  });

  router.post("/:id/delete", requireHrAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      // Read the cycle first: after the delete the row is gone.
      const employee = await prisma.employee.findUnique({ where: { id: req.params.id } });
      const spouse = employee ? await prisma.employee.findFirst({ where: { recordType: "spouse", linkedEmployeeId: employee.id } }) : null;
      const deleted = await deleteEmployee(prisma, blobStorage, req.params.id);
      if (deleted && employee) {
        await recordAudit(prisma, {
          actor: req.session.hrUser!.email,
          action: "delete_employee",
          subject: employee.fullName,
          targetId: employee.id,
          cycleYear: employee.cycleYear,
          detail: spouse ? `also deleted spouse record: ${spouse.fullName}` : null,
        });
      }
      res.redirect(303, listingUrl(employee?.cycleYear, { deleted: "1" }));
    } catch (err) {
      next(err);
    }
  });

  router.post("/bulk-delete", requireHrAuth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ids = toIdArray(req.body?.ids);
      // The listing shows one cycle at a time; the form carries it so we can
      // send the user back to the same cycle.
      const year = parseYear(req.body?.year);
      // Count what was really deleted: selecting an employee and their spouse
      // deletes both with the employee, so the spouse's own id finds nothing.
      let deleted = 0;
      for (const id of ids) {
        const employee = await prisma.employee.findUnique({ where: { id } });
        const spouse = employee ? await prisma.employee.findFirst({ where: { recordType: "spouse", linkedEmployeeId: employee.id } }) : null;
        if (await deleteEmployee(prisma, blobStorage, id)) {
          deleted++;
          await recordAudit(prisma, {
            actor: req.session.hrUser!.email,
            action: "delete_employee",
            subject: employee?.fullName ?? null,
            targetId: id,
            cycleYear: employee?.cycleYear ?? null,
            detail: spouse ? `bulk; also deleted spouse record: ${spouse.fullName}` : "bulk",
          });
        }
      }
      res.redirect(303, listingUrl(year, { bulkDeleted: String(deleted) }));
    } catch (err) {
      next(err);
    }
  });

  return router;
}
