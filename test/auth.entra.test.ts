import { describe, expect, it, vi } from "vitest";
import request from "supertest";

// Entra mode, with Microsoft's client replaced by a stand-in (no real tenant).
vi.hoisted(() => {
  process.env.AUTH_MODE = "entra";
  process.env.ENTRA_TENANT_ID = "tenant-1";
  process.env.ENTRA_CLIENT_ID = "client-1";
  process.env.ENTRA_CLIENT_SECRET = "secret-1";
  process.env.ENTRA_REDIRECT_URI = "http://localhost:3000/auth/callback";
  process.env.HR_GROUP_OBJECT_ID = "hr-group";
});

const claims = vi.hoisted(() => ({
  current: { name: "Hana HR", preferred_username: "hana@example.com", groups: ["hr-group"] } as Record<string, unknown>,
}));

vi.mock("@azure/msal-node", () => ({
  ConfidentialClientApplication: class {
    async getAuthCodeUrl(params: { state: string }) {
      return `https://login.example.test/authorize?state=${params.state}`;
    }
    async acquireTokenByCode() {
      return { idTokenClaims: claims.current };
    }
  },
}));

import { createApp } from "../src/server.js";
import { safeReturnTo } from "../src/routes/auth.js";
import { createFakePrisma } from "./fakePrisma.js";
import { createFakeBlobStorage, createFakeEmailSender } from "./fakes.js";

function newApp() {
  return createApp(createFakePrisma() as any, createFakeBlobStorage(), createFakeEmailSender());
}

/** Starts a sign-in and returns the agent (holding the session) plus the state Microsoft was given. */
async function startSignIn(app: ReturnType<typeof newApp>, returnTo = "/dashboard") {
  const agent = request.agent(app);
  const res = await agent.get(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  expect(res.status).toBe(302);
  const state = new URL(res.headers.location).searchParams.get("state")!;
  return { agent, state };
}

describe("safeReturnTo", () => {
  it("allows same-site paths and refuses anything that could leave the site", () => {
    expect(safeReturnTo("/dashboard?year=2026")).toBe("/dashboard?year=2026");
    for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example", "evil", "", undefined, "/a\r\nb"]) {
      expect(safeReturnTo(bad)).toBe("/dashboard");
    }
  });
});

describe("Entra sign-in", () => {
  it("sends a random state that is not the return path", async () => {
    const { state } = await startSignIn(newApp(), "/dashboard/employees");
    expect(state).toMatch(/^[0-9a-f]{48}$/);
  });

  it("completes when Microsoft returns the same state, and lands on the page the user asked for", async () => {
    const { agent, state } = await startSignIn(newApp(), "/dashboard/employees?year=2027");

    const cb = await agent.get(`/auth/callback?code=abc&state=${state}`);
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe("/dashboard/employees?year=2027");
    expect((await agent.get("/dashboard")).status).toBe(200);
  });

  it("refuses a callback whose state doesn't match, and does not sign in", async () => {
    const { agent } = await startSignIn(newApp());

    const cb = await agent.get("/auth/callback?code=abc&state=forged");
    expect(cb.status).toBe(400);
    expect(cb.text).toContain("could not be verified");
    expect((await agent.get("/dashboard")).status).toBe(302);
  });

  it("refuses a callback with no sign-in started in this browser", async () => {
    const res = await request(newApp()).get("/auth/callback?code=abc&state=whatever");
    expect(res.status).toBe(400);
  });

  it("only accepts a state once", async () => {
    const { agent, state } = await startSignIn(newApp());
    expect((await agent.get(`/auth/callback?code=abc&state=${state}`)).status).toBe(302);
    await agent.get("/auth/logout");
    expect((await agent.get(`/auth/callback?code=abc&state=${state}`)).status).toBe(400);
  });

  it("ignores an off-site return path", async () => {
    const { agent, state } = await startSignIn(newApp(), "//evil.example");
    const cb = await agent.get(`/auth/callback?code=abc&state=${state}`);
    expect(cb.headers.location).toBe("/dashboard");
  });

  it("still enforces the HR group", async () => {
    claims.current = { name: "Not HR", preferred_username: "x@example.com", groups: ["other"] };
    try {
      const { agent, state } = await startSignIn(newApp());
      const cb = await agent.get(`/auth/callback?code=abc&state=${state}`);
      expect(cb.status).toBe(403);
      expect((await agent.get("/dashboard")).status).toBe(302);
    } finally {
      claims.current = { name: "Hana HR", preferred_username: "hana@example.com", groups: ["hr-group"] };
    }
  });

  it("issues a new session id when sign-in completes", async () => {
    const agent = request.agent(newApp());
    const login = await agent.get("/auth/login?returnTo=%2Fdashboard");
    const before = String(login.headers["set-cookie"]).match(/connect\.sid=[^;]+/)![0];
    const state = new URL(login.headers.location).searchParams.get("state")!;

    const cb = await agent.get(`/auth/callback?code=abc&state=${state}`);
    const after = String(cb.headers["set-cookie"]).match(/connect\.sid=[^;]+/)![0];
    expect(after).not.toBe(before);
  });
});
