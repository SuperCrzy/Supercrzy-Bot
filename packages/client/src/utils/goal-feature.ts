/** Experimental goals are available only when explicitly enabled at build time. */
export function isGoalFeatureEnabled(value: string | undefined): boolean {
  return value === '1'
}
