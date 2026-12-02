export interface GoalRun {
  id: string
  status: 'running' | 'finished' | 'interrupted'
  started_at: number
  ended_at: number | null
  result: string | null
  /** Sum of model-reported usage events, potentially incomplete. */
  reported_tokens?: number | null
  turns?: Array<{ turn: number; summary: string; created_at: number }>
}
