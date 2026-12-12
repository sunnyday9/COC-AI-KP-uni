const nativeFetch = globalThis.fetch

const relayUrl = new URL(process.env.STAGING_BYOK_FIXTURE_RELAY_URL ?? 'http://127.0.0.1:1')
if (relayUrl.protocol !== 'http:' || relayUrl.hostname !== '127.0.0.1' || !relayUrl.port || relayUrl.username || relayUrl.password || relayUrl.search || relayUrl.hash) {
  throw new Error('invalid isolated BYOK relay address')
}

const origin = 'https://byok-relay.invalid'
globalThis.fetch = async (input, init) => {
  const request = input instanceof Request ? input : null
  const target = new URL(request?.url ?? input)
  if (target.origin !== origin || target.pathname !== '/v1/chat/completions' || target.search || target.hash) {
    throw new Error('isolated BYOK fixture blocks non-relay outbound requests')
  }
  target.protocol = relayUrl.protocol
  target.hostname = relayUrl.hostname
  target.port = relayUrl.port
  const outgoing = request
    ? new Request(target, request)
    : new Request(target, init)
  return nativeFetch(outgoing, { redirect: 'error' })
}
