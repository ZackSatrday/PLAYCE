/**
 * Feature flag controlling lesson summary UI and `/api/summary`.
 * Defaults to false unless `NEXT_PUBLIC_SUMMARY_ENABLED` is `"true"`.
 */
export function isSummaryEnabled(): boolean {
  return process.env.NEXT_PUBLIC_SUMMARY_ENABLED === "true";
}
