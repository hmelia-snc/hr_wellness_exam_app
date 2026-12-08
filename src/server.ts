import path from "node:path";
import express, { type Request, type Response, type NextFunction } from "express";
import session from "express-session";
import rateLimit from "express-rate-limit";
import { MulterError } from "multer";
import type { PrismaClient } from "@prisma/client";
import { createPhysicalRouter } from "./routes/physical.js";
import { createAuthRouter } from "./routes/auth.js";
import { createDashboardRouter } from "./routes/dashboard.js";
import { createEmployeesRouter } from "./routes/employees.js";
import type { BlobStorage } from "./lib/blobStorage.js";
import type { EmailSender } from "./lib/email/types.js";
import type { FormVerifier } from "./lib/verification/types.js";
import { getEnv } from "./config/env.js";
import { renderHomePage } from "./views/homePage.js";
import { renderBlockedPage, renderUploadErrorPage } from "./views/physicalPage.js";

export function createApp(
  prisma: PrismaClient,
  blobStorage: BlobStorage,
  emailSender: EmailSender,
  formVerifier?: FormVerifier
) {
  const app = express();
  const env = getEnv();

  // App Service (and most PaaS hosts) sit behind a reverse proxy; without
  // this, req.secure is always false, so the session cookie's
  // secure:NODE_ENV==='production' below would never actually apply.
  app.set("trust proxy", 1);

  app.get("/healthz", (_req: Request, res: Response) => {
    res.status(200).send("ok");
  });

  app.use("/branding", express.static(path.resolve(process.cwd(), "assets/branding")));

  // Everything below is a signed-in HR page or a link-token page showing
  // medical forms: don't let browsers or shared PCs keep copies (including for
  // the back button), don't let a browser guess a file's type, don't leak the
  // token-bearing URL in a Referer header, and keep these pages out of
  // search indexes.
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    next();
  });

  app.use(
    session({
      secret: env.SESSION_SECRET,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: "lax",
        secure: env.NODE_ENV === "production",
      },
    })
  );
  app.use(express.urlencoded({ extended: false }));

  // Spec requirement: rate-limit the token-based upload/download endpoints
  // to blunt token-enumeration attempts. Only failed requests count (an
  // unknown token is a 404): counting every page view, download and upload
  // would let a dozen employees on one office IP lock each other out, while
  // guessing tokens — the thing this exists to stop — only ever produces
  // failures.
  const physicalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req: Request, res: Response) => {
      res.status(429).send(renderBlockedPage("too_many"));
    },
  });

  app.get("/", (_req: Request, res: Response) => {
    res.send(renderHomePage());
  });

  app.use("/wellness-exam", physicalLimiter, createPhysicalRouter(prisma, blobStorage, emailSender, formVerifier));
  app.use("/auth", createAuthRouter());
  app.use("/dashboard", createDashboardRouter(prisma, emailSender, blobStorage));
  app.use("/dashboard/employees", createEmployeesRouter(prisma, emailSender, blobStorage));

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    // Upload problems rejected by multer (size/type) happen before the route
    // handler runs, so they land here; show the employee a readable page with
    // a way back to their upload page instead of bare text.
    const uploadPath = /^\/wellness-exam\/([^/?#]+)\/upload/.exec(req.originalUrl);
    const backHref = uploadPath ? `/wellness-exam/${uploadPath[1]}` : undefined;
    if (err instanceof MulterError && err.code === "LIMIT_FILE_SIZE") {
      res.status(413).send(
        renderUploadErrorPage(
          {
            en: `That file is larger than ${env.MAX_UPLOAD_MB} MB. Please choose a smaller file.`,
            es: `Ese archivo supera ${env.MAX_UPLOAD_MB} MB. Elija un archivo más pequeño.`,
          },
          backHref
        )
      );
      return;
    }
    if (err instanceof Error && err.message.startsWith("Unsupported file type")) {
      res.status(400).send(
        renderUploadErrorPage(
          { en: "Please upload a PDF, JPG, or PNG file.", es: "Suba un archivo PDF, JPG o PNG." },
          backHref
        )
      );
      return;
    }
    console.error(err);
    res.status(500).send("Something went wrong.");
  });

  return app;
}
