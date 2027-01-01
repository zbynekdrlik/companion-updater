'use strict'

const { InstanceBase, InstanceStatus, Regex, combineRgb, runEntrypoint } = require('@companion-module/base')
const { Link } = require('./lib/link')
const st = require('./lib/state')

const DEFAULT_PORT = 8930
const CLIENT = 'companion'
const WHITE = combineRgb(255, 255, 255)
const RED = combineRgb(200, 0, 0)
const GREEN = combineRgb(0, 200, 0)
const ORANGE = combineRgb(200, 120, 0)
const GREY = combineRgb(60, 60, 60)

class WallInstance extends InstanceBase {
	constructor(internal) {
		super(internal)
		this.link = null
		this.linkOptions = {} // tests shorten the times
		this.downWhy = null
		this.seen = false
		/** Kept over an outage, so that the lists in the settings of a key do not empty. */
		this.scenes = []
	}

	async init(config) {
		this.setVariableDefinitions(st.VARIABLES)
		this.define()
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
			this.updateStatus(InstanceStatus.BadConfig, 'Set the wall-bridge host')
			return
		}
		const at = `${host}:${config.port || DEFAULT_PORT}`
		this.updateStatus(InstanceStatus.Connecting)
		this.log('info', `wall-bridge at ${at}`)
		const link = new Link({
			...this.linkOptions,
			url: `ws://${at}/api/v1/ws`,
			client: CLIENT,
			onState: (state) => link === this.link && this.onState(state, at),
			onDown: (why) => link === this.link && this.onDown(why, at),
			onProblem: (why) => this.log('warn', `wall-bridge and this module did not understand each other: ${why}`),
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
				label: 'wall-bridge host (DNS name, no http:// or port), e.g. songs-snv.lan',
				width: 8,
				default: 'songs-snv.lan',
				regex: Regex.HOSTNAME,
			},
			{ type: 'number', id: 'port', label: 'Port', width: 4, default: DEFAULT_PORT, min: 1, max: 65535 },
		]
	}

	get state() {
		return this.link?.state ?? null
	}

	define() {
		this.setActionDefinitions(this.actionDefinitions())
		this.setFeedbackDefinitions(this.feedbackDefinitions())
	}

	onState(state, at) {
		const scenes = st.sceneChoices(state)
		if (JSON.stringify(scenes) !== JSON.stringify(this.scenes)) {
			this.scenes = scenes
			this.log('info', `Scenes of wall-bridge: ${scenes.map((s) => s.id).join(', ') || 'none'}`)
			this.define()
		}
		if (!this.seen || this.downWhy !== null) {
			this.seen = true
			this.downWhy = null
			this.updateStatus(InstanceStatus.Ok)
			this.log('info', `Connected to wall-bridge ${state.version} at ${at}: ${st.isOff(state) ? 'off' : `on, scene ${st.onWall(state) ?? 'none'}`}`)
		}
		this.publish()
	}

	/** Called for every failed try; the journal gets one line per outage. */
	onDown(why, at) {
		const first = this.downWhy === null
		this.downWhy = why
		if (!first) return
		this.log('warn', `wall-bridge not reachable: ${at}, ${why}`)
		this.updateStatus(InstanceStatus.ConnectionFailure, why)
		this.publish()
	}

	publish() {
		this.setVariableValues(st.variables(this.state))
		this.checkFeedbacks()
	}

	/** Send one command. Never throws; a press without an effect is an error in the log. */
	async run(name, args) {
		const what = `${name} ${JSON.stringify(args)}`
		if (!this.link?.connected) {
			this.log('error', `${what} not sent: wall-bridge is not connected`)
			return
		}
		const started = performance.now()
		try {
			const answer = await this.link.command(name, args)
			if (answer.ok) this.log('info', `${what}: done (${Math.round(performance.now() - started)} ms)`)
			else this.log('error', `${what} refused [${answer.error?.code}]: ${answer.error?.message}`)
		} catch (err) {
			this.log('error', `${what} failed: ${err.message}`)
		}
	}

	sceneOption() {
		return { type: 'dropdown', id: 'scene', label: 'Scene', default: this.scenes[0]?.id ?? '', choices: this.scenes, allowCustom: true }
	}

	actionDefinitions() {
		return {
			scene: {
				name: 'Scene: put it on the wall',
				description: 'As it is prepared for the nearest day. Pressing the scene that is on the wall again does no harm.',
				options: [this.sceneOption()],
				callback: async (a) => this.run('start', { scene: a.options.scene }),
			},
			again: {
				name: 'Again: put on the wall what was changed since its scene came',
				options: [],
				callback: async () => this.run('again', {}),
			},
		}
	}

	feedbackDefinitions() {
		const boolean = (name, bgcolor, options, callback) => ({ type: 'boolean', name, defaultStyle: { bgcolor, color: WHITE }, options, callback })
		return {
			on_wall: boolean('Scene is on the wall', RED, [this.sceneOption()], (f) => Boolean(f.options.scene) && st.onWall(this.state) === f.options.scene),
			coming: boolean('Scene was started and comes', GREEN, [this.sceneOption()], (f) => Boolean(f.options.scene) && st.comingScene(this.state) === f.options.scene),
			behind: boolean('The scene on the wall was changed since it came', ORANGE, [], () => st.isBehind(this.state)),
			off: boolean('The wall is off in wall-bridge', GREY, [], () => st.isOff(this.state)),
			connected: boolean('wall-bridge answers', GREEN, [], () => Boolean(this.state)),
		}
	}
}

module.exports = { WallInstance }

runEntrypoint(WallInstance, [])
