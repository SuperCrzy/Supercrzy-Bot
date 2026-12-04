import { describe, expect, it } from 'vitest'
import { syncBatchHasInvalidLocalData, syncErrorMessageKey } from './sync-error-message'

describe('sync error messages', () => {
  it.each([
    ['account_changed', 'settings.e2eAccountChanged'],
    ['not_signed_in', 'settings.e2eSignInAgain'],
    ['account_header_required', 'settings.e2eClientUpdate'],
    ['decrypt_failed:3', 'settings.e2eInvalidData'],
    ['Invalid sync cursor', 'settings.e2eInvalidPage'],
    ['Invalid sync page', 'settings.e2eInvalidPage'],
    ['invalid_session_response', 'settings.e2eLocalDataInvalid'],
    ['corrupt_session_attachments', 'settings.e2eLocalDataInvalid'],
    ['unexpected error', 'settings.e2eSyncFailed'],
  ])('maps %s to a safe user message', (error, expected) => {
    expect(syncErrorMessageKey(new Error(error))).toBe(expected)
  })
  it('recognizes invalid local data in partial batch failures', () => {
    expect(syncBatchHasInvalidLocalData(['one: corrupt_session_attachments'])).toBe(true)
    expect(syncBatchHasInvalidLocalData(['two: invalid_session_response'])).toBe(true)
    expect(syncBatchHasInvalidLocalData(['three: sync_conflict'])).toBe(false)
  })
})
