'use strict'

const { WebSocketServer } = require('ws')

/**
 * A real WebSocket server that talks like streamer's API v1 (zbynekdrlik/streamer
 * docs/API.md, 0.15.1 of 2026-12-30): the whole state first, `change` before the
 * `result` of the command that made it, `alive`, and `people_only` for PRO unless
 * the client said that it is `companion`.
 */

/** Command name -> its arguments. A command outside this list fails the test that sent it. */
const COMMANDS = {
	preview: ['source'],
	take: ['kind', 'durationMs'],
	program: ['source', 'kind', 'durationMs'],
	broadcast: ['on'],
	recording: ['on'],
}

function firstState() {
	return {
		api: 1,
		version: '0.15.1',
		box: 'stream-test',
		rev: 10,
		atMs: 1798633508476,
		program: 'pre',
		preview: 'post',
		transition: { active: false, kind: 'cut', durationMs: 0 },
		fadeMs: 2000,
		sources: [
			{ id: 'pre', name: 'PRE', signal: 'ok' },
			{ id: 'pro', name: 'PRO', signal: 'ok' },
			{ id: 'post', name: 'POST', signal: 'lost' },
			{ id: 'test', name: 'TEST', signal: 'off' },
		],
		broadcast: { on: false, state: 'off', to: '127.0.0.1:1234' },
		recording: { on: false, state: 'off', fitsHours: 15 },
		alerts: [],
	}
}

function effect(state, name, args) {
	const fade = { transition: { active: args.kind === 'fade', kind: args.kind, durationMs: args.durationMs ?? 2000 } }
	switch (name) {
		case 'preview':
			return args.source === state.program ? {} : { preview: args.source }
		case 'take':
			return { program: state.preview, preview: state.program, ...fade }
		case 'program':
			return args.source === state.program ? {} : { program: args.source, preview: state.program, ...fade }
		case 'broadcast':
			return { broadcast: { ...state.broadcast, on: args.on, state: args.on ? 'live' : 'off' } }
		case 'recording':
			return { recording: { ...state.recording, on: args.on, state: args.on ? 'writing' : 'off', sinceMs: Date.now() - 65000 } }
	}
}

async function startFake(port = 0) {
	const fake = { state: firstState(), hellos: [], commands: [], problems: [] }
	const server = new WebSocketServer({ port, host: '127.0.0.1', path: '/api/v1/ws' })
	await new Promise((ok) => server.once('listening', ok))
	fake.port = server.address().port
	const all = (message) => {
		for (const c of server.clients) c.send(JSON.stringify(message))
	}
	fake.change = (set) => {
		fake.state = { ...fake.state, ...set, rev: fake.state.rev + 1 }
		all({ type: 'change', rev: fake.state.rev, set })
	}
	fake.cutOff = () => server.clients.forEach((c) => c.terminate())
	const alive = setInterval(() => all({ type: 'alive', rev: fake.state.rev }), 40)
	fake.stop = async () => {
		clearInterval(alive)
		fake.cutOff()
		await new Promise((ok) => server.close(ok))
	}
	server.on('connection', (socket) => {
		let client
		socket.send(JSON.stringify({ type: 'state', state: fake.state }))
		socket.on('message', (data) => {
			const message = JSON.parse(data)
			if (message.type === 'hello') {
				client = message.client
				return fake.hellos.push(client)
			}
			const allowed = COMMANDS[message.name]
			if (message.type !== 'command' || typeof message.id !== 'string' || !allowed || Object.keys(message.args).some((k) => !allowed.includes(k))) {
				return fake.problems.push(message)
			}
			fake.commands.push([message.name, message.args])
			const answer = (rest) => socket.send(JSON.stringify({ type: 'result', id: message.id, ...rest }))
			if (client !== 'companion' && message.args.source === 'pro') return answer({ ok: false, error: { code: 'people_only', message: 'this client is a tool' } })
			if (message.args.kind === 'fade' && fake.state.transition.active) return answer({ ok: false, error: { code: 'transition_active', message: 'a fade is running' } })
			const set = effect(fake.state, message.name, message.args)
			if (Object.keys(set).length) fake.change(set)
			const onAir = fake.state.sources.find((s) => s.id === fake.state.program)
			answer({ ok: true, rev: fake.state.rev, ...(message.name === 'program' && onAir.signal !== 'ok' && { warning: 'no_signal' }) })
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
