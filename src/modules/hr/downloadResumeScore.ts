import type { HireRecommendation, ScoreBreakdown } from '../../types'

export interface ResumeScoreReport {
  candidateName: string
  jobTitle: string
  jdFileName: string
  resumeFileName: string
  jdText: string
  score: number
  breakdown: ScoreBreakdown
  breakdownReasoning?: { skills: string; experience: string; education: string }
  strengths: string[]
  gaps: string[]
  summary: string
  recommendation: HireRecommendation
}

const VERDICT: Record<HireRecommendation, string> = {
  strong_yes: 'STRONG HIRE', yes: 'HIRE', maybe: 'MAYBE - INTERVIEW TO DECIDE', no: 'DO NOT HIRE',
}

// jsPDF's built-in fonts only cover Latin-1; swap the usual offenders and drop the rest.
function clean(t: string): string {
  return (t || '')
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-').replace(/[•●▪‣◦]/g, '-')
    .replace(new RegExp(String.fromCharCode(0x20B9),"g"), "Rs ").replace(new RegExp(String.fromCharCode(0x2026),"g"), "...").replace(new RegExp(String.fromCharCode(0xA0),"g"), " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA1-\xFF]/g, '')
}

export function reportFileName(r: ResumeScoreReport): string {
  const safe = (s: string) => s.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '')
  return `Resume_Score_${safe(r.candidateName) || 'Candidate'}_${safe(r.jobTitle) || 'JD'}.pdf`
}

export async function downloadResumeScorePdf(r: ResumeScoreReport): Promise<void> {
  const { jsPDF } = await import('jspdf')
  const doc = new jsPDF({ unit: 'pt', format: 'a4' })
  const W = doc.internal.pageSize.getWidth()
  const H = doc.internal.pageSize.getHeight()
  const M = 44
  const maxW = W - M * 2
  let y = M

  const need = (h: number) => { if (y + h > H - M) { doc.addPage(); y = M } }
  const para = (text: string, size = 10, style: 'normal' | 'bold' = 'normal', color: [number, number, number] = [40, 40, 40], indent = 0) => {
    doc.setFont('helvetica', style).setFontSize(size).setTextColor(...color)
    const lines = doc.splitTextToSize(clean(text), maxW - indent) as string[]
    for (const line of lines) { need(size + 4); doc.text(line, M + indent, y); y += size + 4 }
  }
  const heading = (text: string) => {
    y += 8; need(24)
    doc.setFont('helvetica', 'bold').setFontSize(12).setTextColor(160, 120, 32)
    doc.text(clean(text).toUpperCase(), M, y); y += 5
    doc.setDrawColor(212, 175, 55).setLineWidth(0.8).line(M, y, W - M, y); y += 14
  }

  doc.setFont('helvetica', 'bold').setFontSize(18).setTextColor(20, 20, 20)
  doc.text('Resume Score Report', M, y); y += 20
  para('Galaxy Home Automation', 10, 'normal', [110, 110, 110])
  para(`Generated on ${new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })}`, 9, 'normal', [140, 140, 140])

  heading('Candidate & role')
  para(`Candidate: ${r.candidateName}`, 11, 'bold')
  para(`Job description: ${r.jobTitle}`, 11, 'bold')
  if (r.jdFileName) para(`JD file: ${r.jdFileName}`, 9, 'normal', [100, 100, 100])
  if (r.resumeFileName) para(`Resume file: ${r.resumeFileName}`, 9, 'normal', [100, 100, 100])

  heading('Result')
  para(`Overall score: ${r.score} / 100`, 14, 'bold')
  const vcolor: [number, number, number] = r.recommendation === 'no' ? [190, 40, 40] : r.recommendation === 'maybe' ? [170, 130, 0] : [30, 140, 70]
  para(`Verdict: ${VERDICT[r.recommendation] ?? r.recommendation}`, 12, 'bold', vcolor)
  y += 2
  para(r.summary, 10)

  heading('Score breakdown')
  const rows: [string, number, string | undefined][] = [
    ['Skills match', r.breakdown.skills, r.breakdownReasoning?.skills],
    ['Experience match', r.breakdown.experience, r.breakdownReasoning?.experience],
    ['Education match', r.breakdown.education, r.breakdownReasoning?.education],
  ]
  for (const [label, val, why] of rows) {
    para(`${label}: ${val} / 100`, 10, 'bold')
    if (why) para(why, 9, 'normal', [90, 90, 90], 8)
    y += 2
  }

  heading('Strengths')
  r.strengths.forEach(s => para(`- ${s}`, 10))
  heading('Gaps')
  if (r.gaps.length) r.gaps.forEach(g => para(`- ${g}`, 10)); else para('No significant gaps found.', 10)

  heading('Job description used for this score')
  para(r.jdText.trim(), 9, 'normal', [70, 70, 70])

  doc.save(reportFileName(r))
}
