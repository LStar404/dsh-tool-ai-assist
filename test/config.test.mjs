// dsh-tool-ai-assist 离线自测：只验证模块形状与配置 schema，不发任何网络请求。
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const mod = await import(pathToFileURL(resolve(import.meta.dirname, '../lib/index.js')).href)

const results = []
const check = (name, ok, detail = '') => {
	results.push({ name, ok, detail })
	console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''))
}

check('module name', mod.name === 'tool-ai-assist', String(mod.name))
check('injects tools', Array.isArray(mod.inject) && mod.inject.includes('tools'))
check('apply exported', typeof mod.apply === 'function')

const defaults = mod.Config({})
check('default apiFormat = openai-chat', defaults.apiFormat === 'openai-chat', defaults.apiFormat)
check('default toolName = ask_ai', defaults.toolName === 'ask_ai', defaults.toolName)
check('default label = AI', defaults.assistantLabel === 'AI', defaults.assistantLabel)
check('default maxTokens', defaults.maxTokens === 16384, String(defaults.maxTokens))
check('gate on by default', defaults.gate?.enabled === true)
check('gate defaults', defaults.gate?.trivialChars === 60 && defaults.gate?.freeChars === 1200 && defaults.gate?.refillRatio === 1.3 && defaults.gate?.refillBase === 2000 && defaults.gate?.maxConsecutiveSelfEdits === 12 && defaults.gate?.consultEveryActions === 25)

for (const format of ['openai-chat', 'openai-responses', 'anthropic']) {
	const parsed = mod.Config({ apiFormat: format, baseUrl: 'https://example.test/v1', model: 'm', keyRef: 'K' })
	check('accepts apiFormat ' + format, parsed.apiFormat === format, parsed.apiFormat)
}

let rejected = false
try {
	mod.Config({ apiFormat: 'not-a-format' })
} catch {
	rejected = true
}
check('rejects unknown apiFormat', rejected)

const gateOff = mod.Config({ gate: { enabled: false } })
check('gate can be disabled', gateOff.gate.enabled === false)

const custom = mod.Config({ toolName: 'ask_claude', assistantLabel: 'Claude' })
check('custom toolName/label kept', custom.toolName === 'ask_claude' && custom.assistantLabel === 'Claude')

const failed = results.filter((r) => !r.ok)
console.log('\n' + (failed.length === 0 ? 'ALL PASS (' + results.length + ')' : failed.length + ' FAILED'))
process.exit(failed.length === 0 ? 0 : 1)
