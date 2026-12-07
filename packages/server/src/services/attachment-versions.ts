/** Parse bounded, untrusted version metadata into a prototype-free map. */
export function parseAttachmentVersions(input: unknown, strict = false): Record<string, string> {
  const result: Record<string, string> = Object.create(null)
  if (input === undefined) return result
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    if (strict) throw new Error('invalid checkpoint attachment versions')
    return result
  }
  let accepted = 0
  for (const [id, version] of Object.entries(input)) {
    if (accepted >= 5 || !id || id.length > 200 || typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) {
      if (strict) throw new Error('invalid checkpoint attachment versions')
      continue
    }
    result[id] = version
    accepted++
  }
  return result
}
