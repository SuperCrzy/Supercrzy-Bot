import { describe, expect, it } from 'vitest'
import { matchesSkillKeywords, matchesSkillDescription } from './skill-trigger'

describe('skill trigger matching', () => {
  it('does not activate all skills on an empty or whitespace-only request', () => {
    expect(matchesSkillKeywords('', 'brainstorming, creative')).toBe(false)
    expect(matchesSkillKeywords('   ', 'brainstorming, creative')).toBe(false)
  })
  it('preserves existing case-insensitive keyword and partial matching', () => {
    expect(matchesSkillKeywords('Please BRAINSTORM a feature', 'brainstorm, creative')).toBe(true)
    expect(matchesSkillKeywords('brain', 'brainstorming')).toBe(true)
    expect(matchesSkillKeywords('查询天气', 'brainstorming, creative')).toBe(false)
  })
})

it('does not activate unrelated skills from short inputs or substrings inside words', () => {
  expect(matchesSkillKeywords('hi', 'architecture')).toBe(false)
  expect(matchesSkillKeywords('做', '制作文档')).toBe(false)
  expect(matchesSkillKeywords('digital art', 'git')).toBe(false)
  expect(matchesSkillKeywords('air quality', 'ai')).toBe(false)
  expect(matchesSkillKeywords('use git status', 'git')).toBe(true)
  expect(matchesSkillKeywords('设计一个作品', '设计')).toBe(true)
})


it('does not treat a substring inside an English description as intent', () => {
  expect(matchesSkillDescription('hi', 'Architecture review')).toBe(false)
  expect(matchesSkillDescription('digital art', 'Git project workflow')).toBe(false)
  expect(matchesSkillDescription('git', 'Git project workflow')).toBe(true)
  expect(matchesSkillDescription('生成报告', '支持生成报告和汇总')).toBe(true)
})
