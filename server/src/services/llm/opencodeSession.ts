import { createHash } from 'node:crypto'
import { OPENCODE_SESSION_HEADER, isOpencodeGoUrl } from '../../../../shared/constants/opencodeGo.js'
import { BadRequestError } from '../../utils/errors.js'

const HEADER_SAFE_SESSION_PATTERN = /^[\x21-\x7e]{1,128}$/

/**
 * Resolve `x-opencode-session` strictly for OpenCode Go endpoints.
 * Non-OpenCode URLs never receive the header, even if `OPENCODE_SESSION` is set.
 */
export function resolveOpencodeSessionHeader(
  baseUrl: string | undefined,
  sessionKey?: string,
): Record<string, string> {
  if (!baseUrl || !isOpencodeGoUrl(baseUrl)) return {}

  const envSession = process.env.OPENCODE_SESSION?.trim()
  if (envSession) {
    if (!HEADER_SAFE_SESSION_PATTERN.test(envSession)) {
      throw new BadRequestError('invalid OPENCODE_SESSION header')
    }
    return { [OPENCODE_SESSION_HEADER]: envSession }
  }

  if (typeof sessionKey === 'string' && sessionKey.length > 0) {
    const digest = createHash('sha256').update(sessionKey).digest('hex').slice(0, 24)
    return { [OPENCODE_SESSION_HEADER]: `ses_${digest}` }
  }

  return {}
}
