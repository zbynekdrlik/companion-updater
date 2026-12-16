'use strict'

const fs = require('node:fs')
const { InstanceBase, InstanceStatus, Regex, runEntrypoint } = require('@companion-module/base')
const { Client } = require('ssh2')
const { scrub } = require('./lib/redact')

/** Reconnect waits double after each failure, from 1 s up to 30 s, and reset after a good connection. */
const RECONNECT_MIN_MS = 1000
const RECONNECT_MAX_MS = 30000
/** stderr of a command is logged, cut to this many characters. */
const STDERR_MAX = 300

/**
 * SSH with key authentication for Companion.
 *
 * Replaces generic-ssh 1.4.0, which logs its whole client config (the private
 * key included) on every connection error (bitfocus/companion-module-generic-ssh#25,
 * companion-updater#95). This module never logs the config or the key: every log
 * line goes through scrub() with the loaded key as a known secret.
 */
class SshSimpleInstance extends InstanceBase {
	async init(config) {
		this.config = config
		this.client = null
		this.ready = false
		this.key = null
		this.timer = null
		this.delay = RECONNECT_MIN_MS
		this.lastProblem = null
		this.closing = false
		this.setActionDefinitions(this.actionDefinitions())
		this.connect()
	}

	say(level, message) {
		this.log(level, scrub(message, this.key ? [this.key] : []))
	}

	target() {
		const c = this.config || {}
		return `${String(c.username || '').trim()}@${String(c.host || '').trim()}:${Number(c.port) || 22}`
	}

	connect() {
		this.dropClient()
		if (this.closing) return
		const c = this.config || {}
		const host = String(c.host || '').trim()
		const username = String(c.username || '').trim()
		const keyPath = String(c.keyPath || '').trim()
		if (!host || !username || !keyPath) {
			this.updateStatus(InstanceStatus.BadConfig, 'Set host, user and key file')
			return
		}
		try {
			this.key = fs.readFileSync(keyPath, 'utf8')
		} catch (err) {
			// only the error code and the path, never the file content
			this.problem(InstanceStatus.BadConfig, `key file ${keyPath} not readable (${err.code || 'error'})`)
			this.schedule(RECONNECT_MAX_MS)
			return
		}

		const client = new Client()
		this.client = client
		let failure = null
		client.on('ready', () => {
			if (this.client !== client) return
			this.ready = true
			this.delay = RECONNECT_MIN_MS
			this.lastProblem = null
			this.updateStatus(InstanceStatus.Ok)
			this.say('info', `Connected to ${this.target()}`)
		})
		client.on('error', (err) => {
			failure = err.level === 'client-authentication' ? 'authentication failed (key not accepted)' : err.message
		})
		client.on('close', () => {
			if (this.client !== client) return
			const wasReady = this.ready
			this.ready = false
			this.client = null
			if (this.closing) return
			if (wasReady && !failure) failure = 'connection closed'
			this.problem(InstanceStatus.ConnectionFailure, failure || 'connection closed')
			this.schedule(this.delay)
			this.delay = Math.min(this.delay * 2, RECONNECT_MAX_MS)
		})
		this.updateStatus(InstanceStatus.Connecting)
		try {
			client.connect({
				host,
				port: Number(c.port) || 22,
				username,
				privateKey: this.key,
				keepaliveInterval: Number(c.keepaliveInterval) || 0,
				readyTimeout: Number(c.readyTimeout) || 20000,
			})
		} catch (err) {
			// e.g. a key file ssh2 cannot parse; its message is scrubbed like every line
			this.client = null
			this.problem(InstanceStatus.BadConfig, `cannot connect: ${err.message}`)
			this.schedule(RECONNECT_MAX_MS)
		}
	}

	/** Log a problem once (not on every retry), always show it in the status. */
	problem(status, message) {
		const text = scrub(message, this.key ? [this.key] : [])
		this.updateStatus(status, text)
		if (this.lastProblem !== text) {
			this.say('warn', `${this.target()} not reachable: ${text}`)
			this.lastProblem = text
		}
	}

	schedule(ms) {
		clearTimeout(this.timer)
		this.timer = setTimeout(() => {
			this.timer = null
			this.connect()
		}, ms)
	}

	dropClient() {
		const client = this.client
		this.client = null
		this.ready = false
		if (client) {
			client.removeAllListeners('ready')
			client.on('error', () => {})
			client.end()
		}
	}

	/** Run one command; resolves with the exit code (null when it could not run). */
	run(cmd) {
		const what = `Command "${cmd}" on ${this.target()}`
		const client = this.client
		if (!client || !this.ready) {
			this.say('error', `${what}: not sent, not connected`)
			return Promise.resolve(null)
		}
		return new Promise((resolve) => {
			client.exec(cmd, (err, stream) => {
				if (err) {
					this.say('error', `${what} failed: ${err.message}`)
					resolve(null)
					return
				}
				let stderr = ''
				stream.on('data', () => {})
				stream.stderr.on('data', (d) => {
					if (stderr.length < STDERR_MAX) stderr += d.toString()
				})
				stream.on('close', (code) => {
					const tail = stderr.trim() ? `; stderr: ${stderr.trim().slice(0, STDERR_MAX)}` : ''
					if (code === 0) this.say('info', `${what}: done${tail}`)
					else this.say('error', `${what}: exit code ${code ?? 'none (connection dropped)'}${tail}`)
					resolve(code ?? null)
				})
			})
		})
	}

	actionDefinitions() {
		return {
			exec: {
				name: 'Run a command',
				options: [{ id: 'cmd', type: 'textinput', label: 'Command', useVariables: true }],
				callback: async (event, context) => {
					const cmd = String(await context.parseVariablesInString(String(event.options.cmd || ''))).trim()
					if (!cmd) {
						this.say('error', `Command on ${this.target()}: empty, nothing sent`)
						return
					}
					await this.run(cmd)
				},
			},
		}
	}

	async configUpdated(config) {
		this.config = config
		this.delay = RECONNECT_MIN_MS
		this.lastProblem = null
		clearTimeout(this.timer)
		this.timer = null
		this.connect()
	}

	async destroy() {
		this.closing = true
		clearTimeout(this.timer)
		this.timer = null
		this.dropClient()
		this.key = null
	}

	getConfigFields() {
		return [
			{ type: 'textinput', id: 'host', label: 'Host (DNS name)', width: 8, regex: Regex.HOSTNAME },
			{ type: 'number', id: 'port', label: 'Port', width: 4, min: 1, max: 65535, default: 22 },
			{ type: 'textinput', id: 'username', label: 'User', width: 6 },
			{ type: 'textinput', id: 'keyPath', label: 'Private key file on the Companion machine (full path)', width: 6 },
			{ type: 'number', id: 'keepaliveInterval', label: 'Keepalive in ms (0 = off)', width: 6, min: 0, max: 600000, default: 30000 },
			{ type: 'number', id: 'readyTimeout', label: 'Handshake timeout in ms', width: 6, min: 1000, max: 120000, default: 20000 },
		]
	}
}

runEntrypoint(SshSimpleInstance, [])

module.exports = { SshSimpleInstance, RECONNECT_MIN_MS, RECONNECT_MAX_MS }
