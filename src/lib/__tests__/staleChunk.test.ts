import { describe, it, expect } from 'vitest'
import { isStaleChunkError } from '../staleChunk'

describe('isStaleChunkError', () => {
  it('recognises the error a tab opened before a deploy gets for a removed file', () => {
    expect(isStaleChunkError(new TypeError('Failed to fetch dynamically imported module: https://x.vercel.app/assets/jspdf.es.min-DIKJBjKh.js'))).toBe(true)
    expect(isStaleChunkError(new Error('error loading dynamically imported module'))).toBe(true)
  })
  it('ignores every other error', () => {
    expect(isStaleChunkError(new Error('Could not read that file'))).toBe(false)
    expect(isStaleChunkError(undefined)).toBe(false)
  })
})
