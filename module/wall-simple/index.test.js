'use strict'

const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { startFake, until } = require('./testing/fake-wall')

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

const { WallInstance, captured, InstanceStatus } = loadModule()

let fake
let inst
beforeEach(async () => {
	fake = await startFake()
	inst = new WallInstance()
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
const press = (id, options = {}) => inst.actions[id].callback({ options })
const fb = (id, options = {}) => inst.feedbacks[id].callback({ options })
const logged = (level, part) => inst.logs.filter(([l, m]) => l === level && m.includes(part)).length
const lastStatus = () => inst.statuses.at(-1)[0]

test('the entrypoint is registered with no upgrade scripts', () => {
	assert.equal(captured.cls, WallInstance)
	assert.deepEqual(captured.upgrades, [])
})

test('the scenes come from the state, by name, and follow its change', async () => {
	await connect()
	assert.equal(lastStatus(), InstanceStatus.Ok)
	assert.equal(logged('info', 'Connected to wall-bridge 2.0.0'), 1)
	// The state is sent without waiting for the hello, so the hello may arrive after it.
	await until(() => fake.hellos.length > 0)
	assert.deepEqual(fake.hellos, ['companion'])
	const lists = () => [inst.actions.scene, inst.feedbacks.on_wall, inst.feedbacks.coming].map((d) => d.options[0].choices)
	const first = [{ id: 'yt-fast', label: 'Yt Fast' }, { id: 'zbierka', label: 'Zbierka' }, { id: 'kazen', label: 'Kázeň' }]
	assert.deepEqual(lists(), [first, first, first])
	fake.change({ scenes: [{ key: 'nova', scene: { name: 'Nová' } }] })
	const next = [{ id: 'nova', label: 'Nová' }]
	await until(() => lists()[0].length === 1)
	assert.deepEqual(lists(), [next, next, next])
	fake.cutOff()
	await until(() => !inst.state)
	assert.deepEqual(lists(), [next, next, next])
})

test('a press is seen at once as coming, then the scene is on the wall', async () => {
	await connect()
	assert.equal(fb('on_wall', { scene: 'kazen' }), false)
	await press('scene', { scene: 'kazen' })
	assert.deepEqual(fake.commands, [['start', { scene: 'kazen' }]])
	assert.deepEqual([fb('coming', { scene: 'kazen' }), fb('on_wall', { scene: 'kazen' }), inst.variables.coming], [true, false, 'Kázeň'])
	const before = inst.checks
	fake.arrive()
	await until(() => fb('on_wall', { scene: 'kazen' }))
	assert.ok(inst.checks > before)
	assert.equal(fb('coming', { scene: 'kazen' }), false)
	assert.equal(fb('on_wall', { scene: 'zbierka' }), false)
	assert.deepEqual([inst.variables.scene, inst.variables.scene_key, inst.variables.coming], ['Kázeň', 'kazen', ''])
	assert.equal(logged('error', ''), 0)
})

test('a changed scene is told, and again puts the change on the wall', async () => {
	await connect()
	fake.change({ on: { scene: 'zbierka', day: '2027-01-03', isBehind: true } })
	await until(() => fb('behind'))
	assert.equal(inst.variables.behind, 'yes')
	await press('again')
	assert.deepEqual(fake.commands, [['again', {}]])
	assert.equal(fb('behind'), false)
	assert.equal(fb('on_wall', { scene: 'zbierka' }), true)
})

test('off: no scene has a light, and a press is an error in the log', async () => {
	await connect()
	fake.change({ isOff: true, on: { scene: 'kazen', day: '2027-01-03', isBehind: true }, coming: 'zbierka' })
	await until(() => fb('off'))
	assert.deepEqual([fb('on_wall', { scene: 'kazen' }), fb('coming', { scene: 'zbierka' }), fb('behind'), fb('connected')], [false, false, false, true])
	assert.deepEqual([inst.variables.off, inst.variables.scene], ['yes', ''])
	await press('scene', { scene: 'kazen' })
	assert.equal(logged('error', 'refused [off]: the wall is off'), 1)
})

test('a scene that is not there is an error in the log', async () => {
	await connect()
	await press('scene', { scene: 'nie' })
	assert.equal(logged('error', 'refused [not_found]: there is no scene "nie"'), 1)
})

test('a key without a scene has no light', async () => {
	await connect()
	assert.equal(fb('on_wall', { scene: '' }), false)
	assert.equal(fb('coming', {}), false)
})

test('an outage: said once, everything dark, presses are errors and are not sent later', async () => {
	await connect()
	fake.change({ on: { scene: 'kazen', day: '2027-01-03', isBehind: true }, coming: 'zbierka' })
	await until(() => fb('behind'))
	const port = fake.port
	await fake.stop()
	await until(() => lastStatus() === InstanceStatus.ConnectionFailure)
	const { failures } = inst.link
	await until(() => inst.link.failures > failures + 2)
	assert.equal(logged('warn', 'wall-bridge not reachable: '), 1)
	const dark = { on_wall: { scene: 'kazen' }, coming: { scene: 'zbierka' }, behind: {}, off: {}, connected: {} }
	assert.deepEqual(Object.keys(dark).sort(), Object.keys(inst.feedbacks).sort())
	for (const [id, options] of Object.entries(dark)) assert.equal(fb(id, options), false, id)
	assert.deepEqual([inst.variables.connected, inst.variables.scene], ['no', ''])
	await press('scene', { scene: 'kazen' })
	assert.equal(logged('error', 'not sent: wall-bridge is not connected'), 1)

	fake = await startFake(port)
	await until(() => inst.state)
	assert.equal(lastStatus(), InstanceStatus.Ok)
	assert.equal(logged('info', 'Connected to wall-bridge'), 2)
	assert.deepEqual(fake.commands, [])
})

test('without a host it says so and does not connect', async () => {
	await inst.init({ host: ' ' })
	assert.equal(lastStatus(), InstanceStatus.BadConfig)
	assert.equal(inst.link, null)
})

test('every defined variable gets a value, connected or not', () => {
	const { VARIABLES, variables } = require('./lib/state')
	const names = VARIABLES.map((v) => v.variableId).sort()
	assert.deepEqual(Object.keys(variables(null)).sort(), names)
	assert.deepEqual(Object.keys(variables(fake.state)).sort(), names)
})
