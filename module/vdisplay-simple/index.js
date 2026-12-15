'use strict'

const { InstanceBase, InstanceStatus, Regex, combineRgb, runEntrypoint } = require('@companion-module/base')
const { VdisplayClient, StaleConfigError } = require('./lib/client')
const v = require('./lib/vdisplay')

/** vdisplay rates its health over 1 s periods; a 2 s poll shows every change without load. */
const POLL_INTERVAL_MS = 2000
/** The NDI source list for the pickers: a listing runs an NDI find, so not on every poll. */
const SOURCES_INTERVAL_MS = 30000
const DEFAULT_PORT = 8790
const MODULE_VERSION = require('./package.json').version
/** A PUT that meets 412 (changed elsewhere) reads the config again and retries this many times. */
const STALE_RETRIES = 3

class VdisplaySimpleInstance extends InstanceBase {
	constructor(internal) {
		super(internal)
		this.client = null
		this.pollTimer = null
		this.sourcesTimer = null
		this.pollRun = null
		this.statusTimeoutMs = undefined // library defaults (tests shorten or lengthen them)
		this.sourcesTimeoutMs = undefined
		this.writeTimeoutMs = undefined
		this.pollFailures = 0
		this.lastHealth = null
		this.lastServiceHealth = null
		this.status = null
		this.sources = []
		this.sourcesKey = ''
		/** Last press wins: only the newest waiting press runs after the one being written. */
		/** Waiting presses by target (screen key in lower case, '*' = every screen). */
		this.pending = new Map()
		this.writing = null
	}

	async init(config) {
		this.config = config
		this.setActionDefinitions(this.actionDefinitions())
		this.setFeedbackDefinitions(this.feedbackDefinitions())
		this.setVariableDefinitions(this.variableDefinitions())
		this.start()
	}

	async configUpdated(config) {
		this.config = config
		this.start()
	}

	async destroy() {
		this.stop()
		this.client = null
		for (const job of this.pending.values()) {
			this.log('info', `Set source ${v.sourceText(job.source)} on ${job.screen || 'every screen'}: not sent, the connection is closing`)
			job.resolve()
		}
		this.pending.clear()
	}

	getConfigFields() {
		return [
			{
				type: 'textinput',
				id: 'host',
				label: 'vdisplay host (DNS name, no http:// or port), e.g. besiedka.lan',
				width: 6,
				default: 'besiedka.lan',
				regex: Regex.HOSTNAME,
			},
			{
				type: 'number',
				id: 'port',
				label: 'vdisplay port',
				width: 3,
				default: DEFAULT_PORT,
				min: 1,
				max: 65535,
			},
			{
				type: 'textinput',
				id: 'screen',
				label: 'Screen (HDMI connector key, e.g. HDMI-A-1); empty = every screen, variables show the first enabled one',
				width: 12,
				default: '',
			},
		]
	}

	baseUrl() {
		return `http://${String(this.config.host || '').trim()}:${this.config.port || DEFAULT_PORT}`
	}

	start() {
		this.stop()
		this.status = null
		this.pollFailures = 0
		this.lastHealth = null
		this.lastServiceHealth = null
		const host = String(this.config.host || '').trim()
		if (!host) {
			this.client = null
			this.updateStatus(InstanceStatus.BadConfig, 'Set the vdisplay host')
			this.publish()
			return
		}
		this.client = new VdisplayClient({
			baseUrl: this.baseUrl(),
			userAgent: `companion vdisplay-simple/${MODULE_VERSION} (${this.label || 'connection'})`,
			statusTimeoutMs: this.statusTimeoutMs,
			sourcesTimeoutMs: this.sourcesTimeoutMs,
			writeTimeoutMs: this.writeTimeoutMs,
		})
		this.log('info', `vdisplay at ${this.client.baseUrl}, screen ${String(this.config.screen || '').trim() || '(every screen)'}`)
		this.updateStatus(InstanceStatus.Connecting)
		this.poll()
		this.pollTimer = setInterval(() => this.poll(), POLL_INTERVAL_MS)
		this.sourcesTimer = setInterval(() => this.refreshSources(), SOURCES_INTERVAL_MS)
	}

	stop() {
		if (this.pollTimer) clearInterval(this.pollTimer)
		if (this.sourcesTimer) clearInterval(this.sourcesTimer)
		this.pollTimer = null
		this.sourcesTimer = null
	}

	/** One GET /api/status; never throws. A poll already running for the same client is shared. */
	poll() {
		const client = this.client
		if (!client) return Promise.resolve()
		if (this.pollRun && this.pollRun.client === client) return this.pollRun.promise
		const promise = this.runPoll(client).finally(() => {
			if (this.pollRun && this.pollRun.client === client) this.pollRun = null
		})
		this.pollRun = { client, promise }
		return promise
	}

	async runPoll(client) {
		try {
			const status = await client.status()
			if (client !== this.client) return
			const first = this.lastHealth !== 'ok'
			this.status = status
			this.pollFailures = 0
			if (first) {
				const screens = v.screenKeys(status)
					.map((k) => `${k}=${v.screenView(status, k).active}`)
					.join(', ')
				this.log('info', `Connected to vdisplay ${status.version ?? '?'} at ${client.baseUrl}: health ${status.health}; screens ${screens || 'none'}`)
				this.lastHealth = 'ok'
				this.refreshSources()
			}
			this.reportServiceHealth(status)
			this.publish()
		} catch (err) {
			if (client !== this.client) return
			this.pollFailures++
			// One missed poll is not an outage; the values stay as they were.
			if (this.pollFailures < 2 && this.lastHealth === 'ok') {
				this.log('debug', `Poll missed once (${err.message}); not reporting yet`)
				return
			}
			if (this.lastHealth !== err.message) this.log('warn', `vdisplay not reachable: ${err.message}`)
			this.lastHealth = err.message
			this.lastServiceHealth = null
			this.status = null
			this.updateStatus(InstanceStatus.ConnectionFailure, err.message)
			this.publish()
		}
	}

	/** Companion's status: ok when vdisplay says ok, a warning with its problems otherwise. */
	reportServiceHealth(status) {
		const problems = Array.isArray(status.problems) ? status.problems.join('; ') : ''
		const key = `${status.health}|${problems}`
		if (key === this.lastServiceHealth) return
		this.lastServiceHealth = key
		if (status.health === 'ok') {
			this.updateStatus(InstanceStatus.Ok)
			this.log('info', 'vdisplay health ok')
		} else {
			this.updateStatus(InstanceStatus.UnknownWarning, `${status.health}: ${problems || 'no detail'}`)
			this.log('warn', `vdisplay health ${status.health}: ${problems || 'no detail'}`)
		}
	}

	/** GET /api/sources for the source picker; a failure keeps the old list. */
	async refreshSources() {
		const client = this.client
		if (!client) return
		try {
			const names = v.sourceNames(await client.sources())
			if (client !== this.client) return
			const key = names.join('\n')
			if (key === this.sourcesKey) return
			this.sourcesKey = key
			this.sources = names
			this.log('debug', `NDI sources seen by vdisplay: ${names.join(', ') || 'none'}`)
			this.setActionDefinitions(this.actionDefinitions())
			this.setFeedbackDefinitions(this.feedbackDefinitions())
		} catch (err) {
			if (client !== this.client) return
			this.log('debug', `NDI source list not read: ${err.message}`)
		}
	}

	variableDefinitions() {
		return [
			{ variableId: 'activeSourceName', name: 'NDI source playing now on the shown screen' },
			{ variableId: 'configuredSource', name: 'NDI source set in the config for the shown screen ((default) = fleet default)' },
			{ variableId: 'connected', name: 'NDI connected on the shown screen (yes/no)' },
			{ variableId: 'screen', name: 'The shown screen (HDMI connector key)' },
			{ variableId: 'health', name: 'vdisplay health (ok/warn/bad)' },
			{ variableId: 'problems', name: 'vdisplay problems (one line)' },
			{ variableId: 'version', name: 'vdisplay version' },
		]
	}

	shownScreen() {
		return this.status ? v.shownScreen(this.status, this.config.screen) : undefined
	}

	/** Push every variable and re-check every feedback. Without a status everything is '-'. */
	publish() {
		const status = this.status
		const view = v.screenView(status, this.shownScreen())
		this.setVariableValues({
			activeSourceName: view.active,
			configuredSource: view.configured,
			connected: view.connected,
			screen: view.screen,
			health: status ? String(status.health) : '-',
			problems: status && Array.isArray(status.problems) && status.problems.length ? status.problems.join('; ') : '-',
			version: status ? String(status.version ?? '-') : '-',
		})
		this.checkFeedbacks()
	}

	/**
	 * Queue a source change. The last press wins PER TARGET (a screen key, or
	 * every screen): a press waiting behind a write is replaced by a newer one
	 * for the same target; presses for other targets keep their turn. A press
	 * belongs to the client (host) of the moment it was made. Resolves when
	 * this press is written, skipped or replaced.
	 */
	setSource(sourceText, screenText) {
		const screen = String(screenText ?? '').trim() || String(this.config.screen || '').trim()
		const job = { source: v.sourceValue(sourceText), screen, client: this.client, target: screen.toLowerCase() || '*' }
		const waiting = this.pending.get(job.target)
		if (waiting) {
			this.log('info', `Set source ${v.sourceText(waiting.source)} on ${screen || 'every screen'}: replaced by a newer press (${v.sourceText(job.source)}) before it was sent`)
			this.pending.delete(job.target)
			waiting.resolve()
		}
		const done = new Promise((resolve) => (job.resolve = resolve))
		this.pending.set(job.target, job) // re-inserted at the end: presses keep their order
		if (!this.writing) this.writing = this.drain()
		return done
	}

	async drain() {
		try {
			while (this.pending.size > 0) {
				const [target, job] = this.pending.entries().next().value
				this.pending.delete(target)
				await this.writeSource(job)
				job.resolve()
			}
		} finally {
			this.writing = null
		}
	}

	/** A poll that starts after now: one already running may have left before a write. */
	async freshPoll() {
		if (this.pollRun) await this.pollRun.promise
		return this.poll()
	}

	/** GET the config, change only video.ndi_source, PUT it with If-Match; on 412 read again. Never throws. */
	async writeSource({ source, screen, client }) {
		const what = `Set source ${v.sourceText(source)} on ${screen || 'every screen'}`
		if (!client) {
			this.log('error', `${what}: vdisplay host is not configured`)
			return
		}
		if (client !== this.client) {
			this.log('warn', `${what}: not sent, the connection changed to ${this.client ? this.client.baseUrl : 'no host'} after the press (was ${client.baseUrl})`)
			return
		}
		const started = performance.now()
		for (let attempt = 1; attempt <= STALE_RETRIES + 1; attempt++) {
			try {
				const { config, etag } = await client.config()
				const keys = v.targetScreens(config, screen)
				const next = v.withSource(config, keys, source)
				if (!next) {
					this.log('info', `${what}: already set (${keys.join(', ')}); nothing sent`)
					return
				}
				const before = keys.map((k) => `${k}=${v.sourceText(config.screens[k].video ? config.screens[k].video.ndi_source : null)}`).join(', ')
				await client.putConfig(next, etag)
				this.log('info', `${what}: ${before} -> ${v.sourceText(source)} (${Math.round(performance.now() - started)} ms)`)
				await this.freshPoll()
				return
			} catch (err) {
				if (err instanceof StaleConfigError && attempt <= STALE_RETRIES) {
					this.log('warn', `${what}: the config changed elsewhere meanwhile (${err.message}); reading it again (try ${attempt + 1})`)
					continue
				}
				// A PUT that timed out may still have been applied: show what the box says now.
				this.log('error', `${what} failed: ${err.message}; re-reading the status`)
				await this.freshPoll()
				return
			}
		}
	}

	sourceChoices() {
		return [{ id: v.DEFAULT_SOURCE, label: '(default) = the fleet default source' }, ...this.sources.map((n) => ({ id: n, label: n }))]
	}

	actionDefinitions() {
		return {
			set_source: {
				name: 'Set NDI source',
				description: 'Sets the NDI source the screen shows (the exact NDI name). The connection\'s screen, or every screen, unless the action names one.',
				options: [
					{
						type: 'dropdown',
						id: 'source',
						label: 'NDI source (pick, or type the exact name)',
						default: this.sources[0] || v.DEFAULT_SOURCE,
						choices: this.sourceChoices(),
						allowCustom: true,
					},
					{
						type: 'textinput',
						id: 'screen',
						label: 'Screen (empty = the connection\'s screen setting)',
						default: '',
						useVariables: true,
					},
				],
				callback: async (action, context) => {
					const source = await context.parseVariablesInString(String(action.options.source ?? ''))
					const screen = await context.parseVariablesInString(String(action.options.screen ?? ''))
					await this.setSource(source, screen)
				},
			},
		}
	}

	feedbackDefinitions() {
		return {
			source_active: {
				type: 'boolean',
				name: 'NDI source is playing',
				description: 'True when the shown screen (or the one named) plays this NDI source now.',
				defaultStyle: { bgcolor: combineRgb(0, 120, 0), color: combineRgb(255, 255, 255) },
				options: [
					{
						type: 'dropdown',
						id: 'source',
						label: 'NDI source',
						default: this.sources[0] || '',
						choices: this.sources.map((n) => ({ id: n, label: n })),
						allowCustom: true,
					},
					{
						type: 'textinput',
						id: 'screen',
						label: 'Screen (empty = the shown screen)',
						default: '',
						useVariables: true,
					},
				],
				callback: async (feedback, context) => {
					if (!this.status) return false
					const wanted = (await context.parseVariablesInString(String(feedback.options.screen ?? ''))).trim()
					const key = wanted ? v.findScreenKey(this.status, wanted) : this.shownScreen()
					const source = String(feedback.options.source ?? '').trim()
					return Boolean(key && source) && v.screenView(this.status, key).active === source
				},
			},
		}
	}
}

module.exports = { VdisplaySimpleInstance, POLL_INTERVAL_MS, SOURCES_INTERVAL_MS, STALE_RETRIES }

runEntrypoint(VdisplaySimpleInstance, [])
