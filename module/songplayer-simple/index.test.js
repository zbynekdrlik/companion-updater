'use strict'

const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { startFakeSongPlayer, stopFakeSongPlayer, closedPort } = require('./testing/fake-songplayer')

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

const { SongPlayerSimpleInstance, captured, InstanceStatus } = loadModule()

/** A context whose parseVariablesInString returns the text as is. */
const ctx = { parseVariablesInString: async (s) => s }

let fake
let inst
beforeEach(async () => {
	fake = await startFakeSongPlayer()
	inst = new SongPlayerSimpleInstance()
	inst.readTimeoutMs = 300
	inst.writeTimeoutMs = 300
	inst.label = 'songplayer'
})
afterEach(async () => {
	await inst.destroy()
	await stopFakeSongPlayer(fake)
})

async function connect(extra = {}) {
	await inst.init({ host: '127.0.0.1', port: fake.port, pollMs: 60000, ...extra })
	await inst.poll()
}

const press = (id, options) => inst.actions[id].callback({ options }, ctx)
const fb = (id, options = {}) => inst.feedbacks[id].callback({ options }, ctx)

test('the entrypoint is registered with no upgrade scripts', () => {
	assert.equal(captured.cls, SongPlayerSimpleInstance)
	assert.deepEqual(captured.upgrades, [])
})

test('a new connection is prefilled with the computer SongPlayer runs on (#128: resolume-snv is gone)', () => {
	const host = new SongPlayerSimpleInstance({}).getConfigFields().find((f) => f.id === 'host')
	assert.equal(host.default, 'songs-snv.lan')
	assert.doesNotMatch(host.label, /resolume-snv/)
})

test('connects: logs the verify-deploy shape, status ok, variables and dropdowns filled', async () => {
	await connect()
	assert.ok(inst.logs.some(([lvl, m]) => lvl === 'info' && /^Connected to SongPlayer at http:\/\/127\.0\.0\.1:\d+: program SP-vianoce, 4 playlists$/.test(m)), JSON.stringify(inst.logs))
	assert.deepEqual(inst.statuses.at(-1), [InstanceStatus.Ok, undefined])
	assert.equal(inst.variables.program, 'SP-vianoce')
	assert.equal(inst.variables.on_air_title, 'Tichá noc')
	const ids = inst.actions.cut.options[0].choices.map((c) => c.id)
	assert.deepEqual(ids, ['sp-slow', 'sp-fast', 'sp-vianoce', 'sp-pres1397', 'obs manuál', 'blank', 'zdieľanie nb'])
	assert.match(fake.state.requests[0].ua, /^companion songplayer-simple\/\d+\.\d+\.\d+ \(songplayer\)$/)
})

test('ONE cut action switches the scene: one POST, the program and the feedback follow', async () => {
	await connect()
	const before = fake.state.requests.length
	await press('cut', { source: 'sp-fast' })
	const posts = fake.state.requests.slice(before).filter((r) => r.line.startsWith('POST'))
	assert.deepEqual(posts.map((r) => [r.line, r.body]), [['POST /api/v1/program/cut', { source: 7 }]])
	assert.equal(inst.variables.program, 'SP-fast')
	assert.equal(inst.variables.previous, 'SP-vianoce')
	assert.equal(await fb('on_program', { source: 'sp-fast' }), true)
	assert.equal(await fb('on_program', { source: 'sp-vianoce' }), false)
})

test('the same key text works where the playlist has another id (pp: ytvianoce = 912)', async () => {
	fake.state.playlists = fake.state.playlists.map((p) => (p.id === 1303 ? { ...p, id: 912 } : p))
	fake.state.program = { ...fake.state.program, source: 4 }
	await connect()
	await press('cut', { source: 'sp-vianoce' })
	assert.deepEqual(fake.state.requests.at(-1).body, { source: 912 })
	assert.equal(inst.variables.program, 'SP-vianoce')
})

test('Blank and OBS manuál cut to SongPlayer\'s fixed sources -2 and -1', async () => {
	await connect()
	await press('cut', { source: 'Blank' })
	assert.deepEqual(fake.state.requests.at(-1).body, { source: -2 })
	await press('cut', { source: 'OBS manuál' })
	assert.deepEqual(fake.state.requests.at(-1).body, { source: -1 })
	assert.equal(inst.variables.program, 'OBS manuál')
})

test('a 409 refusal is logged with SongPlayer\'s reason and Slovak text; the program stays', async () => {
	fake.state.refuse[7] = { reason: 'not_ready', error: 'Playlist ešte nemá pripravené video' }
	await connect()
	await press('cut', { source: 'sp-fast' })
	const warn = inst.logs.find(([lvl, m]) => lvl === 'warn' && m.includes('refused'))
	assert.ok(warn, JSON.stringify(inst.logs))
	assert.match(warn[1], /^Cut SP-fast \(7\) refused \[not_ready\]: .*Playlist ešte nemá pripravené video$/)
	assert.equal(inst.variables.program, 'SP-vianoce')
})

test('a 404 (NDI input off) is an error with the reason', async () => {
	fake.state.inputOff = true
	await connect()
	await press('cut', { source: 'obs manuál' })
	assert.ok(inst.logs.some(([lvl, m]) => lvl === 'error' && /Cut OBS manuál \(-1\) failed: .*HTTP 404: the NDI input is disabled/.test(m)), JSON.stringify(inst.logs))
})

test('an unknown source is never sent', async () => {
	await connect()
	const before = fake.state.requests.filter((r) => r.line.startsWith('POST')).length
	await press('cut', { source: 'Svedectvo' })
	assert.equal(fake.state.requests.filter((r) => r.line.startsWith('POST')).length, before)
	assert.ok(inst.logs.some(([lvl, m]) => lvl === 'error' && /^Cut Svedectvo: no such source/.test(m)))
})

test('a playlist created after connect is found at press time (playlists re-read once)', async () => {
	await connect()
	fake.state.playlists.push({ id: 1500, name: 'ytnew', kind: 'youtube', is_active: true, ndi_output_name: 'SP-new' })
	await press('cut', { source: 'sp-new' })
	assert.deepEqual(fake.state.requests.at(-1).body, { source: 1500 })
})

test('preview + take: preview feedback green, take cuts, nothing sent at preview', async () => {
	await connect()
	const before = fake.state.requests.filter((r) => r.line.startsWith('POST')).length
	await press('preview', { source: 'ytslow' })
	assert.equal(fake.state.requests.filter((r) => r.line.startsWith('POST')).length, before)
	assert.equal(await fb('in_preview', { source: 'sp-slow' }), true)
	assert.equal(inst.variables.preview, 'SP-slow')
	await press('take', {})
	assert.deepEqual(fake.state.requests.at(-1).body, { source: 4 })
	assert.equal(inst.variables.program, 'SP-slow')
})

test('transport and play item go to the resolved playlist id; a fixed source is refused', async () => {
	await connect()
	await press('skip', { playlist: 'sp-fast' })
	await press('play_item', { playlist: 'sp-pres1397', video_id: '12', item_id: '' })
	const posts = fake.state.requests.filter((r) => r.line.startsWith('POST'))
	assert.deepEqual(posts.map((r) => r.line), ['POST /api/v1/playback/7/skip', 'POST /api/v1/playlists/1397/play-video'])
	assert.deepEqual(posts[1].body, { video_id: 12 })
	await press('pause', { playlist: 'blank' })
	assert.ok(inst.logs.some(([lvl, m]) => lvl === 'error' && /^pause blank: not a playlist/.test(m)))
	await press('play_item', { playlist: 'sp-pres1397', video_id: 'x', item_id: '' })
	assert.ok(inst.logs.some(([lvl, m]) => lvl === 'error' && /video id NaN is not a number/.test(m)))
})

test('refused and fading feedbacks follow the polled program', async () => {
	fake.state.program = { ...fake.state.program, cut_refused: [{ source: -1, reason: 'input_inactive' }], transition: { kind: 'fade', duration_ms: 2000, active: { to: 1303 } } }
	await connect()
	assert.equal(await fb('refused', { source: 'obs manuál' }), true)
	assert.equal(await fb('refused', { source: 'sp-fast' }), false)
	assert.equal(await fb('fading'), true)
	assert.equal(await fb('disconnected'), false)
})

test('lost connection: one miss is tolerated, the second reports, logs the verify-deploy shape once, backs off', async () => {
	await connect()
	fake.state.hang = true
	await inst.poll()
	assert.equal(inst.variables.connected, 'yes')
	assert.notEqual(inst.statuses.at(-1)[0], InstanceStatus.ConnectionFailure)
	await inst.poll({ force: true })
	assert.equal(inst.statuses.at(-1)[0], InstanceStatus.ConnectionFailure)
	assert.equal(inst.variables.connected, 'no')
	assert.equal(await fb('disconnected'), true)
	const before = fake.state.requests.length
	await inst.poll() // inside the back-off window: nothing sent
	assert.equal(fake.state.requests.length, before)
	await inst.poll({ force: true })
	assert.equal(inst.logs.filter(([lvl, m]) => lvl === 'warn' && /^SongPlayer not reachable: /.test(m)).length, 1)
	fake.state.hang = false
	await inst.poll({ force: true })
	assert.equal(inst.statuses.at(-1)[0], InstanceStatus.Ok)
	assert.equal(inst.variables.connected, 'yes')
})

test('a host that is down at start logs "SongPlayer not reachable" (verify-deploy shape)', async () => {
	await inst.init({ host: '127.0.0.1', port: await closedPort(), pollMs: 60000 })
	await inst.poll()
	await inst.poll({ force: true })
	assert.ok(inst.logs.some(([lvl, m]) => lvl === 'warn' && /^SongPlayer not reachable: .*ECONNREFUSED/.test(m)), JSON.stringify(inst.logs))
})

test('only one program poll in flight; back-off grows to 5 s', async () => {
	await connect()
	fake.state.hang = true
	const before = fake.state.requests.length
	const a = inst.poll({ force: true })
	const b = inst.poll({ force: true })
	assert.equal(a, b)
	await a
	assert.equal(fake.state.requests.length, before + 1)
	assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map(SongPlayerSimpleInstance.backoffMs), [0, 500, 1000, 2000, 4000, 5000, 5000])
})

test('no host = bad config, nothing sent', async () => {
	await inst.init({ host: '', port: 8920 })
	assert.equal(inst.statuses.at(-1)[0], InstanceStatus.BadConfig)
	await press('cut', { source: 'blank' })
	assert.ok(inst.logs.some(([lvl, m]) => lvl === 'error' && /host is not configured/.test(m)))
	assert.equal(fake.state.requests.length, 0)
})

test('an outage whose error text changes (timeout / EHOSTUNREACH) warns once, not on every poll', async () => {
	await connect()
	fake.state.hang = true
	await inst.poll({ force: true })
	await inst.poll({ force: true })
	const port = fake.port
	await stopFakeSongPlayer(fake) // now refused instead of timing out
	await inst.poll({ force: true })
	fake = await startFakeSongPlayer()
	fake.state.hang = true
	await inst.configUpdated({ host: '127.0.0.1', port, pollMs: 60000 }) // same host, fake gone: refused again
	await inst.poll({ force: true })
	const warns = inst.logs.filter(([lvl, m]) => lvl === 'warn' && /^SongPlayer not reachable: /.test(m))
	assert.equal(warns.length, 2, JSON.stringify(warns)) // the first outage, and once after the reconfigure
})
