import assert from 'node:assert/strict'
import test from 'node:test'
import { createFeed } from '../lib/feed.js'

test('panels share a probe; an unsubscribed panel gets no late data', async () => {
  const { promise, resolve } = Promise.withResolvers()
  let probes = 0
  const feed = createFeed(() => {
    probes++
    return promise
  })
  const values = []
  const off = feed.subscribe(() => 'status', value => values.push(value))
  feed.subscribe(() => 'strip', value => values.push(value))
  assert.equal(probes, 1)
  off()
  resolve()
  await promise
  feed.dispose()
  assert.deepEqual(values, ['status', 'strip', 'strip'])
})

test('a transient probe failure does not break polling or disposal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let attempts = 0
  const feed = createFeed(async () => {
    if (++attempts === 1) throw new Error('temporary')
  })
  const values = []
  const off = feed.subscribe(() => attempts, value => values.push(value), 100)
  await Promise.resolve()
  t.mock.timers.tick(100)
  await Promise.resolve()
  off()
  t.mock.timers.tick(1000)
  assert.deepEqual(values, [0, 1, 2])
  assert.equal(attempts, 2)
})
