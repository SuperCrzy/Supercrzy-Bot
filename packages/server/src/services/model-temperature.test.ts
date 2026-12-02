import { describe, expect, it } from 'vitest'
import { modelTemperature } from './model-client'

describe('model temperature compatibility', () => {
  it('uses the required temperature for Kimi K3 without changing other models', () => {
    expect(modelTemperature('kimi-k3', 0.3)).toBe(1)
    expect(modelTemperature('deepseek-v4-pro', 0.3)).toBe(0.3)
    expect(modelTemperature('kimi-k2', 0.7)).toBe(0.7)
  })
})
