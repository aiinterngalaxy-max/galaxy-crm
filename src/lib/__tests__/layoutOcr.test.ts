import { describe, it, expect } from 'vitest'
import { roomWord, roomLabelsFromWords, labelsOnDrawing, type OcrWord } from '../layoutOcr'

const W = (text: string, x: number, y: number, h = 16, conf = 80): OcrWord => ({ text, x, y, w: text.length * h * 0.6, h, conf })

describe('room names read off a picture layout', () => {
  it('forgives OCR slips in room words', () => {
    expect(roomWord('TolLET')).toBe('TOILET')
    expect(roomWord('BEDROOM:')).toBe('BEDROOM')
    expect(roomWord('KITCHEN')).toBe('KITCHEN')
    expect(roomWord('DOORY')).toBe('DOOR')
    expect(roomWord('LEGEND')).toBeNull()
  })

  it('groups words of one label and keeps separate rooms apart (as read off Harsh Shah\'s layout)', () => {
    const labels = roomLabelsFromWords([
      W('WASH', 233, 261), W('TOILET', 234, 285), W('TolLET', 728, 215), W('ToiLeT', 869, 215),
      W('KITCHEN', 239, 477), W('LIVING', 577, 604, 21), W('DINING', 698, 604, 21), W("MAIN'DOORY", 106, 646),
      W('drawing', 96, 62, 6), // small title-block text is not a room name
    ]).map(l => l.text)
    expect(labels).toEqual(expect.arrayContaining(['WASH TOILET', 'TOILET', 'KITCHEN', 'MAIN DOOR']))
    expect(labels.filter(l => l === 'TOILET')).toHaveLength(2)
    expect(labels.some(l => /DRAWING/.test(l))).toBe(false)
  })

  it('drops names printed outside the drawing, but keeps an entry mark just outside it', () => {
    const walls = [[200, 100, 1000, 110], [200, 700, 1000, 710]]
    const kept = labelsOnDrawing([{ text: 'KITCHEN', x: 540, y: 60 }, { text: 'KITCHEN', x: 300, y: 400 }, { text: 'MAIN DOOR', x: 120, y: 650 }], walls)
    expect(kept.map(l => `${l.text}@${l.x}`)).toEqual(['KITCHEN@300', 'MAIN DOOR@120'])
  })
})

describe('Aaradhya Parkwood brochure layout (Rupesh Bende)', () => {
  it('"M. BEDROOM" is the master bedroom, "WASHROOM" is a bathroom, a lone M elsewhere is nothing', () => {
    const labels = roomLabelsFromWords([W('M.', 1285, 440, 22), W('BEDROOM', 1340, 440, 22), W('BEDROOM', 225, 530, 22), W('COMMON', 515, 697, 22), W('WASHROOM', 515, 733, 22), W('M', 300, 900, 22)]).map(l => l.text)
    expect(labels).toEqual(expect.arrayContaining(['MASTER BEDROOM', 'BEDROOM', 'WASHROOM']))
    expect(labels.filter(l => /MASTER/.test(l))).toHaveLength(1)
  })
})
