import { expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { useWelcomePanel } from './useWelcomePanel'

it('only offers enabled skills and refreshes a selection that was disabled', async () => {
  let disabled = false
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([
    { id: 'one', name: 'Available', description: '', enabled: disabled ? 0 : 1 },
    { id: 'two', name: 'Disabled', description: '', enabled: 0 },
  ]))))
  try {
    const panel = useWelcomePanel({ inputText: ref(''), t: key => key, locale: () => 'zh', currentSession: () => null, setSessionWorkspace: () => {}, setSessionPermission: () => {}, fileInputEl: () => null, onInfo: () => {}, onError: () => {}, onSuccess: () => {} })
    await panel.openSkillPicker()
    expect(panel.skillList.value.map(skill => skill.name)).toEqual(['Available'])
    panel.toggleSkill(panel.skillList.value[0])
    expect(panel.welcomeSkills.value.map(skill => skill.name)).toEqual(['Available'])
    await panel.openSkillPicker()
    disabled = true
    await panel.openSkillPicker()
    expect(panel.skillList.value).toEqual([])
    expect(panel.welcomeSkills.value).toEqual([])
  } finally { vi.unstubAllGlobals() }
})
