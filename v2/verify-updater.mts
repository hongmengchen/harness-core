// Tauri signs the installer and the trusted comment separately. Check both
// with Node's Ed25519 implementation before publishing a Windows update.
import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'

function document(encoded: string, lines: number) {
  const fields = Buffer.from(encoded.trim(), 'base64').toString('utf8').trimEnd().split(/\r?\n/)
  assert.equal(fields.length, lines, 'Invalid updater document')
  assert(fields[0].startsWith('untrusted comment: '), 'Missing updater header')
  return fields
}

export function verifyUpdate(bytes: Buffer, pubkey: string, signature: string, version: string) {
  const publicBytes = Buffer.from(document(pubkey, 2)[1], 'base64')
  const [, body, comment, seal] = document(signature, 4)
  const signed = Buffer.from(body, 'base64')
  assert.equal(publicBytes.length, 42, 'Invalid updater public key')
  assert.equal(signed.length, 74, 'Invalid updater signature')
  assert.equal(publicBytes.subarray(0, 2).toString(), 'Ed', 'Unexpected updater public key type')
  assert.equal(signed.subarray(0, 2).toString(), 'ED', 'Expected a prehashed Tauri signature')
  assert(publicBytes.subarray(2, 10).equals(signed.subarray(2, 10)), 'Wrong updater key')
  const key = createPublicKey({
    format: 'jwk',
    key: { kty: 'OKP', crv: 'Ed25519', x: publicBytes.subarray(10).toString('base64url') },
  })
  const payloadSignature = signed.subarray(10)
  const digest = createHash('blake2b512').update(bytes).digest()
  assert(verify(null, digest, key, payloadSignature), 'Invalid installer signature')
  const prefix = 'trusted comment: '
  assert(comment.startsWith(prefix), 'Missing updater comment')
  const trusted = Buffer.from(comment.slice(prefix.length))
  assert(verify(null, Buffer.concat([payloadSignature, trusted]), key, Buffer.from(seal, 'base64')),
    'Invalid updater comment signature')
  const versions = trusted.toString().split('\t').filter(field => field.startsWith('version:'))
  assert.deepEqual(versions, ['version:' + version], 'Signed version does not match updater manifest')
}
