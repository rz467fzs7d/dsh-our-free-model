import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { computeMembership, createModelRuntime, createRuntimeStores } from '../src/core/runtime.js'
import { CODE, UpstreamError } from '../src/http.js'
import { modelAvailability } from '../src/model-test.js'

const free = { id: 'deepseek-v4.1-flash-free' }
const otherFree = { id: 'mimo-v2.6-flash-free' }
const kilo = { id: 'fixture/kilo:free', channel: 'kilo' }
const kiloExtension = { id: 'fixture/kilo-extension:free', channel: 'extension', extensionId: 'kilo-free' }
const otherExtension = { id: 'fixture/other-extension', channel: 'extension', extensionId: 'unknown-provider' }
const eac = { id: 'fixture/eac', channel: 'eac' }
const catalog = [free, otherFree, kilo, kiloExtension, otherExtension, eac]
const selected = (snapshot, settings) => Object.values(computeMembership(catalog, snapshot, settings)).flat()
const options = { onlyAvailableFreeModels: true }
const available = { state: 'available', at: 100 }
const results = { [free.id]: available, [kilo.id]: available }

assert.deepEqual(selected({}, {}), catalog.map(model => model.id), 'existing profiles still show untested models')
assert.deepEqual(selected({}, options), [otherExtension.id, eac.id], 'untested free models are hidden while other channels keep their own policy')
assert.deepEqual(selected({ manualResults: results }, options), [free.id, kilo.id, otherExtension.id, eac.id])
assert.deepEqual(selected({ manualResults: results, lane: { state: 'quota', at: 200 } }, options), [kilo.id, otherExtension.id, eac.id], 'shared quota removes even previously verified anonymous models')
assert.deepEqual(selected({ manualResults: { ...results, [free.id]: { ...available, stale: true } } }, options), [kilo.id, otherExtension.id, eac.id], 'proof from another exit is stale')
assert.deepEqual(selected({ results: { [free.id]: available } }, options), [otherExtension.id, eac.id], 'reachability alone cannot certify a model')
const lateSample = { startedAt: 100, at: 300, state: 'available' }
const newerFailure = { startedAt: 200, at: 250, state: 'unknown', detail: 'server error' }
assert.deepEqual(selected({ manualResults: { [free.id]: lateSample }, turnResults: { [free.id]: newerFailure } }, options), [otherExtension.id, eac.id], 'an older test finishing late cannot undo a newer failure')
assert.deepEqual(selected({ turnResults: { [kiloExtension.id]: { ...lateSample, stale: true } } }, options), [otherExtension.id, eac.id], 'a real turn on an old exit cannot certify a model')

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-free-availability-'))
const stores = createRuntimeStores({ dataDir: directory })
stores.settings.update({ combos: [] })
stores.catalogStore.update({ entries: [free.id, otherFree.id], kiloRows: [kilo] })
const runtime = createModelRuntime({
  ...stores, waitForAvailabilityCheck: async () => {},
  logger: { warn() {} },
})
const calls = []
const allow = new Map()
try {
  runtime.adapter.stream = async function* (_options, entry) {
    calls.push(entry.id)
    const failure = allow.get(entry.id)
    if (failure) throw new UpstreamError(failure, failure)
    yield { type: 'text-delta', text: 'OK' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  await runtime.checkFreeModelAvailability()
  assert.deepEqual(calls, [], 'zero interval disables background requests')
  stores.settings.update({ availabilityCheckMinutes: 15, ...options })
  await Promise.all([runtime.checkFreeModelAvailability(), runtime.checkFreeModelAvailability()])
  assert.deepEqual(calls, [free.id, otherFree.id, kilo.id], 'checks every eligible model, without duplicating the round')
  const shown = () => Object.values(runtime.state().membership).flat()
  assert.deepEqual(shown(), calls, 'successful checks feed picker membership')
  assert.equal(modelAvailability(free.id, stores.availability.get()).availabilitySource, 'probe')

  calls.length = 0
  allow.set(free.id, CODE.quota)
  await runtime.checkFreeModelAvailability()
  assert.deepEqual(calls, [free.id, kilo.id], 'a quota failure stops only the affected free channel')
  assert.equal(modelAvailability(free.id, stores.availability.get()).availability, 'throttled')
  assert.deepEqual(shown(), [kilo.id], 'known anonymous lane outage hides the whole anonymous group')

  calls.length = 0
  await runtime.checkFreeModelAvailability()
  assert.deepEqual(calls, [kilo.id], 'later rounds respect the shared breaker')
  stores.availability.edit(snapshot => ({ ...snapshot, lane: { state: 'quota', at: 1, retryAt: 2 } }))
  calls.length = 0
  allow.clear()
  await runtime.checkFreeModelAvailability()
  assert.deepEqual(calls, [free.id, otherFree.id, kilo.id], 'all anonymous models are eligible again after the breaker')
  assert.deepEqual(shown(), calls, 'recovery restores them to the picker')
  console.log('ok  independent free checks, per-channel quota backoff, strict picker, and recovery')
} finally {
  runtime.dispose()
  stores.dispose()
  fs.rmSync(directory, { recursive: true, force: true })
}
