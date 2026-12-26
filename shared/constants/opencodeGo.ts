export const OPENCODE_SESSION_HEADER = 'x-opencode-session'

export const OPENCODE_SESSION_PATTERN = /^ses_[A-Za-z0-9._-]{4,120}$/

export function isOpencodeGoUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname.toLowerCase() !== 'opencode.ai' ||
    parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return false
  }
  const pathname = parsed.pathname.replace(/\/+$/, '')
  return (
    pathname === '/inference/go' ||
    pathname.startsWith('/inference/go/') ||
    pathname === '/zen/go' ||
    pathname.startsWith('/zen/go/')
  )
}
