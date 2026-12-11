import { describe, it, expect } from 'vitest'
import { retrieve, parseReply, buildSystemPrompt, tokenize, NO_ANSWER_MARKER, entryFromAnswered } from '../digitalTwin'
import { DT_KB } from '../../data/digitalTwinKB'

const top = (q: string) => retrieve(q).map(e => e.id)

describe('digital twin retrieval', () => {
  it('finds the right entry for realistic sales-team questions', () => {
    expect(top('what if the internet goes down, do switches still work?')[0]).toBe('tech-power-cut-internet')
    expect(top('customer says it is too expensive')[0]).toBe('obj-too-expensive')
    expect(top('should I go wired or wireless for a finished flat')[0]).toBe('tech-wired-vs-wireless')
    expect(top('difference between Elysia and Vitrum')[0]).toBe('prod-elysia-vs-vitrum')
    expect(top('how do I book the site visit')[0]).toBe('proc-book-the-visit')
    expect(top('what happens if a panel fails in year 3')).toContain('obj-what-if-company-shuts')
  })

  it('matches plurals', () => {
    expect(tokenize('switches')).toEqual(tokenize('switch'))
    expect(top('quotations')).toContain('prod-quote-itemised')
  })

  it('returns nothing for questions the KB does not cover', () => {
    expect(retrieve('what is the capital of France')).toEqual([])
    expect(retrieve('')).toEqual([])
    expect(retrieve('the and of')).toEqual([])
  })

  it('caps results at topK', () => {
    expect(retrieve('home automation switch price warranty quote', DT_KB, 3).length).toBeLessThanOrEqual(3)
  })
})

describe('digital twin knowledge base hygiene', () => {
  it('has unique ids and non-empty fields', () => {
    const ids = DT_KB.map(e => e.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const e of DT_KB) {
      expect(e.question.trim()).not.toBe('')
      expect(e.answer.trim()).not.toBe('')
      expect(e.source.trim()).not.toBe('')
    }
  })

  it('contains no management-only financials (this file ships to every role)', () => {
    const blob = JSON.stringify(DT_KB).toLowerCase()
    for (const banned of ['ebitda', 'valuation', 'salary', 'salaries', 'upi', 'account holder', 'amc', 'margin', 'breakeven']) {
      expect(blob).not.toContain(banned)
    }
  })
})

describe('digital twin prompt + reply parsing', () => {
  it('puts only the retrieved entries in the prompt and forbids guessing', () => {
    const matches = retrieve('too expensive')
    const p = buildSystemPrompt(matches)
    expect(p).toContain('obj-too-expensive')
    expect(p).not.toContain('proc-site-visit-cost')
    expect(p).toContain(NO_ANSWER_MARKER)
  })

  it('splits the answer from its SOURCES line', () => {
    const r = parseReply('We are 15–30% below premium brands.\nSOURCES: obj-too-expensive, pitch-why-galaxy')
    expect(r.noAnswer).toBe(false)
    expect(r.text).toBe('We are 15–30% below premium brands.')
    expect(r.sourceIds).toEqual(['obj-too-expensive', 'pitch-why-galaxy'])
  })

  it('treats the marker and empty replies as no answer', () => {
    expect(parseReply(NO_ANSWER_MARKER).noAnswer).toBe(true)
    expect(parseReply('  ').noAnswer).toBe(true)
  })

  it('tolerates a reply with no SOURCES line', () => {
    const r = parseReply('Book the visit.')
    expect(r).toEqual({ noAnswer: false, text: 'Book the visit.', sourceIds: [] })
  })

  it('turns an answered queue item into an approved entry that is retrievable', () => {
    const e = entryFromAnswered('abc', 'Do you offer EMI?', 'Yes, through our partner bank.', 'objections')
    expect(e.status).toBe('approved')
    expect(retrieve('is EMI available', [e]).map(x => x.id)).toEqual(['krish-abc'])
  })
})
