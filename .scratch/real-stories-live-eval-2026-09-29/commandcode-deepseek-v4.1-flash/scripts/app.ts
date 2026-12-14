import fs from "node:fs"
import path from "node:path"
import { getAiConfig } from "../../../../server/src/services/settingsService.ts"
const saved = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA, ".zcode", "v2", "config.json"), "utf8"))
const commandcode = Object.values(saved.provider ?? {}).find(value => {
  try { return new URL(value?.options?.baseURL ?? value?.options?.baseUrl ?? "").hostname === "api.commandcode.ai" } catch { return false }
})
const expectedKey = commandcode?.options?.apiKey
const rows = []
for (const userId of [1, 2, 3, 4, 5]) {
  try {
    const ai = getAiConfig(userId)
    rows.push({
      userId,
      protocol: ai.protocol,
      baseHost: ai.baseUrl ? new URL(ai.baseUrl).hostname : null,
      model: ai.model,
      apiKeyPresent: Boolean(ai.apiKey),
      apiKeyMatchesCommandCodeConfig: Boolean(ai.apiKey && expectedKey && ai.apiKey === expectedKey),
      keyChars: ai.apiKey?.length ?? 0,
      maxTokens: ai.maxTokens
    })
  } catch (error) {
    rows.push({ userId, inspectionError: error?.message ?? "inspection failed" })
  }
}
fs.writeFileSync(process.env.KP_REPORT_PATH, JSON.stringify({ inspectedAt: new Date().toISOString(), dataDir: process.env.DATA_DIR, rows }, null, 2) + "\n")
console.log(JSON.stringify(rows))