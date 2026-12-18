'use strict'

const { InstanceBase, InstanceStatus, Regex, combineRgb, runEntrypoint } = require('@companion-module/base')
const { SongPlayerClient, TRANSPORT } = require('./lib/client')
const sp = require('./lib/songplayer')

const DEFAULT_PORT = 8920
/** SongPlayer has no program push yet (songplayer#410): poll, at most 4 Hz. */
const DEFAULT_POLL_MS = 500
const MIN_POLL_MS = 250
/** The playlist list (names, scenes) changes rarely. */
const PLAYLISTS_INTERVAL_MS = 30000
/** While SongPlayer does not answer, polls back off up to this. */
const MAX_BACKOFF_MS = 5000
const MODULE_VERSION = require('./package.json').version

class SongPlayerSimpleInstance extends InstanceBase {
	constructor(internal) {
		super(internal)
		this.client = null
		this.pollTimer = null
		this.playlistsTimer = null
		this.pollRun = null
		this.playlistsRun = null
		this.readTimeoutMs = undefined // library defaults (tests shorten them)
		this.writeTimeoutMs = undefined
		this.program = null
		this.playlists = []
		this.sources = sp.allSources([])
		this.sourcesKey = ''
		this.previewId = null
		this.failures = 0
		this.nextPollAt = 0
		this.lastHealth = null
	}

	async init(config) {
		this.config = config
		this.defineAll()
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
	}

	getConfigFields() {
		return [
			{
				type: 'textinput',
				id: 'host',
				label: 'SongPlayer host (DNS name, no http:// or port), e.g. resolume-snv.lan',
				width: 6,
				default: 'resolume-snv.lan',
				regex: Regex.HOSTNAME,
			},
			{ type: 'number', id: 'port', label: 'HTTP port', width: 3, default: DEFAULT_PORT, min: 1, max: 65535 },
			{ type: 'number', id: 'pollMs', label: 'Program poll (ms, at least 250)', width: 3, default: DEFAULT_POLL_MS, min: MIN_POLL_MS, max: 10000 },
		]
	}

	pollMs() {
		const ms = Number(this.config.pollMs)
		return Number.isFinite(ms) && ms >= MIN_POLL_MS ? ms : DEFAULT_POLL_MS
	}

	start() {
		this.stop()
		this.program = null
		this.failures = 0
		this.nextPollAt = 0
		this.lastHealth = null
		const host = String(this.config.host || '').trim()
		if (!host) {
			this.client = null
			this.updateStatus(InstanceStatus.BadConfig, 'Set the SongPlayer host')
			this.publish()
			return
		}
		this.client = new SongPlayerClient({
			baseUrl: `http://${host}:${this.config.port || DEFAULT_PORT}`,
			userAgent: `companion songplayer-simple/${MODULE_VERSION} (${this.label || 'connection'})`,
			readTimeoutMs: this.readTimeoutMs,
			writeTimeoutMs: this.writeTimeoutMs,
		})
		this.log('info', `SongPlayer at ${this.client.baseUrl}, program poll ${this.pollMs()} ms`)
		this.updateStatus(InstanceStatus.Connecting)
		this.poll()
		this.pollTimer = setInterval(() => this.poll(), this.pollMs())
		this.playlistsTimer = setInterval(() => this.refreshPlaylists(), PLAYLISTS_INTERVAL_MS)
	}

	stop() {
		if (this.pollTimer) clearInterval(this.pollTimer)
		if (this.playlistsTimer) clearInterval(this.playlistsTimer)
		this.pollTimer = null
		this.playlistsTimer = null
	}

	/** Back-off after n failures in a row: 0, 500, 1000, 2000, 4000, 5000 ms. */
	static backoffMs(failures) {
		if (failures <= 0) return 0
		return Math.min(MAX_BACKOFF_MS, 250 * 2 ** failures)
	}

	/** One GET /program; never throws. One in flight per client; skipped while backing off. */
	poll({ force = false } = {}) {
		const client = this.client
		if (!client) return Promise.resolve()
		if (this.pollRun && this.pollRun.client === client) return this.pollRun.promise
		if (!force && performance.now() < this.nextPollAt) return Promise.resolve()
		const promise = this.runPoll(client).finally(() => {
			if (this.pollRun && this.pollRun.client === client) this.pollRun = null
		})
		this.pollRun = { client, promise }
		return promise
	}

	async runPoll(client) {
		try {
			const program = await client.program()
			if (client !== this.client) return
			this.failures = 0
			this.nextPollAt = 0
			if (this.lastHealth !== 'ok') {
				this.lastHealth = 'ok'
				this.updateStatus(InstanceStatus.Ok)
				await this.refreshPlaylists()
				if (client !== this.client) return
				this.log('info', `Connected to SongPlayer at ${client.baseUrl}: program ${sp.labelOf(program.source, this.sources)}, ${this.playlists.length} playlists`)
			}
			this.program = program
			this.publish()
		} catch (err) {
			if (client !== this.client) return
			this.failures++
			this.nextPollAt = performance.now() + SongPlayerSimpleInstance.backoffMs(this.failures)
			// One missed poll is not an outage; the values stay as they were.
			if (this.failures < 2 && this.lastHealth === 'ok') {
				this.log('debug', `Poll missed once (${err.message}); not reporting yet`)
				return
			}
			// Warn once per outage; the cause may flip (timeout / EHOSTUNREACH) while the host is off.
			const down = this.lastHealth !== null && this.lastHealth !== 'ok'
			if (!down) this.log('warn', `SongPlayer not reachable: ${err.message}`)
			else if (this.lastHealth !== err.message) this.log('debug', `Still not reachable: ${err.message}`)
			this.lastHealth = err.message
			this.program = null
			this.updateStatus(InstanceStatus.ConnectionFailure, err.message)
			this.publish()
		}
	}

	/** GET /playlists; a failure keeps the old list. One in flight per client. */
	refreshPlaylists() {
		const client = this.client
		if (!client) return Promise.resolve()
		if (this.playlistsRun && this.playlistsRun.client === client) return this.playlistsRun.promise
		const promise = (async () => {
			try {
				const playlists = await client.playlists()
				if (client !== this.client) return
				this.playlists = playlists
				this.sources = sp.allSources(playlists)
				const key = this.sources.map((s) => `${s.id}:${s.scene}:${s.name}`).join('\n')
				if (key !== this.sourcesKey) {
					this.sourcesKey = key
					this.log('debug', `Sources: ${this.sources.map((s) => `${s.scene}=${s.id}`).join(', ')}`)
					this.defineAll()
				}
			} catch (err) {
				if (client !== this.client) return
				this.log('debug', `Playlists not read: ${err.message}`)
			}
		})().finally(() => {
			if (this.playlistsRun && this.playlistsRun.client === client) this.playlistsRun = null
		})
		this.playlistsRun = { client, promise }
		return promise
	}

	defineAll() {
		this.setActionDefinitions(this.actionDefinitions())
		this.setFeedbackDefinitions(this.feedbackDefinitions())
	}

	variableDefinitions() {
		return [
			{ variableId: 'program', name: 'Source on program (scene name)' },
			{ variableId: 'previous', name: 'Source on program before it' },
			{ variableId: 'preview', name: 'Source picked for Take (this connection)' },
			{ variableId: 'on_air_title', name: 'Title of the item on air' },
			{ variableId: 'on_air_position', name: 'Position of the item on air (m:ss)' },
			{ variableId: 'fading', name: 'A fade is running (yes/no)' },
			{ variableId: 'connected', name: 'SongPlayer answers (yes/no)' },
		]
	}

	publish() {
		this.setVariableValues(sp.variables(this.program, this.sources, this.previewId))
		this.checkFeedbacks()
	}

	/** The source a key's text names; reads the playlists once when it is not known yet. */
	async resolve(text) {
		let source = sp.resolveSource(text, this.sources)
		if (!source && this.client) {
			await this.refreshPlaylists()
			source = sp.resolveSource(text, this.sources)
		}
		return source
	}

	/** Cut the program to the source a key names. Never throws; a refusal is logged with SongPlayer's reason. */
	async cut(text, what = 'Cut') {
		const client = this.client
		if (!client) {
			this.log('error', `${what} ${text}: SongPlayer host is not configured`)
			return false
		}
		const source = await this.resolve(text)
		if (!source) {
			this.log('error', `${what} ${text}: no such source (known: ${this.sources.map((s) => s.scene).join(', ')})`)
			return false
		}
		const started = performance.now()
		try {
			const program = await client.cut(source.id)
			if (client !== this.client) return false
			this.program = program
			this.log('info', `${what} ${source.scene} (${source.id}): program ${sp.labelOf(program.source, this.sources)} (${Math.round(performance.now() - started)} ms)`)
			this.publish()
			return true
		} catch (err) {
			if (client !== this.client) return false
			if (err.status === 409) {
				const reason = err.body && typeof err.body === 'object' ? err.body.reason : undefined
				this.log('warn', `${what} ${source.scene} (${source.id}) refused${reason ? ` [${reason}]` : ''}: ${err.message}`)
			} else {
				this.log('error', `${what} ${source.scene} (${source.id}) failed: ${err.message}`)
			}
			await this.poll({ force: true })
			return false
		}
	}

	async preview(text) {
		const source = await this.resolve(text)
		if (!source) {
			this.log('error', `Preview ${text}: no such source`)
			return
		}
		this.previewId = source.id
		this.log('info', `Preview ${source.scene} (${source.id})`)
		this.publish()
	}

	async take() {
		if (this.previewId === null) {
			this.log('warn', 'Take: nothing in preview')
			return
		}
		const label = sp.labelOf(this.previewId, this.sources)
		await this.cut(String(this.previewId), 'Take')
		if (this.program && this.program.source === this.previewId) this.log('debug', `Take ${label} done`)
	}

	async playlistCommand(text, verb) {
		const client = this.client
		const source = await this.resolve(text)
		if (!client || !source || source.id < 0) {
			this.log('error', `${verb} ${text}: not a playlist of this SongPlayer`)
			return
		}
		try {
			await client.transport(source.id, verb)
			this.log('info', `${verb} ${source.scene} (${source.id})`)
		} catch (err) {
			this.log('error', `${verb} ${source.scene} (${source.id}) failed: ${err.message}`)
		}
	}

	async playItem(text, videoId, itemId) {
		const client = this.client
		const source = await this.resolve(text)
		if (!client || !source || source.id < 0) {
			this.log('error', `Play item ${videoId} of ${text}: not a playlist of this SongPlayer`)
			return
		}
		if (!Number.isInteger(videoId) || videoId <= 0) {
			this.log('error', `Play item of ${source.scene}: video id ${videoId} is not a number`)
			return
		}
		try {
			await client.playVideo(source.id, videoId, itemId)
			this.log('info', `Play item: video ${videoId}${itemId ? ` (item ${itemId})` : ''} of ${source.scene} (${source.id})`)
		} catch (err) {
			this.log('error', `Play item: video ${videoId} of ${source.scene} (${source.id}) failed: ${err.message}`)
		}
	}

	sourceOption(label = 'Source (pick, or type a scene name / playlist name / id)') {
		const choices = sp.choices(this.sources)
		return { type: 'dropdown', id: 'source', label, default: choices[0] ? choices[0].id : 'blank', choices, allowCustom: true }
	}

	playlistOption() {
		const choices = sp.choices(this.sources.filter((s) => s.id > 0))
		return { type: 'dropdown', id: 'playlist', label: 'Playlist (pick, or type its scene / name / id)', default: choices[0] ? choices[0].id : '', choices, allowCustom: true }
	}

	actionDefinitions() {
		const text = async (opt, context) => context.parseVariablesInString(String(opt ?? ''))
		const actions = {
			cut: {
				name: 'Cut program to source',
				description: 'One press = SongPlayer switches its program (with its own fade). Replaces preview + wait + transition of the old OBS buttons.',
				options: [this.sourceOption()],
				callback: async (a, c) => {
					await this.cut(await text(a.options.source, c))
				},
			},
			preview: {
				name: 'Preview source (for Take)',
				options: [this.sourceOption()],
				callback: async (a, c) => this.preview(await text(a.options.source, c)),
			},
			take: { name: 'Take preview to program', options: [], callback: async () => this.take() },
			play_item: {
				name: 'Play item of a playlist',
				options: [
					this.playlistOption(),
					{ type: 'textinput', id: 'video_id', label: 'Video id', default: '', useVariables: true },
					{ type: 'textinput', id: 'item_id', label: 'Presentation item id (optional)', default: '', useVariables: true },
				],
				callback: async (a, c) => {
					const video = Number((await text(a.options.video_id, c)).trim())
					const itemText = (await text(a.options.item_id, c)).trim()
					await this.playItem(await text(a.options.playlist, c), video, itemText ? Number(itemText) : undefined)
				},
			},
		}
		for (const verb of TRANSPORT) {
			actions[verb] = {
				name: `Playlist ${verb}`,
				options: [this.playlistOption()],
				callback: async (a, c) => this.playlistCommand(await text(a.options.playlist, c), verb),
			}
		}
		return actions
	}

	feedbackDefinitions() {
		const sourceIs = async (fb, context) => sp.resolveSource(await context.parseVariablesInString(String(fb.options.source ?? '')), this.sources)
		return {
			on_program: {
				type: 'boolean',
				name: 'Source is on program',
				defaultStyle: { bgcolor: combineRgb(200, 0, 0), color: combineRgb(255, 255, 255) },
				options: [this.sourceOption('Source')],
				callback: async (fb, c) => {
					const s = await sourceIs(fb, c)
					return Boolean(this.program && s && this.program.source === s.id)
				},
			},
			in_preview: {
				type: 'boolean',
				name: 'Source is in preview',
				defaultStyle: { bgcolor: combineRgb(0, 150, 0), color: combineRgb(255, 255, 255) },
				options: [this.sourceOption('Source')],
				callback: async (fb, c) => {
					const s = await sourceIs(fb, c)
					return Boolean(s && this.previewId === s.id)
				},
			},
			refused: {
				type: 'boolean',
				name: 'A cut to this source would be refused now',
				defaultStyle: { bgcolor: combineRgb(60, 60, 60), color: combineRgb(130, 130, 130) },
				options: [this.sourceOption('Source')],
				callback: async (fb, c) => {
					const s = await sourceIs(fb, c)
					return Boolean(this.program && s && sp.refusedIds(this.program).has(s.id))
				},
			},
			fading: {
				type: 'boolean',
				name: 'A fade is running',
				defaultStyle: { bgcolor: combineRgb(200, 120, 0), color: combineRgb(255, 255, 255) },
				options: [],
				callback: () => sp.fading(this.program),
			},
			disconnected: {
				type: 'boolean',
				name: 'SongPlayer does not answer',
				defaultStyle: { bgcolor: combineRgb(80, 0, 80), color: combineRgb(255, 255, 255) },
				options: [],
				callback: () => !this.program,
			},
		}
	}
}

module.exports = { SongPlayerSimpleInstance, DEFAULT_POLL_MS, PLAYLISTS_INTERVAL_MS, MAX_BACKOFF_MS }

runEntrypoint(SongPlayerSimpleInstance, [])
