'use strict'

const { WebSocketServer } = require('ws')

/**
 * A real WebSocket server that talks like wall-server 2.0.0 (wall-bridge, read live on
 * 2027-01-01): the whole state first, `change` before the `result` of the command that
 * made it, `alive`, and a refusal for a scene that is not there or while the wall is off.
 */

function firstState() {
	const scene = (key, name) => ({ key, scene: { name, fade: 1.5, order: 10, element: [] } })
	return {
		rev: 102,
		version: '2.0.0',
		isOff: false,
		on: null,
		coming: null,
		scenes: [scene('yt-fast', 'Yt Fast'), scene('zbierka', 'Zbierka'), scene('kazen', 'Kázeň')],
		days: {},
		media: [],
		troubles: [],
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
	/** The error of a command, or null when it was done. */
	const act = (name, args) => {
		if (fake.state.isOff) return { code: 'off', message: 'the wall is off' }
		if (name === 'again') {
			if (fake.state.on) fake.change({ on: { ...fake.state.on, isBehind: false } })
			return null
		}
		if (!fake.state.scenes.some((s) => s.key === args.scene)) return { code: 'not_found', message: `there is no scene "${args.scene}"` }
		fake.change({ coming: args.scene })
		return null
	}
	/** The films of the scene that comes are open. */
	fake.arrive = () => fake.change({ on: { scene: fake.state.coming, day: '2027-01-03', isBehind: false }, coming: null })
	server.on('connection', (socket) => {
		socket.send(JSON.stringify({ type: 'state', state: fake.state }))
		socket.on('message', (data) => {
			const message = JSON.parse(data)
			if (message.type === 'hello') return fake.hellos.push(message.client)
			const args = { start: 'scene', again: '' }[message.name]
			if (message.type !== 'command' || typeof message.id !== 'string' || args === undefined || Object.keys(message.args).join() !== args) {
				return fake.problems.push(message)
			}
			fake.commands.push([message.name, message.args])
			const error = act(message.name, message.args)
			socket.send(JSON.stringify({ type: 'result', id: message.id, ...(error ? { ok: false, error } : { ok: true, rev: fake.state.rev }) }))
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
