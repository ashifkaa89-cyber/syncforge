import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'

function mulberry32(seed: number) {
  let a = seed
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function op(doc: Y.Doc, rand: () => number) {
  const text = doc.getText('t')
  const len = text.length
  if (len === 0 || rand() < 0.75) {
    const pos = Math.floor(rand() * (len + 1))
    text.insert(pos, String.fromCharCode(97 + Math.floor(rand() * 26)))
  } else {
    const pos = Math.floor(rand() * len)
    text.delete(pos, 1)
  }
}

describe('CHECK 11 convergence fuzz', () => {
  it('10 clients and 10,000 random ops converge to one hash', () => {
    const rand = mulberry32(20261218)
    const docs = Array.from({ length: 10 }, () => new Y.Doc())
    const updates: Uint8Array[] = []
    for (const doc of docs) doc.on('update', (update: Uint8Array) => updates.push(update))
    for (let i = 0; i < 10_000; i++) op(docs[i % docs.length], rand)
    for (const doc of docs) for (const update of updates) Y.applyUpdate(doc, update)
    const hashes = docs.map((doc) => createHash('sha256').update(doc.getText('t').toString()).digest('hex'))
    expect(new Set(hashes).size).toBe(1)
    expect(docs[0].getText('t').toString().length).toBeGreaterThan(100)
  })
})
