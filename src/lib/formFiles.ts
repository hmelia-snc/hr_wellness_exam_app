import fs from "node:fs";
import path from "node:path";

export type FormLanguage = "en" | "es";

const FORMS_DIR = path.resolve(process.cwd(), "assets/forms");
const DOWNLOAD_NAMES: Record<FormLanguage, string> = {
  en: "Wellness-Exam-Verification-Form-English",
  es: "Wellness-Exam-Verification-Form-Spanish",
};

/**
 * The blank form an employee downloads depends on their record's cycle year:
 * `wellness-exam-<lang>-<year>.pdf` when one exists for that year, otherwise
 * the unversioned `wellness-exam-<lang>.pdf` (the form that was in use before
 * per-year forms existed). Adding a new cycle's form is just dropping those
 * two files in — earlier cycles keep serving their own.
 */
export function resolveFormFile(lang: FormLanguage, cycleYear: number): { filePath: string; filename: string } {
  const versioned = path.join(FORMS_DIR, `wellness-exam-${lang}-${cycleYear}.pdf`);
  if (fs.existsSync(versioned)) {
    return { filePath: versioned, filename: `${DOWNLOAD_NAMES[lang]}-${cycleYear}.pdf` };
  }
  return { filePath: path.join(FORMS_DIR, `wellness-exam-${lang}.pdf`), filename: `${DOWNLOAD_NAMES[lang]}.pdf` };
}

/** The newest cycle year that has its own form on disk (both languages), if any. */
export function latestFormYear(): number | null {
  const years = (lang: FormLanguage): Set<number> =>
    new Set(
      fs
        .readdirSync(FORMS_DIR)
        .map((name) => name.match(new RegExp(`^wellness-exam-${lang}-(\\d{4})\\.pdf$`))?.[1])
        .filter((year): year is string => Boolean(year))
        .map(Number)
    );
  const es = years("es");
  const both = [...years("en")].filter((year) => es.has(year));
  return both.length > 0 ? Math.max(...both) : null;
}

/** Year the import/add forms should pre-fill: this calendar year, or a newer cycle whose form has been added. */
export function defaultCycleYear(): number {
  return Math.max(new Date().getFullYear(), latestFormYear() ?? 0);
}
