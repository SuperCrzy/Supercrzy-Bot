import { createHash } from 'node:crypto'
type GoalCall = { name: string; arguments: string; order?: number }
type GoalResult = { content: string; denied: boolean; order?: number; readbackHash?: string; networkEvidence?: boolean; networkHash?: string }

/** Only accept a full, successful, explicitly cited readback matching the write. */
function verifiedWrite(writeId: string, calls: Array<[string, GoalCall]>, results: Map<string, GoalResult>, evidence: Set<string>): boolean {
  const index = calls.findIndex(([id]) => id === writeId)
  const write = calls[index]?.[1], result = results.get(writeId)
  if (!write || write.name !== 'file_write' || !result || result.denied || !result.content.startsWith('✅')) return false
  try {
    const args = JSON.parse(write.arguments)
    if (typeof args.path !== 'string' || !args.path.trim() || typeof args.content !== 'string') return false
    let expected = args.content
    if (/\.json$/i.test(args.path)) { try { expected = JSON.stringify(JSON.parse(expected), null, 2) + '\n' } catch { /* file_write keeps invalid JSON unchanged */ } }
    // Keep verification bounded; oversized tool-call events cannot be reliably
    // persisted by the goal event stream.
    if (Buffer.byteLength(expected, 'utf8') > 64 * 1024) return false
    const expectedHash = createHash('sha256').update(expected, 'utf8').digest('hex')
    return calls.slice(index + 1).some(([id, call]) => {
      if (call.name !== 'file_read' || !evidence.has(id) || typeof call.order !== 'number' || typeof result.order !== 'number' || call.order <= result.order) return false
      const read = results.get(id)
      if (!read || read.denied || (read.readbackHash ? read.readbackHash !== expectedHash : expected.length >= 500 || read.content !== expected)) return false
      try {
        const input = JSON.parse(call.arguments)
        return input.path === args.path && !input.startLine && !input.endLine
      } catch { return false }
    })
  } catch { return false }
}

/** Parse only a final, explicitly structured report. Missing or ambiguous means stop. */
export function parseGoalTurnReport(answer: string, calls: Map<string, GoalCall>, results: Map<string, GoalResult>, hadInteraction: boolean): { summary: string; fingerprint?: string } {
  const match = /\s*<goal_report>\s*([\s\S]*?)\s*<\/goal_report>\s*$/.exec(answer)
  if (!match) return { summary: answer }
  const summary = answer.slice(0, match.index).trim()
  if (hadInteraction) return { summary }
  // Whether a second autonomous turn may start.
  //
  // This used to be "any non-read-only call stops the goal", which meant a goal that
  // wrote a file ran exactly one turn and stopped — not a long-running goal at all.
  // The worry behind it is real: without idempotency, re-running a write can duplicate
  // its effect. The answer is not to refuse to continue, but to require proof that the
  // effect landed.
  //
  // A write is accepted when the same turn later read it back (a file_read of the same
  // path), and that read is part of the evidence. That covers the common multi-step
  // goal — create three files — while still refusing to continue past a write nobody
  // verified. Anything whose effect cannot be checked from inside the turn (network,
  // shell, device control) still stops the goal.
  const readOnlyTools = new Set(['file_read', 'skill_list', 'skill_view', 'memory_list'])
  const researchTools = new Set(['web_search', 'web_fetch'])
  const verifiableWrites = new Set(['file_write'])
  const callList = [...calls.entries()]
  const unverified = callList.some(([, call]) => !readOnlyTools.has(call.name) && !researchTools.has(call.name) && !verifiableWrites.has(call.name))
  if (unverified) return { summary }
  let report: any
  try { report = JSON.parse(match[1]) } catch { return { summary } }
  if (report?.action !== 'continue' || !Array.isArray(report.evidence_call_ids) || report.evidence_call_ids.length === 0 || report.evidence_call_ids.length > 10) return { summary }
  const evidenceIds = new Set<string>(report.evidence_call_ids)
  for (const [id, call] of callList) {
    if (verifiableWrites.has(call.name) && !verifiedWrite(id, callList, results, evidenceIds)) return { summary }
    if (researchTools.has(call.name) && (!evidenceIds.has(id) || !results.get(id)?.networkEvidence || results.get(id)?.denied)) return { summary }
  }
  const evidence: string[] = []
  for (const id of report.evidence_call_ids) {
    if (typeof id !== 'string') return { summary }
    const call = calls.get(id), result = results.get(id)
    // Tool executors return some failures as text rather than structured status.
    // Do not treat those known dispatcher and guardrail failures as progress.
    if (!call || !result || result.denied || !result.content.trim() || /^\s*(?:❌|⛔|error\b|tool execution error\b|failed to parse tool arguments\b|unknown tool\b|skill not found\b|错误|失败)/i.test(result.content)) return { summary }
    evidence.push(JSON.stringify([call.name, call.arguments, result.readbackHash || result.networkHash || result.content]))
  }
  return { summary, fingerprint: createHash('sha256').update(evidence.sort().join('\n')).digest('hex') }
}
