/**
 * Thin wrapper around Vapi's REST API. All three of these must be set in
 * Vercel → Settings → Environment Variables before any call can go out:
 *   VAPI_PRIVATE_KEY     Vapi dashboard → Settings → API Keys → Private Key
 *   VAPI_ASSISTANT_ID    Vapi dashboard → Assistants → (your assistant)
 *   VAPI_PHONE_NUMBER_ID Vapi dashboard → Phone Numbers → (your number)
 *
 * Until all three are set, isVapiConfigured() is false and callers should
 * fail with a clear "not configured yet" message rather than a confusing
 * API error.
 */

export function isVapiConfigured(): boolean {
  return Boolean(process.env.VAPI_PRIVATE_KEY && process.env.VAPI_ASSISTANT_ID && process.env.VAPI_PHONE_NUMBER_ID)
}

interface StartCallParams {
  employeeId: string
  employeeName: string
  /** E.164-ish phone number, e.g. "+919876543210". */
  phoneNumber: string
}

export async function startVapiCall({ employeeId, employeeName, phoneNumber }: StartCallParams) {
  const res = await fetch('https://api.vapi.ai/call', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      assistantId: process.env.VAPI_ASSISTANT_ID,
      phoneNumberId: process.env.VAPI_PHONE_NUMBER_ID,
      customer: { number: phoneNumber, name: employeeName },
      // Round-trips through Vapi and comes back on the end-of-call webhook,
      // so that handler knows which employee doc to file the result under
      // without having to look anything up by phone number.
      metadata: { employeeId, employeeName },
    }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data?.message || `Vapi call failed (${res.status})`)
  }
  return data as { id: string; status: string }
}
