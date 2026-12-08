import type { Request, Response, NextFunction } from "express";

export interface HrUser {
  name: string;
  email: string;
}

declare module "express-session" {
  interface SessionData {
    hrUser?: HrUser;
    // In-flight Entra sign-in: the random `state` we sent to Microsoft and the
    // page to return to, checked when Microsoft sends the browser back.
    authFlow?: { state: string; returnTo: string };
  }
}

export function requireHrAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.session.hrUser) {
    next();
    return;
  }
  res.redirect(`/auth/login?returnTo=${encodeURIComponent(req.originalUrl)}`);
}
