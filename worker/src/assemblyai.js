// AssemblyAI, the same request and the same transcript shape as the local Python pipeline (services/transcription.py).
//
// Pattern from the consultancy-tool (src/modules/transcribe/assemblyai.js): submit once, then poll; the audio goes as a
// stream from R2 to /v2/upload (a call is at most 95 MB, below the ~100 MB where /v2/upload refused on 30-11-2026, so no
// signed media URL is needed). Each call here is one HTTP round trip; the pipeline (pipeline.js) decides on retries, so a
// Worker invocation never sleeps.
//
//   submit(env, body, size)      -> transcript id
//   poll(env, id)                -> { status: 'processing' } | { status: 'done', transcript } | { status: 'error', error }
//   formatTranscript(data)       -> { utterances, full_text, audio_duration, language_code }   (_format_transcript)
//
// The key (secret ASSEMBLYAI_API_KEY) never reaches an error or a log line.

export const ASSEMBLY_URL = 'https://api.assemblyai.com/v2'

export class ServiceError extends Error {
  /** transient: worth another attempt on the next pipeline tick. */
  constructor(message, transient) {
    super(message)
    this.transient = transient
  }
}

function key(env) {
  const k = typeof env.ASSEMBLYAI_API_KEY === 'string' ? env.ASSEMBLYAI_API_KEY.trim() : ''
  if (!k) throw new ServiceError('AssemblyAI-key ontbreekt: zet de Worker-secret ASSEMBLYAI_API_KEY.', false)
  return k
}

async function call(url, init) {
  let res
  try {
    res = await fetch(url, init)
  } catch {
    throw new ServiceError('AssemblyAI is niet bereikbaar.', true)
  }
  if (res.status === 401 || res.status === 403) throw new ServiceError('AssemblyAI weigert de API-key.', false)
  if (res.status === 429 || res.status >= 500) throw new ServiceError(`AssemblyAI is tijdelijk niet bereikbaar (${res.status}).`, true)
  const body = await res.json().catch(() => null)
  if (!res.ok) {
    const why = String(body?.error ?? '').replace(/\s+/g, ' ').slice(0, 160)
    throw new ServiceError(why ? `AssemblyAI weigert dit verzoek: ${why}` : `AssemblyAI weigert dit verzoek (${res.status}).`, false)
  }
  return body ?? {}
}

/** The body of POST /v2/transcript, exactly as transcription.py sends it. */
export const transcriptRequest = (audioUrl) => ({
  audio_url: audioUrl,
  speaker_labels: true,
  language_detection: true,
  language_detection_options: { expected_languages: ['nl', 'en'] },
})

export async function submit(env, body, size) {
  const auth = { authorization: key(env) }
  const headers = { ...auth, 'content-type': 'application/octet-stream' }
  if (Number.isFinite(size)) headers['content-length'] = String(size)
  const up = await call(`${ASSEMBLY_URL}/upload`, { method: 'POST', headers, body })
  if (typeof up.upload_url !== 'string') throw new ServiceError('AssemblyAI gaf geen upload-URL terug.', true)
  const job = await call(`${ASSEMBLY_URL}/transcript`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(transcriptRequest(up.upload_url)) })
  if (typeof job.id !== 'string') throw new ServiceError('AssemblyAI gaf geen job-id terug.', true)
  return job.id
}

export async function poll(env, id) {
  const data = await call(`${ASSEMBLY_URL}/transcript/${encodeURIComponent(id)}`, { headers: { authorization: key(env) } })
  if (data.status === 'completed') return { status: 'done', transcript: formatTranscript(data) }
  if (data.status === 'error') return { status: 'error', error: `AssemblyAI meldt een fout: ${String(data.error ?? 'onbekend').slice(0, 200)}` }
  return { status: 'processing' }
}

/** milliseconds as M:SS (_format_time_ms). */
export function formatTimeMs(ms) {
  const total = Math.floor(ms / 1000)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/** services/transcription.py _format_transcript. */
export function formatTranscript(data) {
  const utterances = (Array.isArray(data?.utterances) ? data.utterances : []).map((u) => ({
    speaker: `Speaker ${u.speaker}`,
    timestamp: `${formatTimeMs(u.start)} - ${formatTimeMs(u.end)}`,
    text: u.text,
  }))
  const full_text = utterances.length ? utterances.map((u) => `[${u.timestamp}] ${u.speaker}: ${u.text}`).join('\n\n') : String(data?.text ?? '')
  return { utterances, full_text, audio_duration: data?.audio_duration ?? 0, language_code: data?.language_code ?? 'unknown' }
}
