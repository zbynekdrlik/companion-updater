'use strict'

const { applyChange } = require('./state')

const CONNECT_TIMEOUT_MS = 3000
/** The mixer says `alive` every second; nothing for this long means the connection is dead. */
const SILENCE_MS = 3000
const RESULT_TIMEOUT_MS = 2000
const FIRST_RETRY_MS = 500
const MAX_RETRY_MS = 5000

/**
 * One WebSocket to vswitcher that comes back by itself. It holds the last whole
 * state and hands out the answers to commands.
 *
 * Commands are never queued: without a connection `command` refuses at once,
 * because a cut that arrives seconds late is worse than none.
 */
class Link {
	/**
	 * @param {object} o
	 * @param {string} o.url
	 * @param {string} o.client name for the mixer's log
	 * @param {(state: object) => void} o.onState whole new state, after every change
	 * @param {() => void} [o.onAlive] once a second
	 * @param {(why: string) => void} o.onDown a try failed or the connection ended
	 * @param {(message: string) => void} [o.onProblem] the mixer could not read a message of ours
	 */
	constructor(o) {
		this.o = { connectTimeoutMs: CONNECT_TIMEOUT_MS, silenceMs: SILENCE_MS, resultTimeoutMs: RESULT_TIMEOUT_MS, firstRetryMs: FIRST_RETRY_MS, maxRetryMs: MAX_RETRY_MS, ...o }
		this.state = null
		this.socket = null
		this.waiting = new Map()
		this.lastId = 0
		this.failures = 0
		this.closed = false
		this.askedState = false
	}

	open() {
		if (this.closed) return
		let socket
		try {
			socket = new WebSocket(this.o.url)
		} catch (err) {
			this.closed = true
			this.o.onDown(err.message)
			return
		}
		this.socket = socket
		this.watch(this.o.connectTimeoutMs, 'no answer')
		socket.onopen = () => {
			if (socket !== this.socket) return
			this.send({ type: 'hello', client: this.o.client })
		}
		socket.onmessage = (event) => {
			if (socket !== this.socket) return
			this.watch(this.o.silenceMs, 'silent')
			this.receive(event.data)
		}
		// `onclose` follows `onerror`, which carries no reason of its own.
		socket.onerror = () => {}
		socket.onclose = () => {
			if (socket === this.socket) this.down(this.state ? 'the connection ended' : 'no connection')
		}
	}

	close() {
		this.closed = true
		clearTimeout(this.retryTimer)
		this.drop('the connection was closed')
	}

	get connected() {
		return this.state !== null
	}

	/** Resolves with the mixer's answer; rejects when there is none. */
	command(name, args) {
		if (!this.connected) return Promise.reject(new Error('not connected'))
		const id = String(++this.lastId)
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.waiting.delete(id)
				reject(new Error(`no answer within ${this.o.resultTimeoutMs} ms`))
			}, this.o.resultTimeoutMs)
			this.waiting.set(id, { resolve, reject, timer })
			this.send({ type: 'command', id, name, args })
		})
	}

	send(message) {
		if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message))
	}

	receive(data) {
		let message
		try {
			message = JSON.parse(data)
		} catch {
			this.o.onProblem?.('a message that is not JSON')
			return
		}
		switch (message?.type) {
			case 'state':
				this.failures = 0
				this.askedState = false
				this.state = message.state
				this.o.onState(this.state)
				break
			case 'change':
				if (!this.state || message.rev <= this.state.rev) break
				if (message.rev !== this.state.rev + 1) {
					this.askState()
					break
				}
				this.state = applyChange(this.state, message)
				this.o.onState(this.state)
				break
			case 'result': {
				const wait = this.waiting.get(message.id)
				if (!wait) break
				this.waiting.delete(message.id)
				clearTimeout(wait.timer)
				wait.resolve(message)
				break
			}
			case 'alive':
				if (this.state && message.rev !== this.state.rev) this.askState()
				this.o.onAlive?.()
				break
			case 'error':
				this.o.onProblem?.(message.error?.message ?? 'unknown error')
				break
			default: // a newer mixer may say more
		}
	}

	/** Changes were missed: ask for the whole state, once. */
	askState() {
		if (this.askedState) return
		this.askedState = true
		this.send({ type: 'state' })
	}

	watch(ms, why) {
		clearTimeout(this.watchTimer)
		this.watchTimer = setTimeout(() => this.down(`${why} for ${ms} ms`), ms)
	}

	/** Let go of the socket and of everybody who waits for an answer. */
	drop(why) {
		clearTimeout(this.watchTimer)
		const socket = this.socket
		this.socket = null
		this.state = null
		this.askedState = false
		for (const { reject, timer } of this.waiting.values()) {
			clearTimeout(timer)
			reject(new Error(why))
		}
		this.waiting.clear()
		if (socket) socket.close()
	}

	down(why) {
		this.drop(why)
		if (this.closed) return
		const wait = Math.min(this.o.maxRetryMs, this.o.firstRetryMs * 2 ** this.failures++)
		this.retryTimer = setTimeout(() => this.open(), wait)
		this.o.onDown(why)
	}
}

module.exports = { Link }
