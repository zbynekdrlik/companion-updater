'use strict'

const { test, describe, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { startFakeVdisplay, stopFakeVdisplay, oneScreenConfig, etagOf } = require('./testing/fake-vdisplay')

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
const press = (instance, source, screen = '') => instance.actions.set_source.callback({ options: { source, screen } }, context)
const lines = (instance, re) => instance.logs.filter(([, m]) => re.test(m))

describe('index.js wiring', () => {
	const mod = loadModule()

	test('registers the instance class with Companion', () => {
		assert.equal(mod.captured.cls, mod.VdisplaySimpleInstance)
		assert.deepEqual(mod.captured.upgrades, [])
	})

	test('without a host: BadConfig, every variable "-"', async () => {
		const instance = new mod.VdisplaySimpleInstance({})
		await instance.init({ host: '', port: 8790, screen: '' })
		assert.equal(instance.statuses.at(-1)[0], mod.InstanceStatus.BadConfig)
		assert.equal(instance.variables.activeSourceName, '-')
		await press(instance, 'X')
		assert.equal(lines(instance, /vdisplay host is not configured/).length, 1)
		await instance.destroy()
	})
})

describe('VdisplaySimpleInstance against a fake vdisplay', () => {
	const mod = loadModule()
	let server
	let state
	let instance

	async function connect(config = {}) {
		instance = new mod.VdisplaySimpleInstance({})
		instance.statusTimeoutMs = 10000 // behaviour, not timing: a loaded box must not flake these
		instance.sourcesTimeoutMs = 10000
		instance.writeTimeoutMs = 10000
		await instance.init({ host: '127.0.0.1', port: server.address().port, screen: '', ...config })
		await instance.poll()
		await instance.refreshSources()
	}

	beforeEach(async () => {
		state = {
			config: oneScreenConfig('STRIH-SNV (2ME PGM)'),
			sourceNames: ['STRIH-SNV (2ME PGM)', 'RESOLUME-SNV (SP-program)', 'RESOLUME-SNV (cg-obs)'],
			defaultSource: 'RESOLUME-SNV (SP-program)',
			offline: [],
		}
		server = await startFakeVdisplay(state)
		await connect()
	})

	afterEach(async () => {
		await instance.destroy()
		await stopFakeVdisplay(server)
	})

	test('first poll: status ok, one "Connected to vdisplay" line, variables of the screen', () => {
		assert.deepEqual(instance.statuses.at(-1), [mod.InstanceStatus.Ok, undefined])
		const connected = lines(instance, /^Connected to vdisplay/)
		assert.equal(connected.length, 1)
		assert.match(connected[0][1], /0\.1\.46 at http:\/\/127\.0\.0\.1:\d+: health ok; screens HDMI-A-1=STRIH-SNV \(2ME PGM\)/)
		assert.deepEqual(
			{ ...instance.variables },
			{
				activeSourceName: 'STRIH-SNV (2ME PGM)',
				configuredSource: 'STRIH-SNV (2ME PGM)',
				connected: 'yes',
				screen: 'HDMI-A-1',
				health: 'ok',
				problems: '-',
				version: '0.1.46',
			},
		)
	})

	test('the source picker lists the NDI sources vdisplay sees, plus (default)', () => {
		const choices = instance.actions.set_source.options[0].choices.map((c) => c.id)
		assert.deepEqual(choices, ['(default)', 'RESOLUME-SNV (cg-obs)', 'RESOLUME-SNV (SP-program)', 'STRIH-SNV (2ME PGM)'])
		assert.equal(instance.actions.set_source.options[0].allowCustom, true)
	})

	test('a 503 from /api/sources keeps the list it had', async () => {
		state.sourcesStatus = 503
		state.sourceNames = []
		await instance.refreshSources()
		assert.equal(instance.actions.set_source.options[0].choices.length, 4)
		assert.equal(lines(instance, /NDI source list not read: .*HTTP 503: an earlier listing is still running/).length, 1)
	})

	test('set source: one PUT with If-Match of the read config, only ndi_source changed, the variable follows', async () => {
		const etag = etagOf(state.config)
		const before = JSON.parse(JSON.stringify(state.config))
		await press(instance, 'RESOLUME-SNV (cg-obs)')
		assert.equal(state.puts.length, 1)
		assert.equal(state.puts[0].ifMatch, etag)
		assert.match(state.puts[0].userAgent, /^companion vdisplay-simple\/0\.1\.0 \(/, 'vdisplay logs the writer by its User-Agent')
		const expected = JSON.parse(JSON.stringify(before))
		expected.screens['HDMI-A-1'].video.ndi_source = 'RESOLUME-SNV (cg-obs)'
		assert.deepEqual(state.puts[0].config, expected)
		assert.equal(instance.variables.activeSourceName, 'RESOLUME-SNV (cg-obs)')
		assert.equal(lines(instance, /^Set source RESOLUME-SNV \(cg-obs\) on every screen: HDMI-A-1=STRIH-SNV \(2ME PGM\) -> RESOLUME-SNV \(cg-obs\) \(\d+ ms\)$/).length, 1)
	})

	test('(default) writes null and the screen plays the fleet default', async () => {
		await press(instance, '(default)')
		assert.equal(state.config.screens['HDMI-A-1'].video.ndi_source, null)
		assert.equal(instance.variables.configuredSource, '(default)')
		assert.equal(instance.variables.activeSourceName, 'RESOLUME-SNV (SP-program)')
	})

	test('the source already set: nothing is sent', async () => {
		await press(instance, 'STRIH-SNV (2ME PGM)')
		assert.equal(state.puts.length, 0)
		assert.equal(lines(instance, /already set \(HDMI-A-1\); nothing sent/).length, 1)
	})

	test('412 (changed elsewhere between GET and PUT): read again, keep the other change, apply ours', async () => {
		let once = true
		state.beforePut = (s) => {
			if (!once) return
			once = false
			s.config = JSON.parse(JSON.stringify(s.config))
			s.config.screens['HDMI-A-1'].video.bandwidth = 'preview' // dcontroller's edit
		}
		await press(instance, 'RESOLUME-SNV (cg-obs)')
		assert.equal(state.puts.length, 1)
		assert.equal(state.config.screens['HDMI-A-1'].video.bandwidth, 'preview')
		assert.equal(state.config.screens['HDMI-A-1'].video.ndi_source, 'RESOLUME-SNV (cg-obs)')
		assert.equal(lines(instance, /config changed elsewhere meanwhile .*412.*reading it again \(try 2\)/).length, 1)
	})

	test('412 every time: gives up after the retries and logs the failure', async () => {
		state.beforePut = (s) => {
			s.config = JSON.parse(JSON.stringify(s.config))
			s.config.cpus = [Math.floor(Math.random() * 1e9)]
		}
		await press(instance, 'RESOLUME-SNV (cg-obs)')
		assert.equal(state.puts.length, 0)
		assert.equal(lines(instance, /reading it again/).length, mod.STALE_RETRIES)
		assert.equal(lines(instance, /^Set source RESOLUME-SNV \(cg-obs\) on every screen failed: .*HTTP 412/).length, 1)
	})

	test('the last press wins: a press waiting behind a write is replaced, never sent', async () => {
		const a = press(instance, 'RESOLUME-SNV (cg-obs)')
		const b = press(instance, 'RESOLUME-SNV (SP-program)')
		const c = press(instance, 'STRIH-SNV (2ME PGM)')
		await Promise.all([a, b, c])
		assert.deepEqual(
			state.puts.map((p) => p.config.screens['HDMI-A-1'].video.ndi_source),
			['RESOLUME-SNV (cg-obs)', 'STRIH-SNV (2ME PGM)'],
		)
		assert.equal(lines(instance, /^Set source RESOLUME-SNV \(SP-program\) on every screen: replaced by a newer press/).length, 1)
		assert.equal(instance.variables.activeSourceName, 'STRIH-SNV (2ME PGM)')
	})

	test('last press wins per target: presses for different screens never replace each other', async () => {
		state.config.screens['HDMI-A-2'] = JSON.parse(JSON.stringify(state.config.screens['HDMI-A-1']))
		const a = press(instance, 'RESOLUME-SNV (cg-obs)', 'HDMI-A-1')
		const b = press(instance, 'RESOLUME-SNV (SP-program)', 'HDMI-A-2')
		const c = press(instance, 'RESOLUME-SNV (cg-obs)', 'hdmi-a-2')
		await Promise.all([a, b, c])
		assert.equal(state.config.screens['HDMI-A-1'].video.ndi_source, 'RESOLUME-SNV (cg-obs)')
		assert.equal(state.config.screens['HDMI-A-2'].video.ndi_source, 'RESOLUME-SNV (cg-obs)')
		assert.equal(state.puts.length, 2)
		assert.equal(lines(instance, /^Set source RESOLUME-SNV \(SP-program\) on hdmi-a-2: replaced by a newer press/).length, 1)
	})

	test('a press made before the connection moved to another host is not sent to the new host', async () => {
		const other = { config: oneScreenConfig('STRIH-SNV (2ME PGM)'), sourceNames: [], defaultSource: null, offline: [] }
		const otherServer = await startFakeVdisplay(other)
		try {
			// setSource directly: the action callback first awaits its variable parsing
			const a = instance.setSource('RESOLUME-SNV (cg-obs)', '') // starts writing to the first host
			const b = instance.setSource('RESOLUME-SNV (SP-program)', 'HDMI-A-1') // waits behind it
			await instance.configUpdated({ host: '127.0.0.1', port: otherServer.address().port, screen: '' })
			await Promise.all([a, b])
			assert.equal(other.puts.length, 0, 'nothing reaches the new host')
			assert.equal(lines(instance, /^Set source RESOLUME-SNV \(SP-program\) on HDMI-A-1: not sent, the connection changed to http:\/\/127\.0\.0\.1:\d+ after the press/).length, 1)
		} finally {
			await stopFakeVdisplay(otherServer)
		}
	})

	test('after a write the variables come from a poll that started after it, not one already on its way', async () => {
		state.statusDelayMs = 150
		const inFlight = instance.poll() // asked before the write: answers the old source
		await press(instance, 'RESOLUME-SNV (cg-obs)')
		await inFlight
		assert.equal(instance.variables.activeSourceName, 'RESOLUME-SNV (cg-obs)')
	})

	test('a failed write re-reads the status (a timed-out PUT may still have been applied)', async () => {
		const polls = () => state.requests.filter((r) => r === 'GET /api/status').length
		const before = polls()
		await press(instance, 'RESOLUME-SNV (cg-obs)', 'DP-1')
		assert.equal(polls(), before + 1)
		assert.equal(lines(instance, /failed: no screen "DP-1".*; re-reading the status$/).length, 1)
	})

	test('destroy: a press still waiting is resolved and never sent', async () => {
		const a = instance.setSource('RESOLUME-SNV (cg-obs)', '')
		const b = instance.setSource('RESOLUME-SNV (SP-program)', 'HDMI-A-1')
		await instance.destroy()
		await Promise.all([a, b])
		assert.deepEqual(
			state.puts.map((p) => p.config.screens['HDMI-A-1'].video.ndi_source),
			['RESOLUME-SNV (cg-obs)'],
		)
		assert.equal(lines(instance, /^Set source RESOLUME-SNV \(SP-program\) on HDMI-A-1: not sent, the connection is closing$/).length, 1)
	})

	test('an unknown screen is refused and nothing is sent', async () => {
		await press(instance, 'RESOLUME-SNV (cg-obs)', 'DP-1')
		assert.equal(state.puts.length, 0)
		assert.equal(lines(instance, /failed: no screen "DP-1" in the vdisplay config \(screens: HDMI-A-1\)/).length, 1)
	})

	test('a refused config (400) is logged with vdisplay\'s reason', async () => {
		await press(instance, '   ')
		// blank = (default) = null: valid; now force a refusal through a screen with a bad shape
		state.config = { version: 2, screens: { 'HDMI-A-1': { enabled: true, video: { ndi_source: null }, extra: 1 } } }
		await press(instance, 'RESOLUME-SNV (cg-obs)')
		assert.equal(lines(instance, /failed: .*HTTP 400: screens\.HDMI-A-1: unknown field `extra`/).length, 1)
	})

	test('source_active feedback: true only for the source playing', async () => {
		const fb = (source, screen = '') => instance.feedbacks.source_active.callback({ options: { source, screen } }, context)
		assert.equal(await fb('STRIH-SNV (2ME PGM)'), true)
		assert.equal(await fb('RESOLUME-SNV (cg-obs)'), false)
		assert.equal(await fb('STRIH-SNV (2ME PGM)', 'hdmi-a-1'), true)
		assert.equal(await fb('STRIH-SNV (2ME PGM)', 'DP-1'), false)
		await press(instance, 'RESOLUME-SNV (cg-obs)')
		assert.equal(await fb('RESOLUME-SNV (cg-obs)'), true)
	})

	test('vdisplay health bad (source not on the network): status warning with its problems', async () => {
		state.offline = ['RESOLUME-SNV (cg-obs)']
		await press(instance, 'RESOLUME-SNV (cg-obs)')
		assert.deepEqual(instance.statuses.at(-1), [mod.InstanceStatus.UnknownWarning, 'bad: HDMI-A-1: no NDI source connected'])
		assert.equal(instance.variables.activeSourceName, '-')
		assert.equal(instance.variables.health, 'bad')
		assert.equal(lines(instance, /^vdisplay health bad: HDMI-A-1: no NDI source connected$/).length, 1)
	})

	test('vdisplay down: one missed poll is tolerated, the second turns the status red and clears the values', async () => {
		await stopFakeVdisplay(server)
		await instance.poll()
		assert.equal(instance.statuses.at(-1)[0], mod.InstanceStatus.Ok)
		assert.equal(instance.variables.activeSourceName, 'STRIH-SNV (2ME PGM)')
		await instance.poll()
		assert.equal(instance.statuses.at(-1)[0], mod.InstanceStatus.ConnectionFailure)
		assert.equal(lines(instance, /^vdisplay not reachable: GET http:\/\/127\.0\.0\.1:\d+\/api\/status failed/).length, 1)
		assert.equal(instance.variables.activeSourceName, '-')
		assert.equal(instance.variables.health, '-')
		server = await startFakeVdisplay(state) // afterEach closes it again
	})

	test('a wedged vdisplay: the poll gives up at its timeout', async () => {
		await instance.destroy()
		instance = new mod.VdisplaySimpleInstance({})
		instance.statusTimeoutMs = 200
		await instance.init({ host: '127.0.0.1', port: server.address().port, screen: '' })
		await instance.poll() // ok
		state.hang = true
		await instance.poll()
		await instance.poll()
		assert.equal(instance.statuses.at(-1)[0], mod.InstanceStatus.ConnectionFailure)
		assert.equal(lines(instance, /^vdisplay not reachable: .*no answer within 200 ms/).length, 1)
	})

	test('the connection\'s screen setting picks the screen to act on and to show', async () => {
		state.config.screens['HDMI-A-2'] = JSON.parse(JSON.stringify(state.config.screens['HDMI-A-1']))
		state.config.screens['HDMI-A-2'].video.ndi_source = 'RESOLUME-SNV (cg-obs)'
		await instance.destroy()
		await connect({ screen: 'HDMI-A-2' })
		assert.equal(instance.variables.screen, 'HDMI-A-2')
		assert.equal(instance.variables.activeSourceName, 'RESOLUME-SNV (cg-obs)')
		await press(instance, 'RESOLUME-SNV (SP-program)')
		assert.equal(state.config.screens['HDMI-A-2'].video.ndi_source, 'RESOLUME-SNV (SP-program)')
		assert.equal(state.config.screens['HDMI-A-1'].video.ndi_source, 'STRIH-SNV (2ME PGM)')
	})
})
