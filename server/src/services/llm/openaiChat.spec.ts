import { afterEach, describe, expect, it, vi } from 'vitest'
import { isOpencodeGoUrl, OPENCODE_SESSION_PATTERN } from '../../../../shared/constants/opencodeGo.js'
import { BadRequestError } from '../../utils/errors.js'
import { openaiChatAdapter } from './openaiChat.js'
import { openaiResponsesAdapter } from './openaiResponses.js'
import { resolveOpencodeSessionHeader } from './opencodeSession.js'

function captureFetchHeader(responseBody: unknown): { getHeader: () => string | null } {
  let captured: string | null = null
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
      captured = headers.get('x-opencode-session')
      return Response.json(responseBody)
    }),
  )
  return { getHeader: () => captured }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('openaiChatAdapter endpoint handling', () => {
  it('accepts a full Chat Completions URL from the settings form', async () => {
    let outboundUrl = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        outboundUrl = input instanceof Request ? input.url : String(input)
        if (outboundUrl.endsWith('/chat/completions/chat/completions')) {
          return new Response(null, { status: 404, statusText: 'Not Found' })
        }
        return Response.json({ choices: [{ message: { content: 'OK' } }] })
      }),
    )

    const result = await openaiChatAdapter(
      {
        protocol: 'openai_chat',
        baseUrl: 'https://api.commandcode.ai/provider/v1/chat/completions',
        model: 'fixture-model',
        apiKey: 'fixture-not-a-secret',
      },
      { messages: [{ role: 'user', content: 'connection check' }], stream: false },
    )

    expect(outboundUrl).toBe('https://api.commandcode.ai/provider/v1/chat/completions')
    expect(result).toMatchObject({ stream: false, content: 'OK' })
  })
})

describe('isOpencodeGoUrl', () => {
  it('accepts only strict HTTPS opencode.ai Go inference and legacy zen endpoints', () => {
    for (const valid of [
      'https://opencode.ai/inference/go',
      'https://opencode.ai/inference/go/',
      'https://opencode.ai/inference/go/openai/v1',
      'https://opencode.ai/zen/go',
      'https://opencode.ai/zen/go/v1',
      'https://OPENCODE.AI/inference/go/openai/v1',
    ]) {
      expect(isOpencodeGoUrl(valid), valid).toBe(true)
    }

    for (const invalid of [
      null,
      undefined,
      123,
      '',
      'not-a-url',
      'http://opencode.ai/inference/go/openai/v1',
      'https://opencode.ai:8443/inference/go/openai/v1',
      'https://example.test/inference/go/openai/v1',
      'https://opencode.ai/inference/openai/v1',
      'https://opencode.ai/inference/go2/openai/v1',
      'https://opencode.ai/zen/go2/v1',
      'https://opencode.ai/inference/go/../openai/v1',
      'https://opencode.ai/inference/go/openai/v1?x=1',
      'https://opencode.ai/inference/go/openai/v1#frag',
      'https://user:pass@opencode.ai/inference/go/openai/v1',
      'https://user@opencode.ai/inference/go/openai/v1',
      'https://:pass@opencode.ai/inference/go/openai/v1',
    ]) {
      expect(isOpencodeGoUrl(invalid), String(invalid)).toBe(false)
    }
  })
})

describe('x-opencode-session header forwarding', () => {
  const chatResponse = { choices: [{ message: { content: 'OK' } }] }
  const responsesResponse = { output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }] }

  it('derives deterministic ses_ headers from sessionKey for OpenCode Go chat URLs without echoing raw key', async () => {
    vi.stubEnv('OPENCODE_SESSION', '')
    const call = async (baseUrl: string, sessionKey: string) => {
      const cap = captureFetchHeader(chatResponse)
      await openaiChatAdapter(
        { protocol: 'openai_chat', baseUrl, model: 'fixture-model', apiKey: 'fixture-key' },
        { messages: [{ role: 'user', content: 'hi' }], stream: false, sessionKey },
      )
      return cap.getHeader()
    }

    const rawA = 'room:secret-room-alpha'
    const rawB = 'room:secret-room-beta'
    const h1 = await call('https://opencode.ai/inference/go/openai/v1', rawA)
    const h2 = await call('https://opencode.ai/inference/go/openai/v1', rawA)
    const h3 = await call('https://opencode.ai/zen/go/v1', rawA)
    const h4 = await call('https://opencode.ai/inference/go/openai/v1', rawB)

    expect(h1).toMatch(OPENCODE_SESSION_PATTERN)
    expect(h1).toBe(h2)
    expect(h1).toBe(h3)
    expect(h4).toMatch(OPENCODE_SESSION_PATTERN)
    expect(h4).not.toBe(h1)
    expect(h1).not.toContain('secret-room-alpha')
    expect(h4).not.toContain('secret-room-beta')
  })

  it('supports OPENCODE_SESSION env override on OpenCode Go URLs and rejects unsafe values without echoing', async () => {
    vi.stubEnv('OPENCODE_SESSION', 'ab-m1t8-runtime')
    const cap = captureFetchHeader(chatResponse)
    await openaiChatAdapter(
      { protocol: 'openai_chat', baseUrl: 'https://opencode.ai/inference/go/openai/v1', model: 'fixture-model', apiKey: 'fixture-key' },
      { messages: [{ role: 'user', content: 'hi' }], stream: false, sessionKey: 'room:ignored' },
    )
    expect(cap.getHeader()).toBe('ab-m1t8-runtime')

    for (const bad of ['ses_bad\r\ninjected', 'ses_bad\ninjected', 'ses_bad space', 'a'.repeat(129)]) {
      vi.stubEnv('OPENCODE_SESSION', bad)
      const failCap = captureFetchHeader(chatResponse)
      let caught: unknown
      try {
        await openaiChatAdapter(
          { protocol: 'openai_chat', baseUrl: 'https://opencode.ai/inference/go/openai/v1', model: 'fixture-model', apiKey: 'fixture-key' },
          { messages: [{ role: 'user', content: 'hi' }], stream: false, sessionKey: 'room:1' },
        )
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(BadRequestError)
      expect((caught as Error).message).toBe('invalid OPENCODE_SESSION header')
      expect((caught as Error).message).not.toContain(bad)
      expect(failCap.getHeader()).toBeNull()
    }
  })

  it('never forwards x-opencode-session to non-OpenCode URLs even when OPENCODE_SESSION and sessionKey are set', async () => {
    vi.stubEnv('OPENCODE_SESSION', 'ab-m1t8-runtime')
    for (const url of [
      'https://api.commandcode.ai/provider/v1/chat/completions',
      'https://opencode.ai/inference/openai/v1',
      'https://opencode.ai/inference/go/openai/v1?x=1',
      'https://user:pass@opencode.ai/inference/go/openai/v1',
    ]) {
      expect(resolveOpencodeSessionHeader(url, 'room:abc'), url).toEqual({})
    }

    for (const url of [
      'https://api.commandcode.ai/provider/v1/chat/completions',
      'https://opencode.ai/inference/openai/v1',
      'https://opencode.ai/inference/go/openai/v1?x=1',
    ]) {
      const cap = captureFetchHeader(chatResponse)
      await openaiChatAdapter(
        { protocol: 'openai_chat', baseUrl: url, model: 'fixture-model', apiKey: 'fixture-key' },
        { messages: [{ role: 'user', content: 'hi' }], stream: false, sessionKey: 'room:abc' },
      )
      expect(cap.getHeader(), url).toBeNull()
    }
  })

  it('forwards x-opencode-session on openaiResponsesAdapter for OpenCode Go URLs only', async () => {
    vi.stubEnv('OPENCODE_SESSION', '')
    const goCap = captureFetchHeader(responsesResponse)
    await openaiResponsesAdapter(
      { protocol: 'openai_responses', baseUrl: 'https://opencode.ai/inference/go/openai/v1', model: 'fixture-model', apiKey: 'fixture-key' },
      { messages: [{ role: 'user', content: 'hi' }], stream: false, sessionKey: 'room:responses-1' },
    )
    expect(goCap.getHeader()).toMatch(OPENCODE_SESSION_PATTERN)
    expect(goCap.getHeader()).not.toContain('responses-1')

    vi.stubEnv('OPENCODE_SESSION', 'ab-m1t8-runtime')
    const nonGoCap = captureFetchHeader(responsesResponse)
    await openaiResponsesAdapter(
      { protocol: 'openai_responses', baseUrl: 'https://api.commandcode.ai/provider/v1', model: 'fixture-model', apiKey: 'fixture-key' },
      { messages: [{ role: 'user', content: 'hi' }], stream: false, sessionKey: 'room:responses-1' },
    )
    expect(nonGoCap.getHeader()).toBeNull()
  })
})
