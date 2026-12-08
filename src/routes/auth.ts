import { randomBytes, timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response, type NextFunction } from "express";
import { ConfidentialClientApplication } from "@azure/msal-node";
import { getEnv } from "../config/env.js";
import { escapeHtml } from "../lib/html.js";
import { renderLayout } from "../views/layout.js";
import type { HrUser } from "../lib/auth.js";

export function safeReturnTo(value: unknown): string {
  // Only allow same-origin relative paths, never an absolute/external URL.
  // "//host" and "/\host" start with "/" too but browsers read them as
  // protocol-relative URLs to another site, so they are refused as well.
  return typeof value === "string" && /^\/(?![/\\])/.test(value) && !/[\r\n]/.test(value) ? value : "/dashboard";
}

function sameState(expected: string, actual: unknown): boolean {
  if (typeof actual !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Destroying our own session isn't enough to sign a user out under Entra ID
 * SSO: their browser still holds an active Microsoft session, so hitting
 * /auth/login again just silently re-authenticates them without ever
 * showing a login prompt — "Sign out" looks like it does nothing. Routing
 * through Microsoft's own logout endpoint first (documented at
 * https://learn.microsoft.com/entra/identity-platform/v2-protocols-oidc#send-a-sign-out-request)
 * ends that session too, then bounces back to postLogoutRedirectUri.
 */
export function buildEntraLogoutUrl(tenantId: string, postLogoutRedirectUri: string): string {
  return `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/logout?post_logout_redirect_uri=${encodeURIComponent(postLogoutRedirectUri)}`;
}

export function createAuthRouter(): Router {
  const router = Router();
  const env = getEnv();

  if (env.AUTH_MODE === "mock") {
    router.get("/login", (req: Request, res: Response) => {
      const returnTo = safeReturnTo(req.query.returnTo);
      res.send(
        renderLayout(
          "HR Sign In (Dev)",
          `
<h1>Dev Sign-In</h1>
<p><strong>AUTH_MODE=mock</strong> — this is a local development bypass, not real
authentication. The app refuses to start this way when NODE_ENV=production.</p>
<form method="post" action="/auth/login">
  <input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}" />
  <button type="submit">Sign in as Dev HR User</button>
</form>
`
        )
      );
    });

    router.post("/login", (req: Request, res: Response) => {
      const hrUser: HrUser = { name: "Dev HR User", email: "dev-hr@standardnutrition.com" };
      req.session.hrUser = hrUser;
      res.redirect(safeReturnTo(req.body?.returnTo));
    });
  } else {
    const msalClient = new ConfidentialClientApplication({
      auth: {
        clientId: env.ENTRA_CLIENT_ID!,
        authority: `https://login.microsoftonline.com/${env.ENTRA_TENANT_ID}`,
        clientSecret: env.ENTRA_CLIENT_SECRET!,
      },
    });

    router.get("/login", async (req: Request, res: Response, next: NextFunction) => {
      try {
        const returnTo = safeReturnTo(req.query.returnTo);
        // A random value tied to this browser's session: when Microsoft sends
        // the browser back, the callback only proceeds if it returns the same
        // value, so a sign-in someone else started can't be completed here.
        const state = randomBytes(24).toString("hex");
        req.session.authFlow = { state, returnTo };
        const url = await msalClient.getAuthCodeUrl({
          scopes: ["User.Read"],
          redirectUri: env.ENTRA_REDIRECT_URI!,
          state,
        });
        // Make sure the session is stored before the browser leaves.
        req.session.save((err) => (err ? next(err) : res.redirect(url)));
      } catch (err) {
        next(err);
      }
    });

    router.get("/callback", async (req: Request, res: Response, next: NextFunction) => {
      try {
        const code = req.query.code;
        if (typeof code !== "string") {
          res.status(400).send("Missing authorization code.");
          return;
        }
        const flow = req.session.authFlow;
        delete req.session.authFlow; // one use only
        if (!flow || !sameState(flow.state, req.query.state)) {
          res
            .status(400)
            .send(
              renderLayout(
                "Sign-in could not be verified",
                `<h1>Sign-in could not be verified</h1><p>Please <a href="/auth/login">try signing in again</a>.</p>`
              )
            );
          return;
        }
        const result = await msalClient.acquireTokenByCode({
          code,
          scopes: ["User.Read"],
          redirectUri: env.ENTRA_REDIRECT_URI!,
        });
        const claims = result?.idTokenClaims as Record<string, unknown> | undefined;
        if (!claims) {
          res.status(401).send("Sign-in failed.");
          return;
        }
        if (env.HR_GROUP_OBJECT_ID) {
          const groups = Array.isArray(claims.groups) ? (claims.groups as string[]) : [];
          if (!groups.includes(env.HR_GROUP_OBJECT_ID)) {
            res.status(403).send("Your account is not a member of the HR group required for dashboard access.");
            return;
          }
        }
        const hrUser: HrUser = {
          name: (claims.name as string | undefined) ?? (claims.preferred_username as string | undefined) ?? "HR User",
          email: (claims.preferred_username as string | undefined) ?? (claims.email as string | undefined) ?? "",
        };
        // A fresh session id on sign-in, so an id known before login is useless after it.
        await new Promise<void>((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
        req.session.hrUser = hrUser;
        res.redirect(safeReturnTo(flow.returnTo));
      } catch (err) {
        next(err);
      }
    });
  }

  router.get("/logout", (req: Request, res: Response, next: NextFunction) => {
    req.session.destroy((err) => {
      if (err) {
        next(err);
        return;
      }
      if (env.AUTH_MODE === "entra") {
        res.redirect(buildEntraLogoutUrl(env.ENTRA_TENANT_ID!, `${env.APP_BASE_URL}/auth/login`));
        return;
      }
      res.redirect("/auth/login");
    });
  });

  return router;
}
