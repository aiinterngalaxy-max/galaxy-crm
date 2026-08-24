/**
 * Client-side Google Drive upload/download/trash.
 *
 * Files go browser → Google directly, never through our own Vercel functions
 * — a Vercel API route imposes a request-body ceiling that would cap "no
 * size limit" uploads at a few MB regardless of anything written here.
 *
 * Access is per-user (see googleDriveAuth.ts): whoever is signed into the CRM
 * grants Drive access themselves, the same way they already sign in. There is
 * no shared server-side secret behind this any more.
 */
import { getDriveAccessToken, clearCachedDriveToken, DriveAuthError } from './googleDriveAuth'

export { DriveAuthError as GoogleDriveError }

const FOLDER_NAME = 'Galaxy CRM Documents'

/**
 * fetch() itself throws (a bare TypeError, "Failed to fetch") for anything
 * that never reaches Google at all — no internet, a browser extension
 * blocking the request, DNS failure. Left uncaught, that TypeError propagates
 * as-is and the UI's `err instanceof GoogleDriveError` check misses it,
 * falling back to a flat "Upload failed — please try again" with no way to
 * tell a dead connection apart from anything else. Wrapping every Drive
 * fetch() call here means whatever actually broke shows up in the toast.
 */
async function driveFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new DriveAuthError(
      `Could not reach Google Drive (${detail}). Check your internet connection, or a browser extension may be blocking requests to googleapis.com.`,
    )
  }
}

// In-memory only — cleared on reload, same lifetime as the access token
// itself (see googleDriveAuth.ts's cachedToken). Just avoids one redundant
// Drive search per upload within the same session; getOrCreateFolderId()
// finding it again via search on the next session is cheap and correct.
let cachedFolderId: string | null = null

/**
 * The destination folder for uploads, resolved per signed-in Google account
 * rather than one fixed ID from an env var.
 *
 * Drive access here uses the `drive.file` scope (see googleDriveAuth.ts) —
 * narrow enough that Google never shows the "app isn't verified" block screen,
 * but it also means the app can only see files/folders it created itself.
 * Pointing that at a folder someone made by hand in ordinary Drive doesn't
 * work: the folder is invisible to the app no matter who signs in or what
 * sharing is set on it. So instead, the first time a given Google account
 * uploads anything, the app creates its own "Galaxy CRM Documents" folder in
 * *that account's* Drive; every upload after searches for that same folder by
 * name and reuses it. One real consequence worth knowing: documents land in
 * whichever account uploaded them, not one shared company folder — if several
 * people upload, each gets their own folder in their own Drive.
 *
 * Deliberately not cached in Firestore: that would need a new security rule
 * deployed to the live project, which is a manual step outside what this
 * code can do on its own. Asking Drive itself to search its own files by
 * name is a second API call per upload, but needs nothing extra deployed
 * anywhere.
 */
async function getOrCreateFolderId(accessToken: string): Promise<string> {
  if (cachedFolderId) return cachedFolderId

  const searchRes = await driveFetch(
    `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
      `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    )}&fields=files(id)&pageSize=1`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  )
  if (searchRes.ok) {
    const { files } = await searchRes.json()
    if (files?.[0]?.id) {
      cachedFolderId = files[0].id
      return cachedFolderId as string
    }
  }

  const createRes = await driveFetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
  })
  if (!createRes.ok) {
    throw new DriveAuthError(`Could not create the Drive folder (${createRes.status}). Please try again.`)
  }
  const { id: newFolderId } = await createRes.json()
  cachedFolderId = newFolderId
  return newFolderId
}

export interface DriveUploadResult {
  driveFileId: string
  driveViewUrl: string
}

/**
 * Wraps a Drive call so a 401 (expired/invalid token) clears the cached token
 * and retries once with a fresh one, rather than surfacing a dead-end error
 * for something a silent retry can usually fix on its own.
 */
async function withTokenRetry<T>(run: (accessToken: string) => Promise<T>): Promise<T> {
  const token = await getDriveAccessToken()
  try {
    return await run(token)
  } catch (err) {
    if (err instanceof DriveUnauthorizedError) {
      clearCachedDriveToken()
      const freshToken = await getDriveAccessToken()
      return run(freshToken)
    }
    throw err
  }
}

class DriveUnauthorizedError extends Error {}

/** Must be a multiple of 256 KiB per Drive's resumable-upload spec (except the
 *  final chunk, which may be shorter). 8 MiB balances retry granularity (a
 *  dropped connection loses at most one chunk, not the whole file) against
 *  per-chunk request overhead. */
const CHUNK_SIZE = 8 * 1024 * 1024
const MAX_CHUNK_ATTEMPTS = 5

/** Result of one PUT: either the file is fully received (with its id), or
 *  Drive reports how many bytes it has so far so the caller knows where to
 *  resume from. */
type ChunkOutcome = { done: true; fileId: string } | { done: false; receivedUpTo: number }

/** Parses Drive's `Range: bytes=0-<n>` response header into the number of
 *  bytes received so far (n+1). Absent on a fresh session (nothing received yet). */
function parseReceivedBytes(rangeHeader: string | null): number {
  const m = rangeHeader?.match(/bytes=0-(\d+)/)
  return m ? Number(m[1]) + 1 : 0
}

/** PUTs one chunk (or, with an empty chunk, just queries how much Drive has
 *  already received — the standard way to resume after a dropped connection).
 *  Uses XHR rather than fetch() for real upload-progress events. */
function putChunk(
  sessionUrl: string,
  chunk: Blob | null,
  start: number,
  total: number,
  onChunkProgress?: (loaded: number) => void,
): Promise<ChunkOutcome> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', sessionUrl, true)
    const end = chunk ? start + chunk.size - 1 : start - 1
    xhr.setRequestHeader('Content-Range', chunk ? `bytes ${start}-${end}/${total}` : `bytes */${total}`)
    if (chunk) xhr.upload.onprogress = e => { if (e.lengthComputable) onChunkProgress?.(e.loaded) }
    xhr.onload = () => {
      if (xhr.status === 200 || xhr.status === 201) {
        try {
          resolve({ done: true, fileId: JSON.parse(xhr.responseText).id })
        } catch {
          reject(new DriveAuthError('Upload finished but the response was unreadable.'))
        }
      } else if (xhr.status === 308) {
        resolve({ done: false, receivedUpTo: parseReceivedBytes(xhr.getResponseHeader('Range')) })
      } else if (xhr.status === 401) {
        reject(new DriveUnauthorizedError())
      } else if (xhr.status === 404) {
        // The resumable session itself expired (they last ~1 week, but a
        // multi-hour stall on a bad connection can still hit this) — nothing
        // to resume, the caller must start a whole new session.
        reject(new DriveSessionExpiredError())
      } else {
        reject(new DriveAuthError(`Upload failed (${xhr.status}).`))
      }
    }
    xhr.onerror = () => reject(new DriveNetworkError())
    xhr.send(chunk ?? null)
  })
}

class DriveSessionExpiredError extends Error {}
class DriveNetworkError extends Error {}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Uploads a file directly from the browser to Google Drive via the resumable
 * upload protocol, in fixed-size chunks with automatic retry.
 *
 * This exists because a large video on a weak or flaky connection would
 * otherwise fail a single-shot upload and have to restart from byte zero —
 * on a bad enough connection that can mean it effectively never finishes.
 * Chunking bounds the damage from one dropped connection to a single chunk:
 * on failure this asks Drive how many bytes it actually has (a plain query,
 * no re-upload) and resumes from there, with a short backoff between
 * attempts. Only after several consecutive failures on the same chunk does
 * it give up and surface an error.
 */
export async function uploadToDrive(
  file: File,
  onProgress?: (fraction: number) => void,
): Promise<DriveUploadResult> {
  // A zero-byte file has no bytes to range over — the resumable protocol's
  // chunking has nothing to do here, so this reuses the plain multipart path.
  if (file.size === 0) return uploadBlobToDrive(file, file.name)

  return withTokenRetry(async accessToken => {
    const folderId = await getOrCreateFolderId(accessToken)

    // Step 1 — open a resumable session. Google returns the session URL in the
    // Location header; Drive's API explicitly supports this being read from a
    // browser (CORS-exposed), which is what makes a from-the-browser upload
    // work at all.
    const initRes = await driveFetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id',
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': file.type || 'application/octet-stream',
          'X-Upload-Content-Length': String(file.size),
        },
        body: JSON.stringify({ name: file.name, parents: [folderId] }),
      },
    )
    if (initRes.status === 401) throw new DriveUnauthorizedError()
    if (!initRes.ok) {
      throw new DriveAuthError(`Could not start the upload (${initRes.status}). Please try again.`)
    }
    const sessionUrl = initRes.headers.get('Location')
    if (!sessionUrl) {
      throw new DriveAuthError('Google did not return an upload session. Please try again.')
    }

    // Step 2 — PUT the file in chunks, resuming from Drive's own confirmed
    // byte count whenever a chunk attempt fails.
    let offset = 0
    let attemptsOnThisChunk = 0
    while (offset < file.size) {
      const chunk = file.slice(offset, Math.min(offset + CHUNK_SIZE, file.size))
      try {
        const outcome = await putChunk(sessionUrl, chunk, offset, file.size, loaded =>
          onProgress?.((offset + loaded) / file.size),
        )
        attemptsOnThisChunk = 0
        if (outcome.done) return { driveFileId: outcome.fileId, driveViewUrl: `https://drive.google.com/file/d/${outcome.fileId}/view` }
        offset = outcome.receivedUpTo
        onProgress?.(offset / file.size)
      } catch (err) {
        if (err instanceof DriveUnauthorizedError || err instanceof DriveSessionExpiredError) throw err
        attemptsOnThisChunk++
        if (attemptsOnThisChunk >= MAX_CHUNK_ATTEMPTS) {
          throw new DriveAuthError('Upload failed after several retries — check your connection and try again.')
        }
        // Ask Drive what it actually has before retrying — the failed attempt
        // may have partially landed, and re-sending bytes it already has
        // would desync the session.
        await sleep(Math.min(1000 * 2 ** (attemptsOnThisChunk - 1), 8000))
        try {
          const status = await putChunk(sessionUrl, null, offset, file.size)
          offset = status.done ? file.size : status.receivedUpTo
          if (status.done) return { driveFileId: status.fileId, driveViewUrl: `https://drive.google.com/file/d/${status.fileId}/view` }
        } catch {
          // Status check itself failed (still offline) — loop and retry the
          // same chunk from the last confirmed offset.
        }
      }
    }
    // Every normal path above returns from inside the loop. This is only
    // reached if a resume reported every byte received without Drive ever
    // sending the finishing 200/201 — a defensive final check, not the
    // common case.
    const finalStatus = await putChunk(sessionUrl, null, offset, file.size)
    if (finalStatus.done) return { driveFileId: finalStatus.fileId, driveViewUrl: `https://drive.google.com/file/d/${finalStatus.fileId}/view` }
    throw new DriveAuthError('Upload failed. Please try again.')
  })
}

/**
 * Fetches a file's bytes back from Drive, for extraction. Same direct
 * browser-to-Google path as the upload — no reason to proxy this one either.
 */
export async function downloadFromDrive(driveFileId: string): Promise<Blob> {
  return withTokenRetry(async accessToken => {
    const res = await driveFetch(
      `https://www.googleapis.com/drive/v3/files/${driveFileId}?alt=media`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    )
    if (res.status === 401) throw new DriveUnauthorizedError()
    if (!res.ok) {
      throw new DriveAuthError(`Could not download the file from Drive (${res.status}).`)
    }
    return res.blob()
  })
}

/**
 * Uploads an already-in-memory blob (a generated PDF) to Drive. Small enough
 * that the resumable protocol's extra round trip isn't worth it — a single
 * multipart POST does the same job in one request.
 */
export async function uploadBlobToDrive(blob: Blob, fileName: string): Promise<DriveUploadResult> {
  return withTokenRetry(async accessToken => {
    const folderId = await getOrCreateFolderId(accessToken)
    const boundary = `-------galaxycrm${Date.now()}`
    const metadata = JSON.stringify({ name: fileName, parents: [folderId] })
    const bodyParts = [
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`,
      `--${boundary}\r\nContent-Type: ${blob.type || 'application/pdf'}\r\n\r\n`,
    ]
    const closing = `\r\n--${boundary}--`
    const body = new Blob([bodyParts[0], bodyParts[1], blob, closing])

    const res = await driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    })
    if (res.status === 401) throw new DriveUnauthorizedError()
    if (!res.ok) {
      throw new DriveAuthError(`Could not save the generated document to Drive (${res.status}).`)
    }
    const { id } = await res.json()
    return { driveFileId: id, driveViewUrl: `https://drive.google.com/file/d/${id}/view` }
  })
}

async function driveTrashCall(driveFileId: string, action: 'trash' | 'restore' | 'delete'): Promise<void> {
  await withTokenRetry(async accessToken => {
    const res = action === 'delete'
      ? await driveFetch(`https://www.googleapis.com/drive/v3/files/${driveFileId}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` },
        })
      : await driveFetch(`https://www.googleapis.com/drive/v3/files/${driveFileId}`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ trashed: action === 'trash' }),
        })

    if (res.status === 401) throw new DriveUnauthorizedError()
    // A permanent-delete retry on a file already gone returns 404 — the end
    // state the caller wants (file not present) is already true, so treat it
    // as success rather than an error.
    if (!res.ok && !(action === 'delete' && res.status === 404)) {
      throw new DriveAuthError(`Could not ${action} the file in Google Drive (${res.status}).`)
    }
  })
}

/** Moves a Drive file to trash (soft delete) or restores it. */
export const setDriveTrashed = (driveFileId: string, trashed: boolean) =>
  driveTrashCall(driveFileId, trashed ? 'trash' : 'restore')

/** Permanently deletes a Drive file. Cannot be undone from the Drive side. */
export const permanentlyDeleteDriveFile = (driveFileId: string) =>
  driveTrashCall(driveFileId, 'delete')
