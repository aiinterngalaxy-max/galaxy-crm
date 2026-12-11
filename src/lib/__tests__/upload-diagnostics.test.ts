import { describe, it, expect } from 'vitest'
import { describeUploadError } from '../uploadDiagnostics'

describe('describeUploadError storage/unknown', () => {
  it('names a firewall or CORS as the likely cause', () => {
    const msg = describeUploadError({ code: 'storage/unknown' })
    expect(msg).toMatch(/firewall/i)
    expect(msg).toMatch(/CORS/)
  })

  it('shows what the server (or a firewall page) sent back, without HTML tags', () => {
    const msg = describeUploadError({
      code: 'storage/unknown',
      serverResponse: '<html><body><h1>Access blocked by firewall policy</h1></body></html>',
    })
    expect(msg).toContain('Access blocked by firewall policy')
    expect(msg).not.toContain('<h1>')
  })
})
