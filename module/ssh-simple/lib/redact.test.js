'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { utils } = require('ssh2')
const { scrub } = require('./redact')

const key = utils.generateKeyPairSync('ed25519').private

test('a whole PEM/OpenSSH key block is removed', () => {
	const out = scrub(`config: {"privateKey":"${key}"}`)
	assert.ok(!out.includes('PRIVATE KEY'))
	assert.match(out, /<key removed>/)
})

test('a JSON-escaped key (\\n instead of newlines) is removed via the known secret', () => {
	const escaped = JSON.stringify({ privateKey: key })
	const body = key.split('\n').find((l) => l.length >= 16 && !l.startsWith('-----'))
	const out = scrub(escaped.replace(/-----BEGIN/g, 'BEGIN'), [key])
	assert.ok(!out.includes(body))
})

test('a single key line quoted alone is removed via the known secret', () => {
	const body = key.split('\n').find((l) => l.length >= 16 && !l.startsWith('-----'))
	assert.equal(scrub(`oops ${body} end`, [key]), 'oops <key removed> end')
})

test('ordinary text is unchanged', () => {
	assert.equal(scrub('dsg@dsg.lan:22 not reachable: getaddrinfo ENOTFOUND dsg.lan', [key]), 'dsg@dsg.lan:22 not reachable: getaddrinfo ENOTFOUND dsg.lan')
})
