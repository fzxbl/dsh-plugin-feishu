import test from 'node:test'
import assert from 'node:assert/strict'
import { referencedCredentials, resolveTemplates } from '../lib/credentials.js'
import { resolveBotSecret } from '../lib/index.js'

const service = (table) => ({ resolve: async (ref) => (ref in table ? { value: table[ref] } : undefined) })
const spec = { key: 'cli_a', appId: 'cli_a', appSecret: '${credential:FEISHU_APP_SECRET}' }

test('appSecret template resolves via credentials service', async () => {
  const statuses = new Map()
  const secret = await resolveBotSecret(spec, service({ FEISHU_APP_SECRET: 's3cret' }), { statuses, label: 'bot' })
  assert.equal(secret, 's3cret')
  assert.equal(statuses.size, 0)
})

test('embedded template resolves', async () => {
  assert.equal(await resolveTemplates('a-${credential:X}-b', service({ X: '1' }), 'w'), 'a-1-b')
})

test('missing credential sets bot error naming the ref', async () => {
  const statuses = new Map()
  const secret = await resolveBotSecret(spec, service({}), { statuses, label: 'bot' })
  assert.equal(secret, undefined)
  const status = statuses.get('cli_a')
  assert.equal(status.state, 'error')
  assert.match(status.error, /FEISHU_APP_SECRET/)
})

test('missing credentials service sets bot error naming the ref', async () => {
  const statuses = new Map()
  const secret = await resolveBotSecret(spec, undefined, { statuses, label: 'bot' })
  assert.equal(secret, undefined)
  assert.equal(statuses.get('cli_a').state, 'error')
  assert.match(statuses.get('cli_a').error, /FEISHU_APP_SECRET/)
})

test('literal appSecret still works without a credentials service', async () => {
  const statuses = new Map()
  const secret = await resolveBotSecret({ ...spec, appSecret: 'plain' }, undefined, { statuses, label: 'bot' })
  assert.equal(secret, 'plain')
  assert.equal(statuses.size, 0)
})

test('referencedCredentials lists unique names', () => {
  assert.deepEqual(referencedCredentials('${credential:A}${credential:A}${credential:B}'), ['A', 'B'])
  assert.deepEqual(referencedCredentials('plain'), [])
})
