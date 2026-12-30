'use strict'

const { InstanceBase, InstanceStatus, Regex, combineRgb, runEntrypoint } = require('@companion-module/base')
const { Link } = require('./lib/link')
const st = require('./lib/state')

const DEFAULT_PORT = 8785
/**
 * streamer knows people by exactly this name; everybody else is a tool and gets
 * `people_only` for PRO and for a service. So nothing may be added to it.
 */
const CLIENT = 'companion'
const WHITE = combineRgb(255, 255, 255)
const RED = combineRgb(200, 0, 0)
const GREEN = combineRgb(0, 200, 0)
const ORANGE = combineRgb(200, 120, 0)

const KINDS = [
	{ id: 'fade', label: 'Fade' },
	{ id: 'cut', label: 'Cut' },
]
const SWITCH = [
	{ id: 'on', label: 'On' },
	{ id: 'off', label: 'Off' },
	{ id: 'toggle', label: 'Toggle' },
]
const sourceOption = { type: 'dropdown', id: 'source', label: 'Picture', default: 'pre', choices: st.SOURCES }
const kindOption = { type: 'dropdown', id: 'kind', label: 'Transition', default: 'fade', choices: KINDS }
const lengthOption = {
	type: 'textinput',
	id: 'durationMs',
	label: 'Length of the fade in ms (empty = the setting of streamer)',
	default: '',
	useVariables: true,
	isVisible: (o) => o.kind === 'fade',
}
const switchOption = (label) => ({ type: 'dropdown', id: 'on', label, default: 'on', choices: SWITCH })

class StreamerInstance extends InstanceBase {
	constructor(internal) {
		super(internal)
		this.link = null
		this.linkOptions = {} // tests shorten the times
		this.downWhy = null
		/** Until streamer has answered once, a press beside a computer that runs OBS is not a fault. */
		this.seen = false
	}

	async init(config) {
		this.setVariableDefinitions(st.VARIABLES)
		this.setActionDefinitions(this.actionDefinitions())
		this.setFeedbackDefinitions(this.feedbackDefinitions())
		await this.configUpdated(config)
	}

	async configUpdated(config) {
		this.config = config
		this.link?.close()
		this.link = null
		this.downWhy = null
		this.seen = false
		this.publish()
		const host = String(config.host ?? '').trim()
		if (!host) {
			this.updateStatus(InstanceStatus.BadConfig, 'Set the streamer host')
			return
		}
		const at = `${host}:${config.port || DEFAULT_PORT}`
		this.updateStatus(InstanceStatus.Connecting)
		this.log('info', `streamer at ${at}`)
		const link = new Link({
			...this.linkOptions,
			url: `ws://${at}/api/v1/ws`,
			client: CLIENT,
			onState: (state) => link === this.link && this.onState(state, at),
			onAlive: () => link === this.link && this.onAlive(),
			onDown: (why) => link === this.link && this.onDown(why, at),
			onProblem: (why) => this.log('warn', `streamer and this module did not understand each other: ${why}`),
		})
		this.link = link
		link.open()
	}

	async destroy() {
		this.link?.close()
		this.link = null
	}

	getConfigFields() {
		return [
			{
				type: 'textinput',
				id: 'host',
				label: 'streamer host (DNS name, no http:// or port), e.g. stream-snv.lan',
				width: 8,
				default: 'stream-snv.lan',
				regex: Regex.HOSTNAME,
			},
			{ type: 'number', id: 'port', label: 'Port', width: 4, default: DEFAULT_PORT, min: 1, max: 65535 },
		]
	}

	get state() {
		return this.link?.state ?? null
	}

	onState(state, at) {
		if (!this.seen || this.downWhy !== null) {
			this.seen = true
			this.downWhy = null
			this.updateStatus(InstanceStatus.Ok)
			this.log('info', `Connected to streamer ${state.version} on ${state.box} at ${at}: program ${state.program}, preview ${state.preview}, broadcast ${state.broadcast?.state}, recording ${state.recording?.state}`)
		}
		this.publish()
	}

	onAlive() {
		if (st.isRecording(this.state)) this.setVariableValues({ recording_time: st.recordingTime(this.state, Date.now()) })
	}

	/** Called for every failed try; the journal gets one line per outage. */
	onDown(why, at) {
		const first = this.downWhy === null
		this.downWhy = why
		if (!first) return
		this.log('warn', `streamer not reachable: ${at}, ${why}`)
		this.updateStatus(InstanceStatus.ConnectionFailure, why)
		this.publish()
	}

	publish() {
		this.setVariableValues(st.variables(this.state, Date.now()))
		this.checkFeedbacks()
	}

	/** Send one command. Never throws; says in the log what streamer answered. */
	async run(name, args) {
		const what = `${name} ${JSON.stringify(args)}`
		if (!this.link?.connected) {
			this.log(this.seen ? 'warn' : 'debug', `${what} not sent: streamer is not connected`)
			return
		}
		const started = performance.now()
		try {
			const answer = await this.link.command(name, args)
			const ms = Math.round(performance.now() - started)
			if (!answer.ok) this.log('error', `${what} refused [${answer.error?.code}]: ${answer.error?.message}`)
			else if (answer.warning) this.log('warn', `${what}: done with a warning, ${answer.warning} (${ms} ms)`)
			else this.log('info', `${what}: done (${ms} ms)`)
		} catch (err) {
			this.log('error', `${what} failed: ${err.message}`)
		}
	}

	/** A cut or a fade with its length; null when the key holds something else than a number. */
	async transition(c, { kind, durationMs }) {
		if (kind !== 'fade') return { kind }
		const raw = await c.parseVariablesInString(String(durationMs ?? ''))
		const ms = st.parseMs(raw)
		if (ms === null) {
			this.log('error', `"${raw}" is not a length in ms; nothing sent`)
			return null
		}
		return ms === undefined ? { kind } : { kind, durationMs: ms }
	}

	actionDefinitions() {
		/** The state is shown on the key, so a toggle sends the result that is wanted. */
		const wanted = (word, now) => (word === 'toggle' ? !now : word === 'on')
		return {
			preview: {
				name: 'Preview: put a picture there',
				options: [sourceOption],
				callback: async (a) => this.run('preview', { source: a.options.source }),
			},
			take: {
				name: 'Take: preview on the air (cut or fade)',
				options: [kindOption, lengthOption],
				callback: async (a, c) => {
					const how = await this.transition(c, a.options)
					if (how) await this.run('take', how)
				},
			},
			program: {
				name: 'Program: put a picture straight on the air',
				options: [sourceOption, kindOption, lengthOption],
				callback: async (a, c) => {
					const how = await this.transition(c, a.options)
					if (how) await this.run('program', { source: a.options.source, ...how })
				},
			},
			broadcast: {
				name: 'Broadcast',
				options: [switchOption('Broadcast')],
				callback: async (a) => this.run('broadcast', { on: wanted(a.options.on, st.broadcastOn(this.state)) }),
			},
			recording: {
				name: 'Recording',
				options: [switchOption('Recording')],
				callback: async (a) => this.run('recording', { on: wanted(a.options.on, st.recordingOn(this.state)) }),
			},
		}
	}

	feedbackDefinitions() {
		const boolean = (name, bgcolor, options, callback) => ({ type: 'boolean', name, defaultStyle: { bgcolor, color: WHITE }, options, callback })
		return {
			on_program: boolean('Picture is on the air', RED, [sourceOption], (f) => this.state?.program === f.options.source),
			in_preview: boolean('Picture is in the preview', GREEN, [sourceOption], (f) => this.state?.preview === f.options.source),
			transition: boolean('A fade is running', GREEN, [], () => Boolean(this.state?.transition?.active)),
			no_signal: boolean('Picture does not come as it should', ORANGE, [sourceOption], (f) => {
				const signal = st.signalOf(this.state, f.options.source)
				return signal !== undefined && signal !== 'ok'
			}),
			broadcast_on: boolean('Broadcast is asked for (also during an outage)', RED, [], () => st.broadcastOn(this.state)),
			broadcast_live: boolean('Broadcast really goes out', RED, [], () => st.isLive(this.state)),
			broadcast_down: boolean('Broadcast is asked for, but does not go out', ORANGE, [], () => st.broadcastOn(this.state) && !st.isLive(this.state)),
			recording: boolean('Really being recorded', RED, [], () => st.isRecording(this.state)),
			recording_waiting: boolean('Recording was asked for, but nothing is written', ORANGE, [], () => st.recordingOn(this.state) && !st.isRecording(this.state)),
			fits_below: boolean('Fewer hours of a recording fit on the disk than', ORANGE, [{ type: 'number', id: 'hours', label: 'Hours', default: 8, min: 1, max: 1000 }], (f) => this.state?.recording?.fitsHours < Number(f.options.hours)),
			alert: boolean('streamer has an alert', ORANGE, [], () => (this.state?.alerts ?? []).length > 0),
			connected: boolean('streamer answers (so OBS is off)', GREEN, [], () => Boolean(this.state)),
		}
	}
}

module.exports = { StreamerInstance }

runEntrypoint(StreamerInstance, [])
