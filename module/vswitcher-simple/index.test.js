'use strict'

const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { startFake, until } = require('./testing/fake-vswitcher')
const { startProxy } = require('./testing/stalling-proxy')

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
		setPresetDefinitions(defs) {
			this.presets = defs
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

const { VswitcherInstance, captured, InstanceStatus } = loadModule()
const vars = { 'custom:len': '1500' }
const ctx = { parseVariablesInString: async (s) => s.replace(/\$\(([^)]+)\)/g, (_, n) => vars[n] ?? '$NA') }

let fake
let inst
beforeEach(async () => {
	fake = await startFake()
	inst = new VswitcherInstance()
	inst.label = 'vswitcher'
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
	assert.equal(captured.cls, VswitcherInstance)
	assert.deepEqual(captured.upgrades, [])
})

test('connects, says its name and publishes the state', async () => {
	await connect()
	assert.equal(lastStatus(), InstanceStatus.Ok)
	assert.equal(logged('info', 'Connected to vswitcher 0.1.0 on strih-test'), 1)
	await until(() => fake.hellos.length)
	assert.match(fake.hellos[0], /^companion .+ \(vswitcher\)$/)
	assert.equal(inst.variables.program, 'cam1')
	assert.equal(inst.variables.preview_name, 'Cam 2')
	assert.equal(inst.variables.connected, 'yes')
})

test('every action sends its command as the API wants it', async () => {
	await connect()
	await press('preview', { source: 'Cam 3' })
	await press('take', { kind: 'cut', durationMs: '900' })
	await press('take', { kind: 'fade', durationMs: '$(custom:len)' })
	await press('take', { kind: 'fade', durationMs: '' })
	await press('program', { source: 'cam2', kind: 'fade', durationMs: '700' })
	await press('cg', { layer: 'presenter', on: 'toggle', fadeMs: '' })
	await press('cg', { layer: 'sp-program', on: 'on', fadeMs: '0' })
	await press('cg', { layer: 'sp-program', on: 'off' })
	await press('moderatori', { camera: 'cam1' })
	await press('grading', { source: 'program' })
	await press('crew', { on: 'toggle' })
	await press('crew', { on: 'toggle' })
	await press('recording', { on: 'on' })
	await press('recording', { on: 'toggle' })
	await press('reload', { source: 'bible' })
	assert.deepEqual(fake.commands, [
		['preview', { source: 'cam3' }],
		['take', { kind: 'cut' }],
		['take', { kind: 'fade', durationMs: 1500 }],
		['take', { kind: 'fade' }],
		['program', { source: 'cam2', kind: 'fade', durationMs: 700 }],
		['cg', { layer: 'presenter', on: 'toggle' }],
		['cg', { layer: 'sp-program', on: true, fadeMs: 0 }],
		['cg', { layer: 'sp-program', on: false }],
		['moderatori', { camera: 'cam1' }],
		['grading', { source: 'program' }],
		['crew', { cam4: true }],
		['crew', { cam4: false }],
		['recording', { active: true }],
		['recording', { active: false }],
		['reload', { source: 'bible' }],
	])
	assert.equal(logged('error', ''), 0)
})

test('a length that is no number sends nothing', async () => {
	await connect()
	await press('take', { kind: 'fade', durationMs: '$(custom:missing)' })
	await press('program', { source: 'cam2', kind: 'fade', durationMs: 'x' })
	await press('cg', { layer: 'presenter', on: 'on', fadeMs: '-5' })
	assert.deepEqual(fake.commands, [])
	assert.equal(logged('error', 'nothing sent'), 3)
})

test('feedbacks follow the changes the mixer pushes', async () => {
	await connect()
	assert.equal(await fb('on_program', { source: 'cam1' }), true)
	assert.equal(await fb('in_preview', { source: 'cam1' }), false)
	const before = inst.checks
	await press('take', { kind: 'cut' })
	assert.ok(inst.checks > before)
	assert.equal(await fb('on_program', { source: 'cam1' }), false)
	assert.equal(await fb('on_program', { source: 'Cam 2' }), true)
	assert.equal(await fb('in_preview', { source: 'cam1' }), true)

	fake.change({
		program: 'moderatori',
		tally: { program: ['cam3', 'cam2'], preview: [] },
		transition: { active: true, kind: 'fade', durationMs: 500, from: 'cam2' },
		cg: { presenter: { state: 'fading-in', fadeMs: 500 }, 'sp-program': { state: 'fading-out', fadeMs: 500 } },
		grading: { source: 'program' },
		crew: { cam4: true },
		alerts: [{ code: 'source_lost', source: 'cam3', text: 'Cam 3 nemá obraz' }],
	})
	await until(() => inst.variables.program === 'moderatori')
	assert.equal(await fb('on_air', { source: 'cam3' }), true)
	assert.equal(await fb('on_air', { source: 'cam2' }), true)
	assert.equal(await fb('on_air', { source: 'cam1' }), false)
	assert.equal(fb('transition'), true)
	assert.equal(fb('cg_on', { layer: 'presenter' }), true)
	assert.equal(fb('cg_on', { layer: 'sp-program' }), false)
	assert.equal(await fb('grading_source', { source: 'program' }), true)
	assert.equal(await fb('grading_source', { source: 'cam1' }), false)
	assert.equal(await fb('moderatori_camera', { camera: 'cam3' }), true)
	assert.equal(fb('crew_cam4'), true)
	assert.equal(fb('alert'), true)
	assert.equal(await fb('no_signal', { source: 'cam3' }), true)
	assert.equal(await fb('no_signal', { source: 'cam1' }), false)
	assert.equal(await fb('no_signal', { source: 'cam9' }), false)
	assert.equal(fb('recording'), false)
	assert.equal(fb('disconnected'), false)
	assert.equal(inst.variables.alert, 'Cam 3 nemá obraz')
	assert.equal(inst.variables.grading_source, 'Program')
})

test('the recording time keeps running while nothing else changes', async () => {
	await connect()
	await press('recording', { on: 'on' })
	assert.match(inst.variables.recording_time, /^0:01:0\d$/)
	inst.variables.recording_time = 'old'
	await until(() => /^0:01:0\d$/.test(inst.variables.recording_time))
})

test('a refused command and a warning are said in the log', async () => {
	await connect()
	fake.refuse.take = { code: 'transition_active', message: 'a fade is running' }
	await press('take', { kind: 'fade' })
	assert.equal(logged('error', 'refused [transition_active]: a fade is running'), 1)
	fake.warning = 'no_signal'
	await press('preview', { source: 'cam3' })
	assert.equal(logged('warn', 'no_signal'), 1)
})

test('a command without an answer fails instead of hanging', async () => {
	await connect()
	fake.deaf = true
	await press('preview', { source: 'cam3' })
	assert.equal(logged('error', 'no answer within 100 ms'), 1)
})

test('a missed change makes the module ask for the whole state', async () => {
	await connect()
	fake.state = { ...fake.state, rev: fake.state.rev + 1, program: 'cam3' }
	fake.change({ preview: 'bible' })
	await until(() => inst.variables.program === 'cam3')
	assert.equal(inst.variables.preview, 'bible')
	assert.equal(fake.stateRequests, 1)
})

test('a change lost at the very end is found by the number in alive', async () => {
	await connect()
	fake.state = { ...fake.state, rev: fake.state.rev + 1, program: 'cam3' }
	await until(() => inst.variables.program === 'cam3')
})

test('messages of a newer mixer and rubbish do no harm', async () => {
	await connect()
	fake.send({ type: 'something-new', x: 1 })
	fake.raw('{not json')
	fake.send({ type: 'error', error: { code: 'bad_request', message: 'what?' } })
	await press('preview', { source: 'cam3' })
	assert.equal(inst.variables.preview, 'cam3')
	assert.equal(logged('warn', 'what?'), 1)
	assert.equal(logged('warn', 'not JSON'), 1)
})

test('comes back after the connection breaks and drops waiting commands', async () => {
	await connect()
	fake.deaf = true
	const pressed = press('preview', { source: 'cam3' })
	await until(() => fake.commands.length === 1)
	fake.cutOff()
	await pressed
	assert.equal(logged('error', 'the connection ended'), 1)
	assert.equal(lastStatus(), InstanceStatus.ConnectionFailure)
	assert.equal(await fb('on_program', { source: 'cam1' }), false)
	assert.equal(fb('disconnected'), true)
	assert.equal(inst.variables.connected, 'no')
	await until(() => inst.state)
	assert.equal(lastStatus(), InstanceStatus.Ok)
	// The press during the outage is not repeated afterwards.
	assert.equal(fake.commands.length, 1)
})

test('silence means the connection is dead', async () => {
	await connect()
	fake.noAlive = true
	await until(() => logged('warn', 'silent for 200 ms') === 1)
	await until(() => fake.connections > 1)
})

test('a server that accepts and says nothing is not a connection', async () => {
	fake.mute = true
	fake.noAlive = true
	await inst.init({ host: '127.0.0.1', port: fake.port })
	await until(() => logged('warn', 'not reachable') === 1)
	assert.equal(inst.state, null)
})

test('no mixer there: one warning, quiet presses, connects when it starts', async () => {
	const port = fake.port
	await fake.stop()
	await inst.init({ host: '127.0.0.1', port })
	await until(() => logged('warn', 'vswitcher not reachable: ') === 1)
	const { failures } = inst.link
	await until(() => inst.link.failures > failures + 2)
	assert.equal(logged('warn', ''), 1)
	assert.equal(lastStatus(), InstanceStatus.ConnectionFailure)
	await press('take', { kind: 'cut' })
	assert.equal(logged('debug', 'not sent'), 1)
	assert.equal(logged('error', ''), 0)

	fake = await startFake(port)
	await until(() => inst.state)
	assert.equal(lastStatus(), InstanceStatus.Ok)
	assert.deepEqual(fake.commands, [])
	// Once it has run, a lost press is worth a warning.
	fake.cutOff()
	await until(() => !inst.state)
	await press('take', { kind: 'cut' })
	assert.equal(logged('warn', 'not sent'), 1)
})

test('lists and presets follow the sources of the mixer', async () => {
	await inst.init({ host: '' })
	assert.equal(lastStatus(), InstanceStatus.BadConfig)
	assert.equal(inst.actions.preview.options[0].default, 'cam1')
	await inst.configUpdated({ host: '127.0.0.1', port: fake.port })
	await until(() => inst.state)
	assert.equal(inst.actions.preview.options[0].choices.length, 5)
	assert.deepEqual(inst.actions.moderatori.options[0].choices.map((c) => c.id), ['cam1', 'cam2', 'cam3'])
	assert.deepEqual(inst.actions.grading.options[0].choices.map((c) => c.id), ['cam1', 'cam2', 'cam3', 'program'])
	fake.change({ sources: [...fake.state.sources, { id: 'cam8', name: 'Cam 8', kind: 'camera', signal: 'ok' }] })
	await until(() => inst.presets.preview_cam8)
	assert.equal(inst.actions.preview.options[0].choices.length, 6)
})

test('every preset uses actions, options and feedbacks that exist', async () => {
	await connect()
	for (const preset of Object.values(inst.presets)) {
		for (const { actionId, options } of preset.steps[0].down) {
			assert.deepEqual(Object.keys(options).sort(), inst.actions[actionId].options.map((o) => o.id).sort())
		}
		for (const { feedbackId, options } of preset.feedbacks) {
			assert.deepEqual(Object.keys(options).sort(), inst.feedbacks[feedbackId].options.map((o) => o.id).sort())
		}
	}
})

test('a press lost in a network stall never arrives later', async (t) => {
	const proxy = await startProxy(fake.port)
	t.after(() => proxy.stop())
	await inst.init({ host: '127.0.0.1', port: proxy.port })
	await until(() => inst.state)
	proxy.stalled = true
	await press('take', { kind: 'cut' })
	assert.equal(logged('error', 'take'), 1)
	await until(() => proxy.resets >= 1)
	proxy.resume()
	await until(() => inst.state)
	await press('preview', { source: 'cam3' })
	assert.deepEqual(fake.commands, [['preview', { source: 'cam3' }]])
	await inst.destroy()
	await until(() => proxy.open === 0)
})

test('a command without an answer ends the connection, so it cannot be done late', async () => {
	inst.linkOptions.silenceMs = 5000
	await connect()
	fake.deaf = true
	await press('take', { kind: 'cut' })
	assert.equal(logged('warn', 'not reachable'), 1)
	await until(() => fake.connections === 2)
})

test('a frozen mixer does not collect connections', async (t) => {
	const proxy = await startProxy(fake.port)
	t.after(() => proxy.stop())
	fake.mute = true
	fake.noAlive = true
	inst.linkOptions = { ...inst.linkOptions, connectTimeoutMs: 40 }
	await inst.init({ host: '127.0.0.1', port: proxy.port })
	await until(() => fake.connections > 5)
	assert.ok(proxy.open <= 2, `${proxy.open} connections are open`)
	await inst.destroy()
	await until(() => proxy.open === 0)
})

test('a closed port is said at once and by its name', async () => {
	const port = fake.port
	await fake.stop()
	inst.linkOptions.connectTimeoutMs = 5000
	await inst.init({ host: '127.0.0.1', port })
	await until(() => logged('warn', 'ECONNREFUSED') === 1)
	fake = await startFake(port)
})

test('saving the settings again keeps the lists and presets', async () => {
	await connect()
	await inst.configUpdated({ host: '127.0.0.1', port: fake.port })
	await until(() => inst.state)
	assert.equal(inst.actions.preview.options[0].choices.length, 5)
	assert.ok(inst.presets.preview_cam1)
})
