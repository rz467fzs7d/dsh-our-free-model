/** The shipped host and browser settings, exercised against a loopback gateway. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { callRoute, fakeContext, stubUpstream, until } from './lib/fake-kernel.mjs'

let record
const react = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: value => [value, () => {}],
  useEffect() {},
}
const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8').replace('exports.__test = {', 'exports.__test = { Preferences,')
new Function('window', source)({ __ModuleLoader__: { load: value => { record = value } } })
const { Preferences, DICT } = record.factory(() => react).__test
const writes = []
const t = key => DICT.zh[key]
const tree = Preferences({
  summary: { settings: { probeIntervalMinutes: 11, availabilityCheckMinutes: 17 } },
  t, onApply: value => writes.push(value),
})
const descendants = node => node && typeof node === 'object' && 'children' in node
  ? [node, ...node.children.flatMap(descendants)] : []
const nodes = descendants(tree)
const interval = nodes.find(node => node.type === 'input' && node.props.value === 17)
assert.equal(interval.props.type, 'number')
assert.ok(nodes.some(node => node.children.includes(t('pref.availabilityCheckInterval'))))
nodes.find(node => node.props?.label === t('pref.onlyAvailableFreeModels')).props.onChange()
nodes.filter(node => node.children.includes(t('forward.apply'))).at(-1).props.onClick()
assert.deepEqual(writes, [{ onlyAvailableFreeModels: true }, { availabilityCheckMinutes: 17 }])

const model = 'mimo-v2.6-flash-free'
const upstream = await stubUpstream({ listing: [model] })
process.env.OUR_FREE_MODEL_BASE = upstream.base
process.env.OUR_FREE_MODEL_FREE_TRANSPORT = 'node'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-free-availability-host-'))
process.env.DSH_HOME = home
const dataDir = path.join(home, 'our-free-model')
fs.mkdirSync(dataDir)
fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
  distribution: 'managed', combos: [], streamRecovery: { enabled: false },
}))

// Capture the distinctive 17-minute timer while letting startup, HTTP and the
// other timers run normally. Fire it by hand instead of shortening the setting.
const scheduled = new Map()
const observedPeriod = 17 * 60_000
const nativeSetTimeout = globalThis.setTimeout
const nativeClearTimeout = globalThis.clearTimeout
globalThis.setTimeout = (fn, period, ...args) => {
  const timer = nativeSetTimeout(fn, period, ...args)
  if (period === observedPeriod) scheduled.set(timer, fn)
  return timer
}
globalThis.clearTimeout = timer => {
  scheduled.delete(timer)
  nativeClearTimeout(timer)
}
const { apply, inject } = await import('../index.js')
const routes = []
const ctx = fakeContext({ inject, onRegister: route => routes.push(route) })
try {
  apply(ctx, {})
  await until(() => routes.some(route => route.kind === 'prefix'), { what: 'free model settings routes' })
  const handler = routes.find(route => route.kind === 'prefix').handler
  const call = (method, suffix, body) => callRoute(handler, method, '/api/our-free-model' + suffix, body)
  const refresh = await call('POST', '/refresh', {})
  assert.equal(refresh.status, 200)
  assert.equal(refresh.json.settings.availabilityCheckMinutes, 0)
  assert.equal(refresh.json.settings.onlyAvailableFreeModels, false)
  assert.equal(upstream.requests.length, 0, 'listing refresh must not run inference')
  assert.equal(scheduled.size, 0)
  const config = await call('POST', '/settings', {
    probeIntervalMinutes: 11, availabilityCheckMinutes: 17, onlyAvailableFreeModels: true,
  })
  assert.equal(config.status, 200)
  const { settings } = config.json
  assert.equal(settings.probeIntervalMinutes, 11)
  assert.equal(settings.availabilityCheckMinutes, 17)
  assert.equal(settings.onlyAvailableFreeModels, true)
  const adapter = ctx.__captured.adapters[0].adapter
  const picker = async () => (await adapter.listModels('our-free-model')).map(row => row.id)
  assert.deepEqual(await picker(), [])
  assert.equal(scheduled.size, 1)

  const [[timer, run]] = scheduled
  clearTimeout(timer)
  await run()
  assert.equal(upstream.requests.filter(request => request.body.model === model).length, 1)
  assert.deepEqual(await picker(), [model])
  const summary = await call('GET', '/summary')
  const verified = summary.json.catalog.find(row => row.id === model)
  assert.equal(verified.availability, 'available')
  assert.equal(verified.availabilitySource, 'probe')
  assert.equal(scheduled.size, 1, 'a completed round schedules the next one')
  assert.equal((await call('POST', '/settings', { availabilityCheckMinutes: 0 })).status, 200)
  assert.equal(scheduled.size, 0, 'disabling the timer clears its next run')
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'))
  assert.equal(saved.availabilityCheckMinutes, 0)
  assert.equal(saved.probeIntervalMinutes, 11)
  assert.equal(saved.onlyAvailableFreeModels, true)
  console.log('ok  released settings UI, live settings API, schedule, local inference, and picker readback')
} finally {
  for (const dispose of ctx.__disposers.reverse()) dispose()
  globalThis.setTimeout = nativeSetTimeout
  globalThis.clearTimeout = nativeClearTimeout
  await upstream.close()
  fs.rmSync(home, { recursive: true, force: true })
}
