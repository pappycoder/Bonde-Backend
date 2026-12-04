/** Queue dispatch is fixed in code; local/serverless processes never start polling timers. */
export function shouldRunBackgroundJobs(): boolean {
  return false;
}
