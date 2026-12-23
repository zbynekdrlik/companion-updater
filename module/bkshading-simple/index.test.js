'use strict'

const { test, describe, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { startFakeBkshading, stopFakeBkshading, ppCam6, offlineCam, unreachableCam, idleRecord } = require('./testing/fake-bkshading')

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
			this.variableDefs = []
			this.feedbackChecks = 0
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
			this.feedbackChecks++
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

const context = { parseVariablesInString: async (s) => s }

describe('index.js wiring', () => {
	const mod = loadModule()

	test('registers the instance class with Companion', () => {
		assert.equal(mod.captured.cls, mod.BkshadingSimpleInstance)
		assert.deepEqual(mod.captured.upgrades, [])
	})

	test('varId keeps only letters, digits and _', () => {
		assert.equal(mod.varId('cam6'), 'cam6')
		assert.equal(mod.varId('handheld-1'), 'handheld_1')
	})

	test('cameraValues shows "-" for a camera that is not online', () => {
		assert.deepEqual(mod.cameraValues(ppCam6()), { iso: '1600', fnumber: 'f/4.8', kelvin: '5000K', tint: '0', online: 'on', label: 'Cam 6' })
		const off = mod.cameraValues(offlineCam('cam4'))
		assert.equal(off.online, 'off')
		assert.equal(off.iso, '-')
		assert.equal(mod.cameraValues(undefined).label, '-')
	})
})

describe('BkshadingSimpleInstance against a fake bkshading', () => {
	const mod = loadModule()
	let server
	let state
	let instance

	beforeEach(async () => {
		state = { cameras: [ppCam6(), offlineCam('cam4'), unreachableCam('handheld-1')] }
		server = await startFakeBkshading(state)
		instance = new mod.BkshadingSimpleInstance({})
		instance.pollTimeoutMs = 10000 // behaviour, not timing: a loaded box must not flake these
		instance.writeTimeoutMs = 10000
		await instance.init({ host: '127.0.0.1', port: server.address().port, defaultCamera: 'cam6' })
		await instance.poll()
	})

	afterEach(async () => {
		await instance.destroy()
		await stopFakeBkshading(server)
	})

	test('first poll: status ok, one "Connected" line, variables for the selected camera and per camera', () => {
		assert.deepEqual(instance.statuses.at(-1), [mod.InstanceStatus.Ok, undefined])
		const connected = instance.logs.filter(([, m]) => m.startsWith('Connected to bkshading'))
		assert.equal(connected.length, 1)
		assert.match(connected[0][1], /1\.7\.0-dev\.785 .*cameras cam6, cam4, handheld-1; online cam6/)
		assert.equal(instance.variables.camera, 'cam6')
		assert.equal(instance.variables.camera_label, 'Cam 6')
		assert.equal(instance.variables.iso, '1600')
		assert.equal(instance.variables.fnumber, 'f/4.8')
		assert.equal(instance.variables.kelvin, '5000K')
		assert.equal(instance.variables.tint, '0')
		assert.equal(instance.variables.online, 'on')
		assert.equal(instance.variables.cam4_online, 'off')
		assert.equal(instance.variables.handheld_1_iso, '-')
		assert.ok(instance.variableDefs.some((d) => d.variableId === 'cam6_kelvin'))
	})

	test('the camera dropdown lists bkshading cameras', () => {
		const choices = instance.actions.select_camera.options[0].choices.map((c) => c.id)
		assert.deepEqual(choices, ['cam6', 'cam4', 'handheld-1'])
	})

	test('ISO + on the selected camera writes 2000 and shows it', async () => {
		await instance.actions.step.callback({ options: { param: 'iso', direction: 'up', camera: '' } }, context)
		assert.deepEqual(state.writes, [{ id: 'cam6', patch: { iso: 2000 } }])
		assert.equal(instance.variables.iso, '2000')
		assert.equal(instance.variables.cam6_iso, '2000')
		assert.ok(instance.logs.some(([l, m]) => l === 'info' && m.startsWith('cam6 iso +: 1600 -> 2000')))
	})

	test('each column steps its own parameter', async () => {
		const step = (param, direction) => instance.actions.step.callback({ options: { param, direction, camera: '' } }, context)
		await step('aperture', 'up')
		await step('kelvin', 'down')
		await step('tint', 'up')
		assert.equal(state.writes.length, 3)
		assert.equal(instance.variables.fnumber, 'f/5.1')
		assert.equal(instance.variables.kelvin, '4900K')
		assert.equal(instance.variables.tint, '1')
	})

	test('select_camera switches what the steps and variables act on', async () => {
		await instance.actions.select_camera.callback({ options: { camera: 'cam4' } }, context)
		assert.equal(instance.variables.camera, 'cam4')
		assert.equal(instance.variables.online, 'off')
		assert.equal(instance.variables.iso, '-')
		assert.ok(instance.logs.some(([, m]) => m === 'Selected camera cam4 (Cam 4): camera offline'))
		await instance.actions.step.callback({ options: { param: 'iso', direction: 'up', camera: '' } }, context)
		assert.deepEqual(state.writes, [])
		assert.ok(instance.logs.some(([l, m]) => l === 'error' && /cam4 iso \+ failed: the camera is offline/.test(m)))
	})

	test('selecting a camera bkshading does not have logs why and writes nothing', async () => {
		await instance.actions.select_camera.callback({ options: { camera: 'cam2' } }, context)
		assert.equal(instance.variables.camera, 'cam2')
		assert.equal(instance.variables.camera_label, 'cam2')
		assert.ok(instance.logs.some(([, m]) => m === 'Selected camera cam2: not in bkshading'))
		await instance.actions.step.callback({ options: { param: 'kelvin', direction: 'down', camera: '' } }, context)
		assert.ok(instance.logs.some(([, m]) => /cam2 kelvin - failed: camera "cam2" is not in bkshading/.test(m)))
		assert.deepEqual(state.writes, [])
	})

	test('step_camera walks the bkshading camera order and wraps around', async () => {
		const stepCam = (direction) => instance.actions.step_camera.callback({ options: { direction } }, context)
		assert.deepEqual(instance.actions.step_camera.options[0].choices.map((c) => c.id), ['next', 'previous'])
		await stepCam('next')
		assert.equal(instance.variables.camera, 'cam4')
		await stepCam('next')
		assert.equal(instance.variables.camera, 'handheld-1')
		await stepCam('next')
		assert.equal(instance.variables.camera, 'cam6', 'after the last camera comes the first')
		await stepCam('previous')
		assert.equal(instance.variables.camera, 'handheld-1', 'before the first camera comes the last')
		assert.ok(instance.logs.some(([l, m]) => l === 'info' && m === 'Camera previous: cam6 -> handheld-1 (Cam 1): relay not reachable'))
		await instance.actions.step.callback({ options: { param: 'tint', direction: 'down', camera: '' } }, context)
		assert.ok(instance.logs.some(([, m]) => /handheld-1 tint - failed/.test(m)), 'the steps act on the camera stepped to')
		assert.deepEqual(state.writes, [])
	})

	test('step_camera from a camera bkshading does not have starts at the ends', async () => {
		await instance.actions.select_camera.callback({ options: { camera: 'cam2' } }, context)
		await instance.actions.step_camera.callback({ options: { direction: 'next' } }, context)
		assert.equal(instance.variables.camera, 'cam6')
		await instance.actions.select_camera.callback({ options: { camera: 'cam2' } }, context)
		await instance.actions.step_camera.callback({ options: { direction: 'previous' } }, context)
		assert.equal(instance.variables.camera, 'handheld-1')
	})

	test('step_camera with no cameras known keeps the selection and logs why', async () => {
		state.cameras = []
		await instance.poll()
		await instance.actions.step_camera.callback({ options: { direction: 'next' } }, context)
		assert.equal(instance.variables.camera, 'cam6')
		assert.ok(instance.logs.some(([l, m]) => l === 'error' && m === 'Camera next: no camera list (bkshading has no cameras or is not reachable); cam6 stays selected'))
	})

	test('step_camera while bkshading is down keeps the selection and logs why', async () => {
		instance.client.pollTimeoutMs = 200
		state.hang = true
		await instance.poll()
		await instance.poll()
		assert.equal(instance.statuses.at(-1)[0], mod.InstanceStatus.ConnectionFailure)
		await instance.actions.step_camera.callback({ options: { direction: 'previous' } }, context)
		assert.equal(instance.variables.camera, 'cam6')
		assert.ok(instance.logs.some(([l, m]) => l === 'error' && m === 'Camera previous: no camera list (bkshading has no cameras or is not reachable); cam6 stays selected'))
	})

	test('an explicit camera option overrides the selection', async () => {
		await instance.actions.select_camera.callback({ options: { camera: 'cam4' } }, context)
		await instance.actions.step.callback({ options: { param: 'tint', direction: 'down', camera: 'cam6' } }, context)
		assert.deepEqual(state.writes, [{ id: 'cam6', patch: { tint: -1 } }])
	})

	test('feedbacks: online, selected, not applied', async () => {
		const fb = (id, options) => instance.feedbacks[id].callback({ options }, context)
		assert.equal(await fb('camera_online', { camera: '' }), true)
		assert.equal(await fb('camera_online', { camera: 'cam4' }), false)
		assert.equal(await fb('camera_selected', { camera: 'cam6' }), true)
		assert.equal(await fb('camera_selected', { camera: 'cam4' }), false)
		assert.equal(await fb('not_applied', { param: 'aperture', camera: '' }), false)
		state.cameras[0].state.notApplied = ['apertureNorm']
		await instance.poll()
		assert.equal(await fb('not_applied', { param: 'aperture', camera: '' }), true)
	})

	test('status turns red only after two failed polls; values are cleared then', async () => {
		instance.client.pollTimeoutMs = 200
		state.hang = true
		await instance.poll()
		assert.deepEqual(instance.statuses.at(-1), [mod.InstanceStatus.Ok, undefined])
		assert.equal(instance.variables.iso, '1600', 'one missed poll keeps the values')
		await instance.poll()
		assert.equal(instance.statuses.at(-1)[0], mod.InstanceStatus.ConnectionFailure)
		assert.ok(instance.logs.some(([l, m]) => l === 'warn' && /^bkshading not reachable: GET .* no answer within 200 ms/.test(m)))
		assert.equal(instance.variables.iso, '-')
		assert.equal(instance.variables.online, 'off')
		// per-camera variables too: never the last values as if the camera were live
		assert.equal(instance.variables.cam6_iso, '-')
		assert.equal(instance.variables.cam6_online, 'off')
		assert.equal(instance.variables.cam6_fnumber, '-')
	})

	test('a camera that disappears from bkshading shows "-" / off, and its variables stay defined', async () => {
		state.cameras = state.cameras.filter((c) => c.id !== 'cam6')
		await instance.poll()
		assert.equal(instance.variables.cam6_iso, '-')
		assert.equal(instance.variables.cam6_online, 'off')
		const defined = instance.variableDefs.map((d) => d.variableId)
		assert.ok(defined.includes('cam6_iso') && defined.includes('cam6_online'), 'buttons using $(...:cam6_iso) must not turn into $(NA)')
		assert.deepEqual(
			instance.actions.select_camera.options[0].choices.map((c) => c.id),
			['cam4', 'handheld-1'],
		)
	})

	test('a poll that leaves during a write and answers after it keeps the new value', async () => {
		// GET answers the state from when it ARRIVED, 150 ms later; the PUT takes 60 ms.
		state.delayMs = (method) => (method === 'PUT' ? 60 : 150)
		const press = instance.actions.step.callback({ options: { param: 'iso', direction: 'up', camera: '' } }, context)
		await new Promise((r) => setTimeout(r, 20))
		const slowPoll = instance.poll() // leaves now, while the PUT runs; its answer says 1600
		await press
		await slowPoll
		assert.equal(instance.variables.iso, '2000')
		assert.equal(instance.variables.cam6_iso, '2000')
	})

	test('a press at the end of the range says so and sends nothing', async () => {
		state.cameras[0].state.params.kelvin = 2000
		await instance.poll()
		await instance.actions.step.callback({ options: { param: 'kelvin', direction: 'down', camera: '' } }, context)
		assert.deepEqual(state.writes, [])
		assert.ok(instance.logs.some(([, m]) => m === 'cam6 kelvin -: already at the end (camera 2000K, limit 2500K); nothing sent'))
	})

	test('fast presses log each real step', async () => {
		const press = () => instance.actions.step.callback({ options: { param: 'iso', direction: 'up', camera: '' } }, context)
		await Promise.all([press(), press(), press()])
		const steps = instance.logs.filter(([l, m]) => l === 'info' && m.startsWith('cam6 iso +:')).map(([, m]) => m.split(' (')[0])
		assert.deepEqual(steps, ['cam6 iso +: 1600 -> 2000', 'cam6 iso +: 2000 -> 2500', 'cam6 iso +: 2500 -> 3200'])
		assert.equal(instance.variables.iso, '3200')
	})

	test('no host -> BadConfig, values cleared, and actions log instead of throwing', async () => {
		await instance.configUpdated({ host: '', port: 8770 })
		assert.equal(instance.statuses.at(-1)[0], mod.InstanceStatus.BadConfig)
		assert.equal(instance.variables.iso, '-')
		assert.equal(instance.variables.online, 'off')
		assert.equal(instance.variables.cam6_iso, '-')
		assert.equal(instance.variables.camera, 'cam6')
		await instance.actions.step.callback({ options: { param: 'iso', direction: 'up', camera: '' } }, context)
		assert.ok(instance.logs.some(([l, m]) => l === 'error' && /bkshading host is not configured/.test(m)))
		await instance.actions.step_camera.callback({ options: { direction: 'next' } }, context)
		assert.ok(instance.logs.some(([l, m]) => l === 'error' && m === 'Camera next: bkshading host is not configured'))
		assert.equal(instance.variables.camera, 'cam6')
	})
})

describe("recording on the cameras' cards (#108)", () => {
	const mod = loadModule()
	let server
	let state
	let instance

	beforeEach(async () => {
		state = { cameras: [ppCam6(), offlineCam('cam4')].map((c) => ({ ...c, record: idleRecord() })) }
		server = await startFakeBkshading(state)
		instance = new mod.BkshadingSimpleInstance({})
		instance.pollTimeoutMs = 10000
		await instance.init({ host: '127.0.0.1', port: server.address().port, defaultCamera: 'cam6' })
		await instance.poll()
	})
	afterEach(async () => {
		await instance.destroy()
		await stopFakeBkshading(server)
	})

	const press = () => instance.actions.record_toggle.callback({ options: {} }, context)
	const shows = (s) => instance.feedbacks.record_state.callback({ options: { state: s } })
	const logged = (level, part) => instance.logs.filter(([l, m]) => l === level && m.includes(part)).length

	test('one press starts, a stop needs two', async () => {
		assert.equal(instance.variables.record_state, 'idle')
		await press()
		assert.deepEqual(state.records, [['start', '']])
		assert.equal(instance.variables.record_state, 'recording')
		assert.match(instance.variables.record_text, /^KARTY\n0:00:0\d$/)
		await press()
		assert.equal(state.records.length, 1)
		assert.equal(shows('armed'), true)
		assert.equal(instance.variables.record_text, 'STOP?\nešte raz')
		await press()
		assert.deepEqual(state.records[1], ['stop', '{"confirm":true}'])
		assert.equal(shows('idle'), true)
	})

	test('an armed stop that nobody confirms goes away', async () => {
		await press()
		instance.armMs = 30
		await press()
		assert.equal(shows('armed'), true)
		await new Promise((r) => setTimeout(r, 50))
		assert.equal(shows('recording'), true)
		await press()
		assert.equal(state.records.length, 1)
	})

	test('a confirmed stop never becomes a start when somebody else stopped meanwhile', async () => {
		await press()
		await press()
		for (const cam of state.cameras) {
			cam.record = idleRecord()
			if (cam.state) cam.state.recording = null
		}
		await instance.poll()
		await press()
		assert.deepEqual(state.records.map(([p]) => p), ['start'])
		assert.equal(logged('info', 'already stopped'), 1)
	})

	test('a recording started elsewhere makes the press a stop', async () => {
		state.cameras[0].state.recording = { state: 'recording', card: null, noCard: false }
		await instance.poll()
		await press()
		assert.equal(state.records, undefined)
		assert.equal(shows('armed'), true)
	})

	test('a start that fails names the camera, then gives way to the state', async () => {
		instance.failedMs = 60
		state.recordAnswer = { press: 'start', ok: false, cameras: [{ id: 'cam4', ok: false, refusal: 'bluetooth' }, { id: 'cam6', ok: false, refusal: 'relay-too-old' }] }
		await press()
		assert.equal(shows('alarm'), true)
		assert.equal(instance.variables.record_text, 'Cam 6\nstarý box')
		assert.equal(logged('error', 'cam4 bluetooth, cam6 relay-too-old'), 1)
		await new Promise((r) => setTimeout(r, 80))
		assert.equal(shows('idle'), true)
	})

	test('without a state nothing is sent', async () => {
		for (const cam of state.cameras) delete cam.record
		await instance.poll()
		assert.equal(instance.variables.record_text, 'KARTY\n?')
		await press()
		assert.equal(logged('error', 'needs 0.2.48'), 1)
		await instance.configUpdated({ host: '' })
		await press()
		assert.equal(logged('error', 'not reachable'), 1)
		assert.equal(state.records, undefined)
	})

	test('a press the service does not answer is an alarm, not a crash', async () => {
		await instance.destroy()
		instance.recordTimeoutMs = 40
		await instance.configUpdated({ host: '127.0.0.1', port: server.address().port, defaultCamera: 'cam6' })
		await instance.poll()
		state.delayMs = (method) => (method === 'POST' ? 200 : 0)
		await press()
		assert.equal(shows('alarm'), true)
		assert.equal(logged('error', 'Record start failed'), 1)
	})

	test('a press while everything is being stopped never starts', async () => {
		state.cameras[0].record.working = 'stop'
		await instance.poll()
		assert.equal(shows('working'), true)
		await press()
		assert.equal(state.records, undefined)
		assert.equal(logged('info', 'still stopping'), 1)
	})

	test('an armed stop leaves the key by itself', async () => {
		await press()
		clearInterval(instance.pollTimer)
		clearTimeout(instance.afterPressTimer)
		instance.armMs = 30
		await press()
		assert.equal(instance.variables.record_state, 'armed')
		await new Promise((r) => setTimeout(r, 1200))
		assert.equal(instance.variables.record_state, 'recording')
	})

	test('the service says "working" on the key long before the answer', async () => {
		clearInterval(instance.pollTimer)
		state.delayMs = (method) => (method === 'POST' ? 900 : 0)
		state.cameras[0].record.working = 'start'
		const pressed = press()
		await new Promise((r) => setTimeout(r, 600))
		assert.equal(instance.variables.record_state, 'working')
		await pressed
	})

	test('the time counts from the poll that brought it', async () => {
		await press()
		instance.controller.takenAt = performance.now() - 5000
		assert.match(instance.recordView().text, /0:00:05$/)
		await instance.poll()
		assert.match(instance.recordView().text, /0:00:00$/)
	})

	test('an answer from before a settings change is not shown', async () => {
		state.recordAnswer = { press: 'start', ok: false, cameras: [{ id: 'cam6', ok: false, refusal: 'no-card' }] }
		state.delayMs = (method) => (method === 'POST' ? 100 : 0)
		const pressed = press()
		await instance.configUpdated({ host: '127.0.0.1', port: server.address().port, defaultCamera: 'cam6' })
		await instance.poll()
		await pressed
		assert.equal(shows('idle'), true)
	})

	test('a relay busy with a step does not freeze the record state', async () => {
		const c = instance.controller
		c.busy.set('cam6', 1)
		c.applyAggregate({ version: 'x', cameras: [{ id: 'cam6', reachable: false, state: null, record: { ...idleRecord(), wanted: true, alarm: 'silent' } }] }, performance.now())
		assert.equal(c.camera('cam6').reachable, true)
		assert.equal(shows('alarm'), true)
	})
})
