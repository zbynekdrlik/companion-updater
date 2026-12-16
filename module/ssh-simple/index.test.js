'use strict'

const { test, describe, before, after, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { newKeyPair, startSshServer, stopSshServer, freePort } = require('./testing/ssh-server')

/**
 * Load index.js with the Companion SDK's runtime pieces replaced: the real
 * InstanceBase needs an IPC channel to a running Companion. Enums and regexes
 * are the real ones from @companion-module/base.
 */
function loadModule() {
	const real = require('@companion-module/base')
	const basePath = require.resolve('@companion-module/base')
	const captured = {}
	class InstanceBase {
		constructor() {
			this.logs = []
			this.statuses = []
		}
		log(level, message) {
			this.logs.push([level, message])
		}
		updateStatus(status, message) {
			this.statuses.push([status, message])
		}
		setActionDefinitions(defs) {
			this.actions = defs
		}
	}
	const saved = require.cache[basePath]
	require.cache[basePath] = {
		id: basePath,
		filename: basePath,
		loaded: true,
		exports: { ...real, InstanceBase, runEntrypoint: (cls, upgrades) => Object.assign(captured, { cls, upgrades }) },
	}
	delete require.cache[require.resolve('./index.js')]
	try {
		return { ...require('./index.js'), captured, InstanceStatus: real.InstanceStatus }
	} finally {
		require.cache[basePath] = saved
	}
}

const mod = loadModule()
const { InstanceStatus } = mod
const context = { parseVariablesInString: async (s) => s }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-simple-'))
const pair = newKeyPair()
const keyPath = path.join(tmp, 'id_ed25519')
fs.writeFileSync(keyPath, pair.private, { mode: 0o600 })
const otherPair = newKeyPair()
const otherKeyPath = path.join(tmp, 'other_ed25519')
fs.writeFileSync(otherKeyPath, otherPair.private, { mode: 0o600 })

/** Every body line of the private key: none of them may appear in any log line. */
const keyLines = pair.private
	.split('\n')
	.map((l) => l.trim())
	.filter((l) => l.length >= 16 && !l.startsWith('-----'))
const otherKeyLines = otherPair.private
	.split('\n')
	.map((l) => l.trim())
	.filter((l) => l.length >= 16 && !l.startsWith('-----'))

function assertNoKeyInLogs(instance) {
	const all = instance.logs.map(([, m]) => m).join('\n') + '\n' + instance.statuses.map(([, m]) => m ?? '').join('\n')
	assert.ok(!/PRIVATE KEY/.test(all), 'a key header reached the log')
	for (const line of [...keyLines, ...otherKeyLines]) assert.ok(!all.includes(line), 'a key line reached the log')
}

async function until(check, what, ms = 5000) {
	const end = Date.now() + ms
	while (Date.now() < end) {
		if (check()) return
		await new Promise((r) => setTimeout(r, 20))
	}
	assert.fail(`timed out waiting for ${what}`)
}

const status = (i) => i.statuses.at(-1)?.[0]
const lines = (i, re) => i.logs.filter(([, m]) => re.test(m))

let server
const instances = []
function newInstance() {
	const i = new mod.SshSimpleInstance({})
	instances.push(i)
	return i
}
const config = (over = {}) => ({ host: '127.0.0.1', port: server.port, username: 'tester', keyPath, keepaliveInterval: 0, readyTimeout: 5000, ...over })

before(async () => {
	server = await startSshServer({ clientPublicKey: pair.public })
})
after(async () => {
	await stopSshServer(server)
	fs.rmSync(tmp, { recursive: true, force: true })
})
afterEach(async () => {
	while (instances.length) await instances.pop().destroy()
	server.exitCode = 0
	server.stderr = ''
})

describe('ssh-simple', () => {
	test('registers the instance class with Companion', () => {
		assert.equal(mod.captured.cls, mod.SshSimpleInstance)
		assert.deepEqual(mod.captured.upgrades, [])
	})

	test('connects with the key: status Ok, logs "Connected to" (the deploy check shape)', async () => {
		const i = newInstance()
		await i.init(config())
		await until(() => status(i) === InstanceStatus.Ok, 'Ok')
		assert.equal(lines(i, /^Connected to tester@127\.0\.0\.1:\d+$/).length, 1)
		assertNoKeyInLogs(i)
	})

	test('runs a command over the connection and logs exit code 0 as done', async () => {
		const i = newInstance()
		await i.init(config())
		await until(() => status(i) === InstanceStatus.Ok, 'Ok')
		await i.actions.exec.callback({ options: { cmd: 'shutdown /s /t 0 /f' } }, context)
		assert.deepEqual(server.commands.slice(-1), ['shutdown /s /t 0 /f'])
		assert.equal(lines(i, /Command "shutdown \/s \/t 0 \/f" on tester@127\.0\.0\.1:\d+: done$/).length, 1)
	})

	test('a failing command logs its exit code and stderr as an error', async () => {
		server.exitCode = 3
		server.stderr = 'not allowed'
		const i = newInstance()
		await i.init(config())
		await until(() => status(i) === InstanceStatus.Ok, 'Ok')
		await i.actions.exec.callback({ options: { cmd: 'false' } }, context)
		const err = lines(i, /exit code 3; stderr: not allowed/)
		assert.equal(err.length, 1)
		assert.equal(err[0][0], 'error')
	})

	test('a press while not connected sends nothing and says why', async () => {
		const i = newInstance()
		await i.init(config({ port: await freePort() }))
		const before = server.commands.length
		await i.actions.exec.callback({ options: { cmd: 'echo x' } }, context)
		assert.equal(server.commands.length, before)
		assert.equal(lines(i, /: not sent, not connected$/).length, 1)
	})

	test('an empty command is not sent', async () => {
		const i = newInstance()
		await i.init(config())
		await until(() => status(i) === InstanceStatus.Ok, 'Ok')
		const before = server.commands.length
		await i.actions.exec.callback({ options: { cmd: '  ' } }, context)
		assert.equal(server.commands.length, before)
		assert.equal(lines(i, /empty, nothing sent/).length, 1)
	})

	test('unresolvable host (the DSG-off case): failure logged ONCE, key never in the log, retries keep going', async () => {
		const i = newInstance()
		await i.init(config({ host: 'no-such-host.invalid' }))
		await until(() => status(i) === InstanceStatus.ConnectionFailure, 'ConnectionFailure')
		// the first retry comes after 1 s, the second after 2 s more
		await new Promise((r) => setTimeout(r, 3500))
		const warn = lines(i, /^tester@no-such-host\.invalid:\d+ not reachable: .*(ENOTFOUND|EAI_AGAIN)/)
		assert.equal(warn.length, 1, 'the same failure must be logged once, not on every retry')
		const attempts = i.statuses.filter(([s]) => s === InstanceStatus.Connecting).length
		assert.ok(attempts >= 3, `expected >= 3 connection attempts, saw ${attempts}`)
		assertNoKeyInLogs(i)
	})

	test('refused port: failure logged without the key', async () => {
		const i = newInstance()
		await i.init(config({ port: await freePort() }))
		await until(() => status(i) === InstanceStatus.ConnectionFailure, 'ConnectionFailure')
		assert.equal(lines(i, /not reachable: .*ECONNREFUSED/).length, 1)
		assertNoKeyInLogs(i)
	})

	test('a key the server does not accept: authentication failed, key never in the log', async () => {
		const i = newInstance()
		await i.init(config({ keyPath: otherKeyPath }))
		await until(() => status(i) === InstanceStatus.ConnectionFailure, 'ConnectionFailure')
		assert.equal(lines(i, /not reachable: authentication failed \(key not accepted\)/).length, 1)
		assertNoKeyInLogs(i)
	})

	test('missing key file: BadConfig with the path and error code only', async () => {
		const i = newInstance()
		await i.init(config({ keyPath: path.join(tmp, 'missing') }))
		assert.equal(status(i), InstanceStatus.BadConfig)
		assert.equal(lines(i, /key file .*missing not readable \(ENOENT\)/).length, 1)
	})

	test('a file that is not a key: BadConfig, its content never in the log', async () => {
		const bad = path.join(tmp, 'bad_key')
		const secretish = 'SECRET-CONTENT-THAT-IS-NOT-A-KEY-0123456789'
		fs.writeFileSync(bad, `-----BEGIN OPENSSH PRIVATE KEY-----\n${secretish}\n-----END OPENSSH PRIVATE KEY-----\n`)
		const i = newInstance()
		await i.init(config({ keyPath: bad }))
		assert.equal(status(i), InstanceStatus.BadConfig)
		const all = i.logs.map(([, m]) => m).join('\n') + i.statuses.map(([, m]) => m ?? '').join('\n')
		assert.ok(!all.includes(secretish), 'key file content reached the log')
	})

	test('missing host / user / key path: BadConfig, nothing attempted', async () => {
		const i = newInstance()
		await i.init({ host: '', port: 22, username: '', keyPath: '' })
		assert.equal(status(i), InstanceStatus.BadConfig)
		assert.ok(!i.statuses.some(([s]) => s === InstanceStatus.Connecting))
	})

	test('server drops the connection: reconnects by itself and is Ok again', async () => {
		const i = newInstance()
		await i.init(config())
		await until(() => status(i) === InstanceStatus.Ok, 'Ok')
		const before = server.connections
		server.dropClients()
		await until(() => server.connections > before && status(i) === InstanceStatus.Ok, 'reconnect')
		assert.equal(lines(i, /^Connected to /).length, 2)
	})

	test('destroy stops all retries', async () => {
		const i = newInstance()
		await i.init(config({ host: 'no-such-host.invalid' }))
		await until(() => status(i) === InstanceStatus.ConnectionFailure, 'ConnectionFailure')
		await i.destroy()
		const n = i.statuses.length
		await new Promise((r) => setTimeout(r, 2500))
		assert.equal(i.statuses.length, n)
	})

	test('configUpdated reconnects with the new settings', async () => {
		const i = newInstance()
		await i.init(config({ port: await freePort() }))
		await until(() => status(i) === InstanceStatus.ConnectionFailure, 'ConnectionFailure')
		await i.configUpdated(config())
		await until(() => status(i) === InstanceStatus.Ok, 'Ok')
	})
})
