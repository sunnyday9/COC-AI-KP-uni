import fs from "node:fs"
const out = process.env.KP_TRACE_WIRE_FILE
const original = globalThis.fetch.bind(globalThis)
const safeHeaders = ["content-length", "content-type", "transfer-encoding", "content-encoding", "host"]
globalThis.fetch = async (input, init = {}) => {
  const rawUrl = typeof input === "string" ? input : input?.url
  let parsed
  try { parsed = new URL(rawUrl) } catch { return original(input, init) }
  if (parsed.hostname !== "api.commandcode.ai") return original(input, init)
  const headers = new Headers(input instanceof Request ? input.headers : undefined)
  for (const [name, value] of new Headers(init?.headers ?? {})) headers.set(name, value)
  const info = {
    at: new Date().toISOString(),
    method: init?.method ?? input?.method ?? "GET",
    inputIsRequest: input instanceof Request,
    requestBodyPresent: Boolean(input?.body ?? init?.body),
    requestBodyType: (init?.body ?? input?.body)?.constructor?.name ?? null,
    requestBodyStringChars: typeof (init?.body ?? input?.body) === "string" ? (init?.body ?? input?.body).length : null,
    requestBodyUtf8Bytes: typeof (init?.body ?? input?.body) === "string" ? Buffer.byteLength((init?.body ?? input?.body), "utf8") : null,
    headers: Object.fromEntries(safeHeaders.map(name => [name, headers.get(name)]).filter(([, value]) => value !== null))
  }
  try {
    const response = await original(input, init)
    fs.appendFileSync(out, JSON.stringify({ ...info, status: response.status }) + "\n")
    return response
  } catch (error) {
    fs.appendFileSync(out, JSON.stringify({
      ...info,
      error: {
        name: error?.name ?? "Error",
        code: error?.cause?.code ?? error?.code ?? null,
        message: String(error?.cause?.message ?? error?.message ?? "").replace(/Bearer\s+[^\s]+/gi, "Bearer [REDACTED]").slice(0, 500)
      }
    }) + "\n")
    throw error
  }
}