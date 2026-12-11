import test from 'node:test'
import assert from 'node:assert/strict'
import { referencedCredentials, resolveTemplates } from '../lib/credentials.js'
import { resolveBotSecret } from '../lib/index.js'

const service = (table) => ({ resolve: async (ref) => (ref in table ? { value: table[ref] } : undefined) })
const spec = { key: 'cli_a', appId: 'cli_a', appSecret: '${credential:FEISHU_APP_SECRET}' }

test('appSecret template resolves via credentials service', async () => {
  assert.equal(await resolveBotSecret(spec, service({ FEISHU_APP_SECRET: 's3cret' })), 's3cret')
})

test('embedded template resolves', async () => {
  assert.equal(await resolveTemplates('a-${credential:X}-b', service({ X: '1' }), 'w'), 'a-1-b')
})

test('missing credential rejects naming the ref', async () => {
  await assert.rejects(resolveBotSecret(spec, service({})), /FEISHU_APP_SECRET/)
})

test('missing credentials service rejects naming the ref', async () => {
  await assert.rejects(resolveBotSecret(spec, undefined), /FEISHU_APP_SECRET/)
})

test('literal appSecret still works without a credentials service', async () => {
  assert.equal(await resolveBotSecret({ ...spec, appSecret: 'plain' }, undefined), 'plain')
})

test('referencedCredentials lists unique names', () => {
  assert.deepEqual(referencedCredentials('${credential:A}${credential:A}${credential:B}'), ['A', 'B'])
  assert.deepEqual(referencedCredentials('plain'), [])
})
