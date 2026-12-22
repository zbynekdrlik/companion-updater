'use strict'

const net = require('node:net')

/**
 * A network between the module and the mixer that can stall. As in a real
 * stall, what the client sent stays with the client's kernel: it still arrives
 * after a normal close, and is thrown away only when the client resets.
 */
async function startProxy(target) {
	const proxy = { stalled: false, open: 0, resets: 0 }
	const held = []
	const clients = new Set()
	const server = net.createServer((client) => {
		proxy.open++
		clients.add(client)
		const mixer = net.connect(target, '127.0.0.1')
		let waiting = []
		const release = () => {
			for (const chunk of waiting) mixer.write(chunk)
			waiting = []
		}
		held.push(release)
		client.on('data', (chunk) => (proxy.stalled ? waiting.push(chunk) : mixer.write(chunk)))
		mixer.on('data', (chunk) => proxy.stalled || client.write(chunk))
		client.on('error', () => {
			proxy.resets++
			waiting = []
			mixer.destroy()
		})
		client.on('close', () => {
			clients.delete(client)
			proxy.open--
		})
		mixer.on('error', () => client.destroy())
		mixer.on('close', () => client.destroy())
	})
	await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
	proxy.port = server.address().port
	proxy.resume = () => {
		proxy.stalled = false
		held.forEach((release) => release())
	}
	proxy.stop = () => {
		for (const client of clients) client.destroy()
		return new Promise((ok) => server.close(ok))
	}
	return proxy
}

module.exports = { startProxy }
