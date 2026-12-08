import { prisma } from "../db/client.js";
import { getBlobStorage } from "../lib/blobStorage.js";
import { getEmailSender } from "../lib/email/index.js";
import { getFormVerifier } from "../lib/verification/index.js";
import { createApp } from "../server.js";
import { sweepUnverifiedRecords } from "../services/verifyRecord.js";
import { getEnv } from "../config/env.js";

// Last-resort safety net: a rejected promise that isn't awaited/caught
// anywhere (a bug in a route handler, a future fire-and-forget call, etc.)
// would otherwise crash the entire Node process by default, taking every
// in-flight request down with it over one transient error. Logging and
// continuing means the one bad code path fails on its own instead of
// taking the whole site offline.
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection (server kept running):", reason);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception (server kept running):", err);
});

const env = getEnv();
const blobStorage = getBlobStorage();
const formVerifier = getFormVerifier();
const app = createApp(prisma, blobStorage, getEmailSender(), formVerifier);

// The automatic form check runs in this process after the upload response, so
// a restart or deploy in those few seconds loses it. Re-run any that never got
// a note: shortly after start-up, then hourly.
async function sweep(): Promise<void> {
  try {
    const rechecked = await sweepUnverifiedRecords(prisma, blobStorage, formVerifier);
    if (rechecked > 0) console.log(`[sweep] re-ran the automatic check for ${rechecked} upload(s) that had none.`);
  } catch (err) {
    console.error("[sweep] unverified-upload sweep failed:", err instanceof Error ? err.message : err);
  }
}
setTimeout(sweep, 60 * 1000).unref();
setInterval(sweep, 60 * 60 * 1000).unref();

app.listen(env.PORT, () => {
  console.log(`HR Physical Form Tracker listening on http://localhost:${env.PORT}`);
});
