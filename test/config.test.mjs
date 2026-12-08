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

// ── 加入 policy.mode 之后，既有默认值必须一个都没动 ──────────────────────────
// 市场审核通过的是**没有 policy 块**的版本；新功能必须在默认路径上完全隐身。
{
	const frozen = {
		apiFormat: 'openai-chat',
		toolName: 'ask_ai',
		assistantLabel: 'AI',
		maxTokens: 16384,
		'gate.enabled': true,
		'gate.trivialChars': 60,
		'gate.freeChars': 1200,
		'gate.refillRatio': 1.3,
		'gate.refillBase': 2000,
		'gate.maxConsecutiveSelfEdits': 12,
		'gate.consultEveryActions': 25,
		'gate.shellDetection': 'legacy',
		'gate.trivialBudgetChars': 0,
	}
	const get = (o, path) => path.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o)
	const changed = Object.entries(frozen).filter(([k, v]) => get(defaults, k) !== v)
	check('13 个既有默认值全部未变', changed.length === 0, changed.map(([k]) => k).join(', '))
	check('policy.mode 默认 legacy', defaults.policy?.mode === 'legacy', String(defaults.policy?.mode))
	check('policy.options 默认空对象', typeof defaults.policy?.options === 'object', String(defaults.policy?.options))
}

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
