import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/server.js";
import { generateToken } from "../src/lib/token.js";
import { createFakePrisma } from "./fakePrisma.js";
import { createFakeBlobStorage, createFakeEmailSender } from "./fakes.js";

function newApp(prisma = createFakePrisma()) {
  return createApp(prisma as any, createFakeBlobStorage(), createFakeEmailSender());
}

describe("response headers", () => {
  it("keeps HR pages and token pages out of caches, search indexes and Referer headers", async () => {
    const app = newApp();
    for (const path of ["/dashboard", "/wellness-exam/not-a-real-token", "/auth/login"]) {
      const res = await request(app).get(path);
      expect(res.headers["cache-control"], path).toBe("no-store");
      expect(res.headers["x-content-type-options"], path).toBe("nosniff");
      expect(res.headers["referrer-policy"], path).toBe("no-referrer");
      expect(res.headers["x-robots-tag"], path).toContain("noindex");
    }
  });

  it("doesn't mark the logo as uncacheable", async () => {
    const res = await request(newApp()).get("/branding/logo-horizontal.png");
    expect(res.headers["cache-control"]).not.toBe("no-store");
  });
});

describe("upload page rate limit", () => {
  it("doesn't count successful page views, so many employees behind one office IP aren't locked out", async () => {
    const prisma = createFakePrisma();
    const employee = await prisma.employee.create({
      data: { email: "limit@example.com", fullName: "Limit Test", cycleYear: 2026, active: true },
    });
    const { rawToken, tokenHash } = generateToken();
    prisma._state.physicalRecords.push({
      id: "limit-rec",
      employeeId: employee.id,
      cycleYear: 2026,
      tokenHash,
      tokenExpiresAt: new Date(Date.now() + 86_400_000),
      status: "sent",
    });
    const app = newApp(prisma);

    for (let i = 0; i < 70; i++) {
      const res = await request(app).get(`/wellness-exam/${rawToken}`);
      expect(res.status).toBe(200);
    }
  });

  it("still blocks repeated failed lookups with a readable bilingual page", async () => {
    const app = newApp();
    let last = 0;
    let text = "";
    for (let i = 0; i < 65; i++) {
      const res = await request(app).get("/wellness-exam/not-a-real-token");
      last = res.status;
      text = res.text;
    }
    expect(last).toBe(429);
    expect(text).toContain("Too many requests");
    expect(text).toContain("Demasiadas solicitudes");
  });
});
