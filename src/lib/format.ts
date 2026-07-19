/** Small formatting helpers for readable tool output. */

export function fmtBytes(bytes: number | null): string {
  if (bytes === null) return "n/a";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function fmtMs(ms: number | null): string {
  if (ms === null) return "n/a";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

const GRADE_ICONS: Record<string, string> = {
  good: "[OK]",
  warn: "[WARN]",
  missing: "[MISSING]",
  info: "[INFO]",
  high: "[HIGH]",
  medium: "[MEDIUM]",
};

export function gradeIcon(grade: string): string {
  return GRADE_ICONS[grade] ?? `[${grade.toUpperCase()}]`;
}
