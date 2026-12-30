'use strict'

const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { startFake, until } = require('./testing/fake-streamer')

/**
 * Load index.js with the Companion SDK's runtime pieces replaced: the real
 * InstanceBase needs an IPC channel to a running Companion. The enums,
 * regexes and combineRgb are the real ones from @companion-module/base.
 */
function loadModule() {
	const real = require('@companion-module/base')
	const basePath = require.resolve('@companion-module/base')
	const captured = {}
	class InstanceBase {
		constructor() {
			this.logs = []
			this.statuses = []
			this.variables = {}
			this.checks = 0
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
		setFeedbackDefinitions(defs) {
			this.feedbacks = defs
		}
		setVariableDefinitions(defs) {
			this.variableDefs = defs
		}
		setVariableValues(values) {
			Object.assign(this.variables, values)
		}
		checkFeedbacks() {
			this.checks++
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

const { StreamerInstance, captured, InstanceStatus } = loadModule()
const vars = { 'custom:len': '1500' }
const ctx = { parseVariablesInString: async (s) => s.replace(/\$\(([^)]+)\)/g, (_, n) => vars[n] ?? '$NA') }

let fake
let inst
beforeEach(async () => {
	fake = await startFake()
	inst = new StreamerInstance()
	inst.linkOptions = { connectTimeoutMs: 300, silenceMs: 200, resultTimeoutMs: 100, firstRetryMs: 20, maxRetryMs: 80 }
})
afterEach(async () => {
	await inst.destroy()
	await fake.stop()
	assert.deepEqual(fake.problems, [])
})

async function connect() {
	await inst.init({ host: '127.0.0.1', port: fake.port })
	await until(() => inst.state)
}
const press = (id, options = {}) => inst.actions[id].callback({ options }, ctx)
const fb = (id, options = {}) => inst.feedbacks[id].callback({ options }, ctx)
const logged = (level, part) => inst.logs.filter(([l, m]) => l === level && m.includes(part)).length
const lastStatus = () => inst.statuses.at(-1)[0]

test('the entrypoint is registered with no upgrade scripts', () => {
	assert.equal(captured.cls, StreamerInstance)
	assert.deepEqual(captured.upgrades, [])
})

test('says exactly the name that may touch PRO', async () => {
	await connect()
	assert.equal(lastStatus(), InstanceStatus.Ok)
	assert.equal(logged('info', 'Connected to streamer 0.15.1 on stream-test'), 1)
	await press('program', { source: 'pro', kind: 'cut' })
	assert.deepEqual(fake.hellos, ['companion'])
	assert.equal(inst.variables.program, 'pro')
	assert.equal(logged('error', ''), 0)
})

test('every action sends its command as the API wants it', async () => {
	await connect()
	await press('preview', { source: 'pro' })
	await press('take', { kind: 'cut', durationMs: '900' })
	await press('take', { kind: 'fade', durationMs: '$(custom:len)' })
	fake.change({ transition: { active: false } })
	await press('program', { source: 'pro', kind: 'fade', durationMs: '' })
	await press('broadcast', { on: 'on' })
	await press('broadcast', { on: 'toggle' })
	await press('broadcast', { on: 'toggle' })
	await press('broadcast', { on: 'off' })
	await press('recording', { on: 'toggle' })
	await press('recording', { on: 'toggle' })
	assert.deepEqual(fake.commands, [
		['preview', { source: 'pro' }],
		['take', { kind: 'cut' }],
		['take', { kind: 'fade', durationMs: 1500 }],
		['program', { source: 'pro', kind: 'fade' }],
		['broadcast', { on: true }],
		['broadcast', { on: false }],
		['broadcast', { on: true }],
		['broadcast', { on: false }],
		['recording', { on: true }],
		['recording', { on: false }],
	])
	assert.equal(logged('error', ''), 0)
})

test('a length that is no number sends nothing', async () => {
	await connect()
	await press('take', { kind: 'fade', durationMs: '$(custom:missing)' })
	await press('program', { source: 'pro', kind: 'fade', durationMs: '-5' })
	assert.deepEqual(fake.commands, [])
	assert.equal(logged('error', 'nothing sent'), 2)
})

test('what is on the air and in the preview follows the pushed changes', async () => {
	await connect()
	assert.equal(fb('on_program', { source: 'pre' }), true)
	assert.equal(fb('in_preview', { source: 'post' }), true)
	assert.equal(fb('transition'), false)
	const before = inst.checks
	await press('program', { source: 'pro', kind: 'fade', durationMs: '' })
	assert.ok(inst.checks > before)
	assert.equal(fb('on_program', { source: 'pre' }), false)
	assert.equal(fb('on_program', { source: 'pro' }), true)
	assert.equal(fb('in_preview', { source: 'pre' }), true)
	assert.equal(fb('transition'), true)
	assert.equal(fb('no_signal', { source: 'pro' }), false)
	assert.equal(fb('no_signal', { source: 'post' }), true)
	assert.equal(fb('no_signal', { source: 'other' }), false)
	fake.change({ alerts: [{ code: 'no_sound', text: 'Zo strihu nejde zvuk' }, { code: 'disk_low', text: 'Disk' }] })
	await until(() => inst.variables.alert === 'Zo strihu nejde zvuk')
	assert.equal(fb('alert'), true)
})

test('an outage of the broadcast is no end of it', async () => {
	await connect()
	const broadcast = async (on, state) => {
		fake.change({ broadcast: { on, state } })
		await until(() => inst.variables.broadcast_state === state)
		return [fb('broadcast_on'), fb('broadcast_live'), fb('broadcast_down'), inst.variables.broadcast]
	}
	assert.deepEqual(await broadcast(true, 'connecting'), [true, false, true, 'yes'])
	assert.deepEqual(await broadcast(true, 'live'), [true, true, false, 'yes'])
	assert.deepEqual(await broadcast(true, 'retrying'), [true, false, true, 'yes'])
	assert.deepEqual(await broadcast(false, 'off'), [false, false, false, 'no'])
})

test('red means written, orange only asked for, and a toggle ends both', async () => {
	await connect()
	for (const state of ['starting', 'failed']) {
		fake.change({ recording: { on: true, state, fitsHours: 5 } })
		await until(() => inst.variables.recording_state === state)
		assert.deepEqual([fb('recording'), fb('recording_waiting'), inst.variables.recording, inst.variables.recording_time], [false, true, 'no', ''])
	}
	await press('recording', { on: 'toggle' })
	assert.deepEqual(fake.commands, [['recording', { on: false }]])
	assert.deepEqual([fb('recording'), fb('recording_waiting')], [false, false])
	await press('recording', { on: 'on' })
	assert.deepEqual([fb('recording'), fb('recording_waiting')], [true, false])
	inst.variables.recording_time = 'old'
	await until(() => /^0:01:0\d$/.test(inst.variables.recording_time))
})

test('room on the disk; not known is no full disk', async () => {
	await connect()
	assert.equal(inst.variables.fits_hours, 15)
	assert.equal(fb('fits_below', { hours: 15 }), false)
	assert.equal(fb('fits_below', { hours: 16 }), true)
	fake.change({ recording: { on: false, state: 'off' } })
	await until(() => inst.variables.fits_hours === '')
	assert.equal(fb('fits_below', { hours: 16 }), false)
})

test('a refused command and a warning are said in the log', async () => {
	await connect()
	await press('program', { source: 'post', kind: 'fade', durationMs: '' })
	assert.equal(logged('warn', 'no_signal'), 1)
	await press('program', { source: 'pre', kind: 'fade', durationMs: '' })
	assert.equal(logged('error', 'refused [transition_active]: a fade is running'), 1)
})

test('while OBS has the computer: everything dark, quiet presses, back by itself', async () => {
	const port = fake.port
	await fake.stop()
	await inst.init({ host: '127.0.0.1', port })
	await until(() => logged('warn', 'streamer not reachable: ') === 1)
	const { failures } = inst.link
	await until(() => inst.link.failures > failures + 2)
	assert.equal(logged('warn', ''), 1)
	assert.equal(lastStatus(), InstanceStatus.ConnectionFailure)
	await press('program', { source: 'pre', kind: 'cut' })
	assert.equal(logged('debug', 'not sent'), 1)
	assert.equal(fb('connected'), false)

	fake = await startFake(port)
	await until(() => inst.state)
	assert.equal(lastStatus(), InstanceStatus.Ok)
	assert.equal(fb('connected'), true)
	assert.deepEqual(fake.commands, [])
	fake.change({ broadcast: { on: true, state: 'live' }, recording: { on: true, state: 'writing', fitsHours: 1 } })
	await until(() => fb('broadcast_on'))

	fake.cutOff()
	await until(() => !inst.state)
	const off = { on_program: { source: 'pre' }, in_preview: { source: 'post' }, transition: {}, no_signal: { source: 'post' }, broadcast_on: {}, broadcast_live: {}, broadcast_down: {}, recording: {}, recording_waiting: {}, fits_below: { hours: 8 }, alert: {}, connected: {} }
	assert.deepEqual(Object.keys(off).sort(), Object.keys(inst.feedbacks).sort())
	for (const [id, options] of Object.entries(off)) assert.equal(fb(id, options), false, id)
	assert.equal(inst.variables.connected, 'no')
	assert.equal(inst.variables.program, '')
	await press('take', { kind: 'cut' })
	assert.equal(logged('warn', 'not sent'), 1)
})

test('without a host it says so and does not connect', async () => {
	await inst.init({ host: ' ' })
	assert.equal(lastStatus(), InstanceStatus.BadConfig)
	assert.equal(inst.link, null)
})

test('every defined variable gets a value, connected or not', async () => {
	const { VARIABLES, variables } = require('./lib/state')
	const names = VARIABLES.map((v) => v.variableId).sort()
	assert.deepEqual(Object.keys(variables(null, 0)).sort(), names)
	assert.deepEqual(Object.keys(variables(fake.state, 0)).sort(), names)
})
