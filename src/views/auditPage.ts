import { renderLayout, BRAND } from "./layout.js";
import { escapeHtml } from "../lib/html.js";
import type { HrUser } from "../lib/auth.js";
import { AUDIT_ACTION_LABELS, type AuditRow } from "../services/auditLog.js";

export interface AuditPageProps {
  hrUser: HrUser;
  rows: AuditRow[];
  // Selected filters (undefined = all).
  cycleYear?: number;
  action?: string;
  years: number[];
  limit: number;
}

const EXTRA_STYLES = `
  table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
  th, td { text-align: left; padding: 0.5rem 0.75rem; border-bottom: 1px solid #ddd; vertical-align: top; }
  th { font-weight: 700; color: ${BRAND.darkRed}; }
  .nav-line { margin: 0.5rem 0 1rem; }
  .nav-line a { color: ${BRAND.red}; font-weight: 500; text-decoration: none; }
  .session-line { color: #666; font-size: 0.9rem; }
  .session-line a { color: ${BRAND.red}; }
  .filters { display: flex; gap: 1rem; align-items: center; flex-wrap: wrap; margin: 0.5rem 0 1rem; }
  .filters select { font-family: inherit; font-size: 0.95rem; padding: 0.3rem 0.5rem; border-radius: 6px; border: 1px solid #ccc; }
  .when { white-space: nowrap; }
  .detail { color: #555; max-width: 28rem; overflow-wrap: anywhere; }
  @media (prefers-color-scheme: dark) {
    th, td { border-bottom-color: #3a3836; }
    .filters select { background: #232120; color: #ededed; border-color: #45423f; }
    .detail { color: #bbb; }
    .session-line { color: #aaa; }
  }
`;

// UTC, to the minute — unambiguous when two people compare notes.
function formatWhen(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function renderAuditPage(props: AuditPageProps): string {
  const rows = props.rows
    .map((r) => {
      const label = (AUDIT_ACTION_LABELS as Record<string, string>)[r.action] ?? r.action;
      return `
    <tr>
      <td class="when">${escapeHtml(formatWhen(r.createdAt))}</td>
      <td>${escapeHtml(r.actor)}</td>
      <td>${escapeHtml(label)}</td>
      <td>${r.subject ? escapeHtml(r.subject) : "—"}</td>
      <td>${r.cycleYear ?? "—"}</td>
      <td class="detail">${r.detail ? escapeHtml(r.detail) : ""}</td>
    </tr>`;
    })
    .join("");

  const yearOptions = [`<option value="">All years</option>`]
    .concat(props.years.map((y) => `<option value="${y}"${y === props.cycleYear ? " selected" : ""}>${y}</option>`))
    .join("");
  const actionOptions = [`<option value="">All actions</option>`]
    .concat(
      Object.entries(AUDIT_ACTION_LABELS).map(
        ([key, label]) => `<option value="${key}"${key === props.action ? " selected" : ""}>${escapeHtml(label)}</option>`
      )
    )
    .join("");

  const capNote =
    props.rows.length >= props.limit
      ? `<p class="session-line">Showing the most recent ${props.limit} entries. Use the filters to narrow down.</p>`
      : "";

  const body = `
<h1>HR Activity Log</h1>
<p class="session-line">Signed in as ${escapeHtml(props.hrUser.name)} (${escapeHtml(
    props.hrUser.email
  )}) &middot; <a href="/auth/logout">Sign out</a></p>
<p class="nav-line"><a href="/dashboard">← Back to status dashboard</a></p>
<p class="session-line">Who approved, rejected, resent, added, imported, exported, deactivated or deleted what, and when. Opening an uploaded form is recorded separately.</p>
<form class="filters" method="get" action="/dashboard/audit">
  <label for="year">Cycle</label>
  <select id="year" name="year" onchange="this.form.submit()">${yearOptions}</select>
  <label for="action">Action</label>
  <select id="action" name="action" onchange="this.form.submit()">${actionOptions}</select>
  <noscript><button type="submit">Filter</button></noscript>
</form>
${capNote}
<div style="overflow-x: auto;">
<table>
  <thead>
    <tr><th>When</th><th>Who</th><th>Action</th><th>About</th><th>Cycle</th><th>Details</th></tr>
  </thead>
  <tbody>${rows || `<tr><td colspan="6">Nothing recorded yet.</td></tr>`}</tbody>
</table>
</div>
`;
  return renderLayout("HR Activity Log", body, { wide: true, extraStyles: EXTRA_STYLES });
}
