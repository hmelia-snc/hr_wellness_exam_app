import { afterEach, describe, expect, it, vi } from "vitest";

// getEnv() caches, so each case loads a fresh copy of the module.
async function loadEnv(overrides: Record<string, string | undefined>) {
  const saved = { ...process.env };
  Object.assign(process.env, overrides);
  for (const [key, value] of Object.entries(overrides)) if (value === undefined) delete process.env[key];
  vi.resetModules();
  try {
    const { getEnv } = await import("../src/config/env.js");
    return getEnv();
  } finally {
    process.env = saved;
  }
}

const entraProd = {
  NODE_ENV: "production",
  AUTH_MODE: "entra",
  ENTRA_TENANT_ID: "t",
  ENTRA_CLIENT_ID: "c",
  ENTRA_CLIENT_SECRET: "s",
  ENTRA_REDIRECT_URI: "https://example.test/auth/callback",
};

afterEach(() => vi.resetModules());

describe("HR_GROUP_OBJECT_ID", () => {
  it("is required when signing in with Entra in production (it must not fail open)", async () => {
    await expect(loadEnv({ ...entraProd, HR_GROUP_OBJECT_ID: undefined })).rejects.toThrow(/HR_GROUP_OBJECT_ID/);
  });

  it("is accepted when set", async () => {
    const env = await loadEnv({ ...entraProd, HR_GROUP_OBJECT_ID: "group-1" });
    expect(env.HR_GROUP_OBJECT_ID).toBe("group-1");
  });

  it("stays optional outside production", async () => {
    const env = await loadEnv({ ...entraProd, NODE_ENV: "development", HR_GROUP_OBJECT_ID: undefined });
    expect(env.AUTH_MODE).toBe("entra");
  });
});
