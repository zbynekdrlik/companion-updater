'use strict'

const { WebSocketServer } = require('ws')

/**
 * A real WebSocket server that talks like vswitcher's API v1 (zbynekdrlik/vswitcher
 * docs/API.md and crates/vs-server/src/ws.rs, read 2026-12-22): the whole state
 * first, `change` before the `result` of the command that made it, `alive`.
 *
 * Knobs: mute (answer nothing), refuse {name: error}, warning, noAlive.
 */

/** Command name -> its arguments. A command outside this list fails the test that sent it. */
const COMMANDS = {
	preview: ['source'],
	take: ['kind', 'durationMs'],
	program: ['source', 'kind', 'durationMs'],
	cg: ['layer', 'on', 'fadeMs'],
	moderatori: ['camera'],
	grading: ['source'],
	crew: ['cam4'],
	recording: ['active'],
	reload: ['source'],
}

function firstState() {
	return {
		api: 1,
		version: '0.1.0',
		box: 'strih-test',
		rev: 10,
		program: 'cam1',
		preview: 'cam2',
		transition: { active: false, kind: 'cut', durationMs: 500 },
		tally: { program: ['cam1'], preview: ['cam2'] },
		cg: { presenter: { state: 'off', fadeMs: 500 }, 'sp-program': { state: 'off', fadeMs: 500 } },
		moderatori: { camera: 'cam3' },
		grading: { source: 'cam1' },
		crew: { cam4: false },
		recording: { active: false },
		sources: [
			{ id: 'cam1', name: 'Cam 1', kind: 'camera', signal: 'ok' },
			{ id: 'cam2', name: 'Cam 2', kind: 'camera', signal: 'ok' },
			{ id: 'cam3', name: 'Cam 3', kind: 'camera', signal: 'lost' },
			{ id: 'moderatori', name: 'Moderatori', kind: 'composition', signal: 'ok' },
			{ id: 'bible', name: 'Bible', kind: 'page', signal: 'ok' },
		],
		views: {},
		alerts: [],
	}
}

function effect(state, name, args) {
	switch (name) {
		case 'preview':
			return { preview: args.source }
		case 'take':
			return { program: state.preview, preview: state.program, tally: { program: [state.preview], preview: [state.program] } }
		case 'program':
			return { program: args.source, preview: state.program }
		case 'cg': {
			const now = state.cg[args.layer].state === 'on'
			const on = args.on === 'toggle' ? !now : args.on
			return { cg: { ...state.cg, [args.layer]: { ...state.cg[args.layer], state: on ? 'on' : 'off' } } }
		}
		case 'moderatori':
			return { moderatori: args }
		case 'grading':
			return { grading: args }
		case 'crew':
			return { crew: args }
		case 'recording':
			return { recording: args.active ? { active: true, since: new Date(Date.now() - 65000).toISOString() } : { active: false } }
		default:
			return {}
	}
}

async function startFake(port = 0) {
	const fake = { state: firstState(), hellos: [], commands: [], stateRequests: 0, problems: [], refuse: {}, connections: 0 }
	const server = new WebSocketServer({ port, host: '127.0.0.1', path: '/api/v1/ws' })
	await new Promise((ok) => server.once('listening', ok))
	fake.port = server.address().port
	const all = (message) => {
		for (const c of server.clients) c.send(JSON.stringify(message))
	}
	fake.raw = (data) => server.clients.forEach((c) => c.send(data))
	fake.send = all
	fake.change = (set) => {
		fake.state = { ...fake.state, ...set, rev: fake.state.rev + 1 }
		all({ type: 'change', rev: fake.state.rev, set })
	}
	fake.cutOff = () => server.clients.forEach((c) => c.terminate())
	fake.stop = async () => {
		clearInterval(alive)
		fake.cutOff()
		await new Promise((ok) => server.close(ok))
	}
	const alive = setInterval(() => fake.noAlive || all({ type: 'alive', rev: fake.state.rev }), 40)
	server.on('connection', (socket) => {
		fake.connections++
		if (fake.mute) return
		socket.send(JSON.stringify({ type: 'state', state: fake.state }))
		socket.on('message', (data) => {
			const message = JSON.parse(data)
			if (message.type === 'hello') return fake.hellos.push(message.client)
			if (message.type === 'state') {
				fake.stateRequests++
				return socket.send(JSON.stringify({ type: 'state', state: fake.state }))
			}
			const allowed = COMMANDS[message.name]
			if (message.type !== 'command' || typeof message.id !== 'string' || !allowed || Object.keys(message.args).some((k) => !allowed.includes(k))) {
				return fake.problems.push(message)
			}
			fake.commands.push([message.name, message.args])
			if (fake.deaf) return
			if (fake.refuse[message.name]) return socket.send(JSON.stringify({ type: 'result', id: message.id, ok: false, error: fake.refuse[message.name] }))
			const set = effect(fake.state, message.name, message.args)
			if (Object.keys(set).length) fake.change(set)
			socket.send(JSON.stringify({ type: 'result', id: message.id, ok: true, rev: fake.state.rev, ...(fake.warning && { warning: fake.warning }) }))
		})
	})
	return fake
}

/** Wait until `check` holds; fails the test after 2 s. */
async function until(check, what = check.toString()) {
	const end = Date.now() + 2000
	while (!check()) {
		if (Date.now() > end) throw new Error(`not in time: ${what}`)
		await new Promise((ok) => setTimeout(ok, 5))
	}
}

module.exports = { startFake, until }
