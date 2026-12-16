'use strict'

/**
 * A real SSH server (ssh2's Server) on 127.0.0.1 for the tests: public-key auth
 * for one user, and an exec handler that records each command and answers with
 * the exit code / stderr the test asks for.
 */
const net = require('node:net')
const { Server, utils } = require('ssh2')

function newKeyPair() {
	return utils.generateKeyPairSync('ed25519')
}

async function startSshServer({ username = 'tester', clientPublicKey, exitCode = 0, stderr = '' } = {}) {
	const hostKey = newKeyPair().private
	const allowed = utils.parseKey(clientPublicKey)
	const state = { commands: [], exitCode, stderr, connections: 0, clients: new Set() }
	const server = new Server({ hostKeys: [hostKey] }, (client) => {
		state.connections++
		state.clients.add(client)
		client.on('close', () => state.clients.delete(client))
		client.on('error', () => {})
		client.on('authentication', (ctx) => {
			if (ctx.method !== 'publickey' || ctx.username !== username) return ctx.reject(['publickey'])
			const key = ctx.key
			if (key.algo !== allowed.type || !key.data.equals(allowed.getPublicSSH())) return ctx.reject(['publickey'])
			if (ctx.signature && !allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo)) return ctx.reject(['publickey'])
			ctx.accept()
		})
		client.on('session', (accept) => {
			const session = accept()
			session.on('exec', (acceptExec, _reject, info) => {
				const stream = acceptExec()
				state.commands.push(info.command)
				if (state.stderr) stream.stderr.write(state.stderr)
				stream.exit(state.exitCode)
				stream.end()
			})
		})
	})
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	state.port = server.address().port
	state.server = server
	state.dropClients = () => {
		for (const c of state.clients) c.end()
	}
	return state
}

async function stopSshServer(state) {
	state.dropClients()
	await new Promise((resolve) => state.server.close(() => resolve()))
}

/** A TCP port nothing listens on (bound once, then freed). */
async function freePort() {
	const s = net.createServer()
	await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve))
	const { port } = s.address()
	await new Promise((resolve) => s.close(resolve))
	return port
}

module.exports = { newKeyPair, startSshServer, stopSshServer, freePort }
