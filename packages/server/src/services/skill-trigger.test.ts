import { describe, expect, it } from 'vitest'
import { matchesSkillKeywords, matchesSkillDescription, selectedSkillNames } from './skill-trigger'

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


it('resolves selected skill names exactly, preferring the longest match', () => {
  const names = ['review', 'review plus', 'superpowers/brainstorming', '设计']
  expect(selectedSkillNames('请用 @技能:review plus，完成分析', names)).toEqual(['review plus'])
  expect(selectedSkillNames('@技能:superpowers/brainstorming 做方案', names)).toEqual(['superpowers/brainstorming'])
  expect(selectedSkillNames('用户显式指定使用以下技能：review plus, 设计。请优先使用这些技能完成任务。\n\n分析', names)).toEqual(['review plus', '设计'])
  expect(selectedSkillNames('User explicitly asked to use these skills: review plus. Prioritize them.\n\nAnalyze', names)).toEqual(['review plus'])
  expect(selectedSkillNames('@技能:reviewer', names)).toEqual([])
  expect(selectedSkillNames('邮件a@技能:设计', names)).toEqual([])
})
