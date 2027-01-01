import test from 'node:test'
import assert from 'node:assert/strict'
import { creationOptions, credentialJSON, fromBase64url, passkeyProblem, passkeysSupported, requestOptions, toBase64url } from '../src/passkey.ts'

const bytes = (...b) => new Uint8Array(b).buffer

test('base64url goes both ways, without padding', () => {
  for (let n = 0; n < 40; n++) {
    const some = Uint8Array.from({ length: n }, (_, i) => (i * 97 + n * 31) % 256), text = toBase64url(some)
    assert.doesNotMatch(text, /[+/=]/)
    assert.deepEqual(fromBase64url(text), some)
  }
  assert.equal(toBase64url(bytes(0xfb, 0xff, 0xfe)), '-__-')
})

test('what the server asks becomes what the browser takes', () => {
  const made = creationOptions({ rp: { id: 'stock.example' }, challenge: 'AQID', user: { id: 'BAU', name: 'wang' }, excludeCredentials: [{ type: 'public-key', id: 'Bgc' }] })
  assert.deepEqual([...made.challenge], [1, 2, 3])
  assert.deepEqual([[...made.user.id], made.user.name, made.rp.id], [[4, 5], 'wang', 'stock.example'])
  assert.deepEqual(made.excludeCredentials.map(c => [c.type, [...c.id]]), [['public-key', [6, 7]]])
  // Nothing to leave out, and nobody named: the lists are there and empty.
  assert.deepEqual(creationOptions({ challenge: 'AQID', user: { id: 'BAU' } }).excludeCredentials, [])
  assert.deepEqual(requestOptions({ challenge: 'AQID', rpId: 'stock.example' }).allowCredentials, [])
})

test('what the browser answers becomes what the server reads', () => {
  const made = credentialJSON({ rawId: bytes(1, 2), type: 'public-key', authenticatorAttachment: 'platform', response: { clientDataJSON: bytes(3), attestationObject: bytes(4), getTransports: () => ['internal', 'hybrid'] } })
  assert.deepEqual(made, { id: 'AQI', rawId: 'AQI', type: 'public-key', clientExtensionResults: {}, authenticatorAttachment: 'platform', response: { clientDataJSON: 'Aw', attestationObject: 'BA', transports: ['internal', 'hybrid'] } })
  const signed = credentialJSON({ rawId: bytes(1, 2), type: 'public-key', authenticatorAttachment: null, response: { clientDataJSON: bytes(3), authenticatorData: bytes(4), signature: bytes(5), userHandle: bytes(6) } })
  assert.deepEqual(signed, { id: 'AQI', rawId: 'AQI', type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: 'Aw', authenticatorData: 'BA', signature: 'BQ', userHandle: 'Bg' } })
  assert.equal('userHandle' in credentialJSON({ rawId: bytes(1), type: 'public-key', response: { clientDataJSON: bytes(3), authenticatorData: bytes(4), signature: bytes(5), userHandle: null } }).response, false)
})

test('the browser\'s refusals are said in the site\'s words', () => {
  const said = (name, adding) => passkeyProblem(Object.assign(new Error('The operation either timed out'), { name }), adding)
  assert.equal(said('AbortError'), '')
  assert.match(said('NotAllowedError'), /沒有完成驗證/)
  assert.match(said('NotAllowedError', true), /沒有建立通行密鑰/)
  assert.match(said('InvalidStateError', true), /已經有暮盤的通行密鑰/)
  for (const name of ['NotAllowedError', 'InvalidStateError', 'SecurityError', 'NotSupportedError', 'ConstraintError']) for (const adding of [false, true]) assert.doesNotMatch(said(name, adding), /[a-z]{4}/i)
})

test('only a secure page of a browser that has them', () => {
  const all = { isSecureContext: true, PublicKeyCredential: {}, navigator: { credentials: {} } }
  assert.equal(passkeysSupported(all), true)
  for (const lack of [{ isSecureContext: false }, { PublicKeyCredential: undefined }, { navigator: {} }]) assert.equal(passkeysSupported({ ...all, ...lack }), false)
})
