# HR Annual Physical Form Tracker

**Status: v1.0.0-beta.1** — deployed and running on Azure App Service
(`snc-wellness-exam-verification`; migrated from `hr-physical-tracker` — see
"URL/hostname migration" in DEPLOYMENT.md), with real Entra ID app
registrations wired up for both mail-send and dashboard SSO. Employee-facing
wording and URLs say "Wellness Exam Verification," matching the actual form.

Build order from the spec:
- **Step 1:** data model, CSV import, token generation, email send (status → `sent`)
- **Step 2:** the employee-facing `/wellness-exam/{token}` page — pick a language,
  download the blank form, upload the completed one (no name/email re-entry
  needed — the unique token is the identity), status → `needs_review`. Once
  uploaded, the document previews inline next to the form.
- **Step 4 (partial):** a secured `/dashboard` — status table with a Resend
  action per record, plus `/dashboard/employees` for adding/deactivating
  employees and CSV bulk import. Auth defaults to a local dev bypass
  (`AUTH_MODE=mock`); production runs `AUTH_MODE=entra`.

Automatic form checking (OCR, advisory only) and CSV export are built; see
the HR dashboard section and DEPLOYMENT.md.

### How statuses work

| Status | Meaning | How it gets there |
|---|---|---|
| `sent` | Link issued, nothing uploaded | Import/add, or HR **Resend** (which also clears any upload) |
| `needs_review` | A form was uploaded and waits for HR | Employee/spouse upload. OCR only adds a note; it never approves |
| `rejected` | HR sent it back with a reason | HR **Reject** (emails the reason; the employee uploads again) |
| `completed` | HR approved it | HR **Approve** — the only way. Needs an uploaded file in `needs_review` |
| `received` | Legacy name for "uploaded" | Nothing writes it any more; old rows still work |

The dashboard also shows a derived **Waiting on Spouse** when an employee is
approved but their spouse's form isn't. The rules live in `src/lib/status.ts`.

See [DEPLOYMENT.md](DEPLOYMENT.md) for getting this running on Azure App
Service.

## Prerequisites

- Node.js 22 (the deployed runtime; `engines` allows 20+) and npm
- Docker (for local SQL Server + Azurite, matching Azure SQL and Blob Storage)

## Setup

```bash
npm install
cp .env.example .env    # then fill in as needed, see below
docker compose up -d    # starts local SQL Server (1433) + Azurite blob emulator (10000)
npx prisma migrate dev  # creates the schema
```

By default `EMAIL_MODE=mock`, so no Entra/Graph credentials are required to
try this locally — sends are logged to the console instead. Set
`EMAIL_MODE=graph` and fill in `AZURE_TENANT_ID` / `AZURE_CLIENT_ID` /
`AZURE_CLIENT_SECRET` once an Entra app registration with an application-level
`Mail.Send` permission (admin-consented) exists.

`AZURE_STORAGE_CONNECTION_STRING` defaults to Azurite's well-known, publicly
documented dev account key — safe to leave as-is for local dev, replace with a
real Azure Storage connection string in prod.

`AUTH_MODE` defaults to `mock` (a "Dev Sign-In" button, no real credential
check — the app refuses to start this way if `NODE_ENV=production`). Set
`AUTH_MODE=entra` and fill in the four `ENTRA_*` vars once a real Entra ID app
registration exists; `HR_GROUP_OBJECT_ID` optionally restricts dashboard
access to one security group.

## Running an import (step 1)

```bash
npm run import-cycle -- --file ./employees.csv --year 2026 --uploaded-by "your.name@standardnutrition.com"
```

CSV columns: `full_name` (or `name`), `email`, and optionally
`employee_id_external` (or `employee_id`). Re-running the same file/year is
safe — employees who already have a record for that `cycleYear` are left
untouched, so it won't reset in-progress statuses or resend emails. In
`EMAIL_MODE=mock`, the console log for each send includes the link with the
raw token — use one of those to try the step 2 page below.

## Running the employee-facing server (step 2)

```bash
npm run dev
```

Serves `http://localhost:3000/wellness-exam/{token}`. The page:
- always offers both form languages for download
  (`GET /wellness-exam/{token}/download?lang=en|es`, streamed from
  `assets/forms/wellness-exam-{en,es}.pdf`)
- accepts an upload (`POST /wellness-exam/{token}/upload`, field name `form`;
  PDF/JPG/PNG, capped at `MAX_UPLOAD_MB`) — no name/email re-entry needed,
  since the unique token itself is the identity
- once uploaded, previews the document inline next to the form
  (`GET /wellness-exam/{token}/uploaded-file` — `<img>` for JPG/PNG, the browser's
  native PDF viewer via `<iframe>` for PDFs)
- shows a blocked page (no download/upload) once the form is `completed` —
  unless a linked spouse's form is still outstanding, in which case the same
  link keeps working for them — or once the token is past `tokenExpiresAt`
  (the expired page shows the HR mailbox)
- shows a rejected form's reason (and a rejected spouse form's), states the
  upload size limit, checks size/type in the browser before a slow upload, and
  disables the button on submit so a double tap can't upload twice
- rate-limits *failed* requests only (60 per 15 min per IP) per the spec's
  token-enumeration note, so many employees behind one office IP aren't locked
  out by normal use

## HR dashboard (step 4, partial)

Same `npm run dev` server. Visit `http://localhost:3000/dashboard` —
unauthenticated requests redirect to `/auth/login`. In the default
`AUTH_MODE=mock`, click "Sign in as Dev HR User" (no real credential check);
in `AUTH_MODE=entra`, this redirects to a real Microsoft sign-in. Once in,
`/dashboard?year=2026&status=needs_review` shows every employee's status for that
cycle with sent/received/completed timestamps, filterable by status, plus a
**Resend** button per row — regenerates that record's token (invalidating
the old link), clears any uploaded-file/received/completed state, deletes the
old file, resets status to `sent`, and re-sends the email. Works from any
status, and asks for confirmation when something would be discarded. Approve,
Reject, View file and Export CSV are covered in DEPLOYMENT.md.

**Get Link** button per row — shows the employee's *existing* link (their
token is stored in plain text alongside its hash — see "Token storage"
below) without touching anything, so sharing it again doesn't invalidate
what was already emailed. Only falls back to generating a fresh token
(invalidating the old one, same as Resend) if there's no usable token on
file yet or it's expired.

**Reject** button per row — opens a modal for a reason, then marks the
record `rejected`, clears received/completed state, and emails the employee
the reason plus their *existing* link (same non-invalidating behavior as Get
Link) so they can fix and resubmit without a new link.

**Bulk actions** — checkboxes per row (a "select all" in the header) plus an
"Approve Selected" / "Resend Selected" / "Reject Selected" toolbar above the
table; Reject Selected applies one shared reason to every selected record.
Resend/Reject silently skip any selected row whose employee is inactive.

**Manage Employees** (`/dashboard/employees`, linked from the main
dashboard) — **each cycle year has its own employee listing (census)**; a
year picker switches between them. Add a single employee (name/email/optional
external ID, immediately creates a record in the selected cycle and sends the
link) or upload a CSV (same underlying `importCycle` the CLI uses — importing
into a new year creates that year's census), deactivate/reactivate an
employee (`Employee.active`, a soft toggle), and bulk-delete via row
checkboxes + a "Delete Selected" button (a full purge — see `deleteEmployee`,
irreversible). Deactivating or deleting someone only affects the cycle being
viewed: the same person is a separate `Employee` row (with `cycleYear`) in each
cycle, so their other cycles are untouched.

Approve only works on a record that has an uploaded file awaiting review
(bulk Approve skips the rest and reports how many). Reject and "Get Link" never
discard an upload — if the link has expired they only replace the token.

## Tests

```bash
npm test
```

200+ tests across token generation/hashing, CSV parsing, the import service's
orchestration + idempotency, token validation, OCR note handling, the
`/wellness-exam/*` routes, and the `/dashboard`, `/dashboard/employees` and
`/auth` routes (including a mocked Entra sign-in), via `supertest` against the
Express app with a fake Prisma client and a fake blob storage backend — none
require a live database, SQL Server, or Azurite. CI also runs `tsc --noEmit`
(which covers `test/`).

## What's verified

Confirmed against a live local environment (Docker SQL Server + Azurite), not
just fakes/mocks:
- `docker compose up -d` + `npx prisma migrate dev` against a real SQL Server,
  including the round-3 migration adding the preview columns
- A full `import-cycle` run producing a real token, then hitting the running
  server for real: unknown token → 404, valid token page → 200, both English
  and Spanish downloads byte-for-byte match the source PDFs, a real upload →
  303 redirect, and the preview route serving byte-identical content back
  (`curl` diff against the
  source file) — image preview confirmed rendering correctly in a real
  browser; PDF preview confirmed correct at the HTTP/byte level, though this
  sandbox's own headless test browser doesn't render inline PDFs (no working
  PDF viewer plugin) — a real browser (Chrome/Safari/Edge/Firefox) does
- The real logo (`assets/branding/logo-horizontal.png`) rendering correctly
  in both light and dark mode
- The full dashboard auth flow: unauthenticated redirect → dev sign-in →
  authenticated status table with real seeded data → status filter working
- `npm install` / `npm audit`: 0 vulnerabilities; `tsc --noEmit` / `npm run
  build` clean; all tests pass (the count has grown since this was written)

Still not verified (no Entra app registration / real Azure Storage account
available yet):
- A real Microsoft Graph send (`EMAIL_MODE=graph`)
- Swapping `AZURE_STORAGE_CONNECTION_STRING` to a real Azure Storage account
- Real Entra ID SSO (`AUTH_MODE=entra`) — the code path exists
  (`src/routes/auth.ts`, `@azure/msal-node`) but has only been exercised via
  the mock-mode dev bypass

One real bug this caught: `@azure/storage-blob` sends a newer API version
than the Azurite emulator image supports, and the original code called
`createIfNotExists()` in the constructor without anything awaiting it —
Node treated the rejection as an unhandled promise rejection and killed the
whole server on startup. Fixed by (1) adding `--skipApiVersionCheck` to the
`azurite` service in `docker-compose.yml`, and (2) deferring container
creation to first upload inside `uploadForm()`, so a real failure surfaces as
an ordinary rejected request instead of crashing the process.

## Branding

The employee-facing page, dashboard, and outgoing email use the **Standard
Nutrition Company** brand (the parent-company palette/type/logo from `SNC
Brand Guidelines_Approved.pdf` and the uploaded
`®Standard_Nutrition_Company_Logo_3C_CMYK.ai` — not one of the six sub-brand
variants also covered in the guidelines document):
- Colors: Red `#DA291C` (PMS 485C), Dark Red `#9A3324` (PMS 484C), Black
  `#2C2A29` (PMS BlackC), plus light tints of each for backgrounds/callouts
- Fonts: Ubuntu (Google Font) for the web pages — Bold for headlines, Regular
  for body, per the guide's usage rules; Arial for the email, since email
  clients strip web fonts and Arial is the guide's own sanctioned fallback
  for exactly that situation
- Logo: the real barn-and-silo mark, at `assets/branding/logo-horizontal.png`
  (`logo-icon.png` and `favicon.png` also generated). The source `.ai` file
  turned out to be PDF-compatible; this sandbox has no system PDF renderer,
  so `PyMuPDF` (installed via `pip`, an official self-contained Python
  package — not a third-party binary) rasterized it at high resolution.
  Because the logo has fixed black/gray text baked into the raster, it's
  wrapped in a small white background chip (`.brand-logo-wrap` in
  `src/views/layout.ts`) so it stays legible in dark mode, where the text
  itself can't invert.
- Shared shell: `src/views/layout.ts` holds the brand header/footer/styles
  once; both `physicalPage.ts` and `dashboardPage.ts` consume it, so there's
  one place brand changes happen instead of two copies drifting apart (this
  is also what fixed an earlier bug where the hand-built text wordmark had
  an inconsistent typeface between words).

## Notable design choices

- **Token storage:** both a SHA-256 hash (`tokenHash`, used to validate an
  incoming token in O(1) without ever comparing raw values) and a plain-text
  copy (`rawToken`) are persisted. The plain-text copy exists specifically so
  HR's "Get Link" action can show an employee's existing link back to them
  without generating a new one — a deliberate tradeoff of "a database leak
  exposes live upload links" against "HR can't invalidate a link someone
  already has just by looking it up."
- **No Prisma enum for `status`:** Prisma's `sqlserver` connector doesn't
  support native enums, so `physical_records.status` is a plain string
  constrained by `src/lib/status.ts` at the application layer instead.
- **Synchronous email send, no queue yet:** sends happen in a loop during the
  CLI run rather than through a background queue/worker — matches step 1's
  scope; a proper queue is a natural addition once step 3's verification job
  exists.
- **Static forms aren't in Blob Storage:** the two downloadable templates
  (`assets/forms/wellness-exam-{en,es}.pdf`) are bundled app assets, not blob
  data — they're fixed and non-sensitive, unlike each employee's uploaded
  form, which does go to Blob Storage.
- **Uploaded blob paths use a random UUID, not the original filename:**
  `uploads/{cycleYear}/{physicalRecordId}/{timestamp}-{uuid}.{ext}` avoids any
  path-traversal/injection surface from a user-supplied filename, and keeps
  the employee's local filename out of storage paths.
- **`router.param("token", ...)` centralizes token validation** for all
  `/wellness-exam/:token*` routes in one place (`src/routes/physical.ts`), and runs
  before `multer` parses an upload body — so an invalid/expired/completed
  token is rejected without buffering a file into memory first.
- **Upload allowed pre-`completed`:** an employee can re-upload while status
  is `sent`, `received`, or `needs_review` (to fix a mistake before HR
  finishes reviewing); only `completed` blocks both download and upload
  entirely, per the spec.
- **No name/email re-entry on upload:** the unique per-employee token *is*
  the identity mechanism (that's the whole point of not requiring a login),
  so asking for First Name/Last Name/Email again at upload time would just
  be redundant — an earlier version of this page had those fields; removed.
- **`uploadedBlobPath`/`uploadedContentType` are stored alongside
  `uploadedFileUrl`** so the preview/download route can re-fetch the blob
  directly, rather than parsing a blob URL back into a path.
- **Auth follows the same mock/real swap pattern as email and blob
  storage:** `AUTH_MODE=mock` (dev bypass, refuses to boot if
  `NODE_ENV=production`) vs. `AUTH_MODE=entra` (`@azure/msal-node`,
  authorization code flow, optional HR-group check via the ID token's
  `groups` claim) — same file/shape as `EMAIL_MODE` in `src/config/env.ts`.
- **Dashboard sessions use `express-session`'s default in-memory store,**
  fine for a single dev instance but not for a multi-instance Azure App
  Service deployment — swapping to a shared store (Redis, or Azure Table
  Storage) is a prerequisite for scaling the dashboard past one instance.
- **The HR actions are split by concern in `src/services/`:** `roster.ts`
  (who is on a cycle: upsert + create-record-if-needed + send email, spouse
  rows, delete) is shared by the CLI's CSV import, the dashboard's CSV upload
  and the single "Add" form — one implementation instead of three copies;
  `links.ts` (send, `resendLink`, show a link to HR — `resendLink` generates a
  fresh token and fully resets a record's upload/received/completed state back
  to a clean `sent`); `review.ts` (approve / reject).
- **Each cycle has its own census.** `Employee.cycleYear` makes an employee
  row (and its spouse row and `PhysicalRecord`) belong to exactly one cycle;
  the same person gets a new row each cycle. "Remove employee" is a soft
  toggle (`Employee.active`) per cycle, and delete purges that cycle's row
  only. Trade-off: edits to a person (name, email) apply to the cycle being
  edited, not retroactively to earlier cycles.

## Not built yet

- A UI to browse the file-access audit log, and a general audit log of HR
  actions (approve, reject, resend, delete, export)
- Alerting on failed background work (OCR failures are now noted on the record
  and re-tried by a sweep, but nothing pages anyone)
- A preview/confirm step and background queue for CSV import
