// Application-level enum standing in for a DB enum: Prisma's sqlserver
// connector has no native enum type, so `physical_records.status` is a plain
// column constrained here instead. This file is the one place the status
// rules live; the rest of the code asks it rather than re-deriving them.
//
//   sent          link issued, nothing uploaded yet (also the state after a Resend)
//   received      LEGACY name for "uploaded" from before Needs Review existed;
//                 nothing writes it any more, kept so old rows still behave
//   needs_review  a form was uploaded and awaits HR (OCR only adds a note)
//   rejected      HR sent it back with a reason; the employee can upload again
//   completed     HR approved it — the only way to reach this
export const PHYSICAL_RECORD_STATUSES = ["sent", "received", "needs_review", "rejected", "completed"] as const;

export type PhysicalRecordStatus = (typeof PHYSICAL_RECORD_STATUSES)[number];

/** Whether HR can approve a record in this status (it also needs an uploaded file — see approveRecord). */
export function isApprovableStatus(status: string): boolean {
  return status === "needs_review" || status === "received";
}
