import { describe, expect, it } from 'vitest'
import { threeWayMerge } from '../src/server/merge.js'

describe('three-way merge', () => {
  it('combines non-overlapping edits', () => {
    const merged = threeWayMerge('a\nb\nc\n', 'A\nb\nc\n', 'a\nb\nC\n')
    expect(merged.conflict).toBe(false)
    expect(merged.merged).toBe('A\nb\nC\n')
  })

  it('marks an overlapping edit as a conflict', () => {
    const merged = threeWayMerge('a\nb\n', 'A\nb\n', 'X\nb\n')
    expect(merged.conflict).toBe(true)
    expect(merged.merged).toContain('<<<<<<<')
    expect(merged.merged).toContain('A')
    expect(merged.merged).toContain('X')
  })
})
