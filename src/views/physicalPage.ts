import { escapeHtml } from "../lib/html.js";
import { renderLayout } from "./layout.js";
import type { PhysicalRecordStatus } from "../lib/status.js";

export type PhysicalPageStatus = PhysicalRecordStatus;
export type BlockedPageKind = "not_found" | "expired" | "completed" | "too_many";

export interface UploadedFileInfo {
  contentType: string;
}

const EXTRA_STYLES = `
  .content-columns { display: flex; gap: 2rem; align-items: flex-start; flex-wrap: wrap; }
  .content-main { flex: 1 1 320px; min-width: 280px; }
  .content-preview { flex: 1 1 280px; min-width: 240px; }
  .preview-frame { width: 100%; height: 480px; border: 1px solid #ddd; border-radius: 6px; background: #fff; }
  .preview-image { max-width: 100%; border: 1px solid #ddd; border-radius: 6px; }
  .hint { color: #666; font-size: 0.9rem; margin: 0.25rem 0 0.75rem; }
  @media (prefers-color-scheme: dark) {
    .hint { color: #aaa; }
    .preview-frame { border-color: #3a3836; }
    .preview-image { border-color: #3a3836; }
  }
`;

/** What the page needs beyond the record's own status. */
export interface PhysicalPageOptions {
  // Matches the server's upload limit, so the page can say it and check it
  // before a slow phone upload starts.
  maxUploadMb: number;
  // HR's reason, shown when the employee's form was rejected.
  rejectionReason?: string | null;
}

function rejectionNotice(reason: string | null | undefined): string {
  const reasonEn = reason ? ` Reason: ${escapeHtml(reason)}` : "";
  const reasonEs = reason ? ` Motivo: ${escapeHtml(reason)}` : "";
  return `<p class="notice-error" role="alert">HR could not accept your form.${reasonEn} Please upload a corrected form below.<br>Recursos Humanos no pudo aceptar su formulario.${reasonEs} Suba un formulario corregido a continuación.</p>`;
}

function statusNotice(status: PhysicalPageStatus, rejectionReason?: string | null): string {
  switch (status) {
    case "rejected":
      return rejectionNotice(rejectionReason);
    case "sent":
      return "";
    case "received":
      return `<p class="notice-success">We've received your uploaded form — thank you! If you need to replace it, upload a new one below.<br>Hemos recibido su formulario — ¡gracias! Si necesita reemplazarlo, suba uno nuevo a continuación.</p>`;
    case "needs_review":
      return `<p class="notice-success">Your form is being reviewed by HR. If you need to replace it, upload a new one below.<br>Su formulario está siendo revisado por Recursos Humanos. Si necesita reemplazarlo, suba uno nuevo a continuación.</p>`;
    case "completed":
      return `<p class="notice-success">Your form has been approved — thank you!<br>Su formulario ha sido aprobado — ¡gracias!</p>`;
  }
}

function renderPreviewColumn(safeToken: string, contentType: string): string {
  const previewUrl = `/wellness-exam/${safeToken}/uploaded-file`;
  const viewer = contentType.startsWith("image/")
    ? `<img class="preview-image" src="${previewUrl}" alt="Uploaded form" />`
    : `<iframe class="preview-frame" src="${previewUrl}" title="Uploaded form"></iframe>`;
  return `
<div class="content-preview">
  <h2>Uploaded document / Documento subido</h2>
  ${viewer}
</div>`;
}

export interface SpouseFormInfo {
  hasLinkedSpouse: boolean;
  spouseReceived: boolean;
  spouseCompleted?: boolean;
  // Set when HR rejected the spouse's form (the reason otherwise only went by email).
  spouseRejected?: boolean;
  spouseRejectionReason?: string | null;
}

function spouseStatusLine(info: SpouseFormInfo, spouseCompleted: boolean): string {
  const spouseReceived = info.spouseReceived;
  if (info.spouseRejected) {
    const reasonEn = info.spouseRejectionReason ? ` Reason: ${escapeHtml(info.spouseRejectionReason)}` : "";
    const reasonEs = info.spouseRejectionReason ? ` Motivo: ${escapeHtml(info.spouseRejectionReason)}` : "";
    return `<p class="notice-error" role="alert">Spouse form: HR could not accept it.${reasonEn} Please upload a corrected form.<br>Formulario del cónyuge: Recursos Humanos no pudo aceptarlo.${reasonEs} Suba un formulario corregido.</p>`;
  }
  if (spouseCompleted) {
    return `<p class="notice-success">Spouse form: approved — thank you!<br>Formulario del cónyuge: aprobado — ¡gracias!</p>`;
  }
  return spouseReceived
    ? `<p class="notice-success">Spouse form: received — thank you!<br>Formulario del cónyuge: recibido — ¡gracias!</p>`
    : `<p class="notice">Spouse form: not yet received.<br>Formulario del cónyuge: aún no recibido.</p>`;
}

export function renderPhysicalPage(
  token: string,
  status: PhysicalPageStatus,
  uploadedFile: UploadedFileInfo | null = null,
  spouseForm: SpouseFormInfo | null = null,
  options: PhysicalPageOptions = { maxUploadMb: 20 }
): string {
  const safeToken = encodeURIComponent(token);
  const hasLinkedSpouse = spouseForm?.hasLinkedSpouse ?? false;

  const employeeCompleted = status === "completed";
  const spouseCompleted = spouseForm?.spouseCompleted ?? false;

  // An approved form has nothing left to upload, so its field is replaced
  // by the status notice above. When the employee's is approved and the
  // spouse's isn't, the spouse's field becomes the one required input.
  const employeeFileField = employeeCompleted
    ? ""
    : hasLinkedSpouse
      ? `<label for="form">Your completed form / Su formulario completado</label>
    <input type="file" id="form" name="form" accept=".pdf,.jpg,.jpeg,.png" />`
      : `<label for="form">Completed form / Formulario completado</label>
    <input type="file" id="form" name="form" accept=".pdf,.jpg,.jpeg,.png" required />`;

  const spouseFileField = hasLinkedSpouse
    ? `${
        spouseCompleted
          ? ""
          : `<label for="spouseForm">Spouse's completed form / Formulario completado del cónyuge</label>
    <input type="file" id="spouseForm" name="spouseForm" accept=".pdf,.jpg,.jpeg,.png"${employeeCompleted ? " required" : ""} />`
      }
    ${spouseStatusLine(spouseForm!, spouseCompleted)}`
    : "";

  const mainColumn = `
<div class="content-main">
<h1>Wellness Exam Verification / Verificación del Examen de Bienestar</h1>
${statusNotice(status, options.rejectionReason)}
<section>
  <h2>1. Download the blank form / Descargue el formulario en blanco</h2>
  <div class="downloads">
    <a class="button" href="/wellness-exam/${safeToken}/download?lang=en">Download (English)</a>
    <a class="button" href="/wellness-exam/${safeToken}/download?lang=es">Descargar (Español)</a>
  </div>
</section>
<section>
  <h2>2. Upload your completed form / Suba su formulario completado</h2>
  <p class="hint">PDF, JPG or PNG, up to ${options.maxUploadMb} MB. / PDF, JPG o PNG, hasta ${options.maxUploadMb} MB.</p>
  <p id="upload-error" class="notice-error" role="alert" hidden></p>
  <form id="upload-form" action="/wellness-exam/${safeToken}/upload" method="post" enctype="multipart/form-data">
    ${employeeFileField}
    ${spouseFileField}
    <div><button type="submit" id="upload-button" style="margin-top: 1rem;">Upload / Subir</button></div>
  </form>
</section>
</div>
${uploadScript(options.maxUploadMb)}`;

  const body = `<div class="content-columns">${mainColumn}${
    uploadedFile ? renderPreviewColumn(safeToken, uploadedFile.contentType) : ""
  }</div>`;

  return renderLayout("Wellness Exam Verification", body, {
    wide: Boolean(uploadedFile),
    extraStyles: EXTRA_STYLES,
  });
}

/**
 * Checks the choice client-side before a (possibly slow, phone) upload starts
 * and stops a double tap from sending the form twice. Server-side checks
 * stay the real gate — this only saves a wasted upload and a bare error page.
 */
function uploadScript(maxUploadMb: number): string {
  return `<script>
(function () {
  var form = document.getElementById('upload-form');
  var button = document.getElementById('upload-button');
  var errorBox = document.getElementById('upload-error');
  var maxBytes = ${Number(maxUploadMb)} * 1024 * 1024;
  var okTypes = ['application/pdf', 'image/jpeg', 'image/png'];
  var label = button.textContent;
  function fail(en, es) {
    errorBox.innerHTML = '';
    errorBox.appendChild(document.createTextNode(en));
    errorBox.appendChild(document.createElement('br'));
    errorBox.appendChild(document.createTextNode(es));
    errorBox.hidden = false;
    errorBox.scrollIntoView({ block: 'center' });
  }
  form.addEventListener('submit', function (event) {
    errorBox.hidden = true;
    var inputs = form.querySelectorAll('input[type=file]');
    var any = false;
    for (var i = 0; i < inputs.length; i++) {
      var file = inputs[i].files && inputs[i].files[0];
      if (!file) continue;
      any = true;
      if (file.size > maxBytes) {
        event.preventDefault();
        fail('That file is larger than ${Number(maxUploadMb)} MB. Please choose a smaller file.', 'Ese archivo supera ${Number(maxUploadMb)} MB. Elija un archivo más pequeño.');
        return;
      }
      if (file.type && okTypes.indexOf(file.type) === -1) {
        event.preventDefault();
        fail('Please choose a PDF, JPG or PNG file.', 'Elija un archivo PDF, JPG o PNG.');
        return;
      }
    }
    if (!any) {
      event.preventDefault();
      fail('Please choose a file to upload.', 'Elija un archivo para subir.');
      return;
    }
    button.disabled = true;
    button.textContent = 'Uploading… / Subiendo…';
  });
  // Coming back with the browser's back button can restore the disabled button.
  window.addEventListener('pageshow', function () {
    button.disabled = false;
    button.textContent = label;
  });
})();
</script>`;
}

/**
 * Bilingual page for a refused upload (too big, wrong type, nothing chosen),
 * with a way back to the upload page.
 */
export function renderUploadErrorPage(message: { en: string; es: string }, backHref?: string): string {
  const back = backHref
    ? `<p><a class="button" href="${escapeHtml(backHref)}">Go back / Volver</a></p>`
    : "";
  return renderLayout(
    "Upload problem / Problema al subir",
    `<h1>Upload problem / Problema al subir</h1>
<p class="notice-error" role="alert">${escapeHtml(message.en)}<br>${escapeHtml(message.es)}</p>
${back}`
  );
}

export function renderBlockedPage(kind: BlockedPageKind, hrEmail?: string): string {
  const copy = blockedCopy(kind, hrEmail);
  return renderLayout(copy.title, `<h1>${escapeHtml(copy.title)}</h1><p>${copy.message}</p>`);
}

function blockedCopy(kind: BlockedPageKind, hrEmail?: string): { title: string; message: string } {
  switch (kind) {
    case "expired": {
      const contact = hrEmail
        ? `<br><a href="mailto:${escapeHtml(hrEmail)}">${escapeHtml(hrEmail)}</a>`
        : "";
      return {
        title: "Link expired / Enlace vencido",
        message: `This link has expired. Please contact HR for a new one.<br>Este enlace ha vencido. Comuníquese con Recursos Humanos para obtener uno nuevo.${contact}`,
      };
    }
    case "completed":
      return {
        title: "Already completed / Ya completado",
        message:
          "This form has already been completed — thank you!<br>Este formulario ya ha sido completado — ¡gracias!",
      };
    case "too_many":
      return {
        title: "Please wait a moment / Espere un momento",
        message:
          "Too many requests came from this connection. Please wait a few minutes and try again.<br>Demasiadas solicitudes desde esta conexión. Espere unos minutos e intente de nuevo.",
      };
    case "not_found":
      return {
        title: "Link not found / Enlace no encontrado",
        message:
          "We couldn't find this link. Please check the URL or contact HR.<br>No pudimos encontrar este enlace. Verifique la URL o comuníquese con Recursos Humanos.",
      };
  }
}
