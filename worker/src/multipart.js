// A streaming multipart/form-data reader (contract: text fields first, the audio part last).
//
//   readMultipart(stream, { boundary, maxFieldBytes, maxFileBytes, onFile })
//     onFile({ fields, name, fileName, mimeType }) decides on the file part before any of its bytes are read:
//       { skip: true }                      stop reading; the rest of the body is never consumed (a known client_ref)
//       { refuse: { status, code, message } } stop reading and report the refusal
//       { write(chunk), end() }             receive the file bytes in order, then end()
//     -> { fields, file: { name, fileName, mimeType, size } | null, skipped, refused }
//
// Only the boundary tail is held back between chunks, so memory stays at one network chunk plus the boundary, whatever
// the file size. A file part larger than maxFileBytes throws MultipartError 'too_large'; anything malformed throws
// MultipartError 'bad_request'.

export class MultipartError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

const enc = new TextEncoder()
const dec = new TextDecoder()

/** The boundary of a multipart/form-data Content-Type, or ''. */
export function boundaryOf(contentType) {
  const ct = String(contentType ?? '')
  if (!/^multipart\/form-data\s*;/i.test(ct)) return ''
  const m = /;\s*boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))/i.exec(ct)
  return m ? m[1] ?? m[2] : ''
}

function indexOf(hay, needle, from = 0) {
  const first = needle[0]
  const last = hay.length - needle.length
  outer: for (let i = from; i <= last; i++) {
    if (hay[i] !== first) continue
    for (let j = 1; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer
    return i
  }
  return -1
}

function concat(a, b) {
  if (!a.length) return b
  if (!b.length) return a
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

function parseHeaders(text) {
  const out = {}
  for (const line of text.split('\r\n')) {
    const i = line.indexOf(':')
    if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
  }
  const cd = out['content-disposition'] ?? ''
  if (!/^form-data\b/i.test(cd)) throw new MultipartError('bad_request', 'Onleesbaar formulierdeel.')
  const name = /;\s*name="([^"]*)"/i.exec(cd)?.[1]
  const fileName = /;\s*filename="([^"]*)"/i.exec(cd)?.[1]
  if (name === undefined) throw new MultipartError('bad_request', 'Formulierdeel zonder naam.')
  return { name, fileName, mimeType: out['content-type'] ?? '' }
}

export async function readMultipart(stream, { boundary, maxFieldBytes = 4096, maxFileBytes, onFile }) {
  if (!stream) throw new MultipartError('bad_request', 'Geen inhoud.')
  const reader = stream.getReader()
  const opening = enc.encode(`--${boundary}`)
  const delim = enc.encode(`\r\n--${boundary}`)
  let buf = new Uint8Array(0)
  let done = false
  const fields = {}
  let file = null

  async function more() {
    if (done) return false
    const { value, done: d } = await reader.read()
    if (d) {
      done = true
      return false
    }
    buf = concat(buf, value instanceof Uint8Array ? value : new Uint8Array(value))
    return true
  }
  async function need(n) {
    while (buf.length < n) if (!(await more())) throw new MultipartError('bad_request', 'De aanvraag stopte halverwege.')
  }
  const stop = async () => {
    await reader.cancel().catch(() => {})
  }

  // Preamble up to the first boundary.
  for (;;) {
    const i = indexOf(buf, opening)
    if (i >= 0) {
      buf = buf.slice(i + opening.length)
      break
    }
    if (buf.length > 1024 || !(await more())) throw new MultipartError('bad_request', 'Geen formulierdelen gevonden.')
  }

  for (;;) {
    // After a boundary: "--" ends the body, CRLF opens the next part.
    await need(2)
    if (buf[0] === 45 && buf[1] === 45) {
      await stop()
      return { fields, file, skipped: false, refused: null }
    }
    if (buf[0] !== 13 || buf[1] !== 10) throw new MultipartError('bad_request', 'Onleesbare grens tussen formulierdelen.')
    buf = buf.slice(2)

    let end
    for (;;) {
      end = indexOf(buf, enc.encode('\r\n\r\n'))
      if (end >= 0) break
      if (buf.length > 8192) throw new MultipartError('bad_request', 'Te lange kop in een formulierdeel.')
      await need(buf.length + 1)
    }
    const part = parseHeaders(dec.decode(buf.slice(0, end)))
    buf = buf.slice(end + 4)

    if (part.fileName === undefined) {
      // A text field: read until the delimiter, capped.
      let at
      for (;;) {
        at = indexOf(buf, delim)
        if (at >= 0) break
        if (buf.length > maxFieldBytes + delim.length) throw new MultipartError('bad_request', 'Een tekstveld is te lang.')
        await need(buf.length + 1)
      }
      fields[part.name] = dec.decode(buf.slice(0, at))
      buf = buf.slice(at + delim.length)
      continue
    }

    if (file) throw new MultipartError('bad_request', 'Meer dan één bestand.')
    const decision = await onFile({ fields: { ...fields }, ...part })
    if (decision?.skip) {
      await stop()
      return { fields, file: null, skipped: true, refused: null }
    }
    if (decision?.refuse) {
      await stop()
      return { fields, file: null, skipped: false, refused: decision.refuse }
    }
    let size = 0
    for (;;) {
      const at = indexOf(buf, delim)
      const upto = at >= 0 ? at : Math.max(0, buf.length - (delim.length - 1))
      if (upto > 0) {
        size += upto
        if (size > maxFileBytes) {
          await stop()
          throw new MultipartError('too_large', 'Het bestand is te groot.')
        }
        await decision.write(buf.slice(0, upto))
        buf = buf.slice(upto)
      }
      if (at >= 0) {
        buf = buf.slice(delim.length)
        break
      }
      if (!(await more())) throw new MultipartError('bad_request', 'De aanvraag stopte halverwege.')
    }
    await decision.end()
    file = { name: part.name, fileName: part.fileName, mimeType: part.mimeType, size }
  }
}
