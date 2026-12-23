'use strict'

const os = require('node:os')
const { InstanceBase, InstanceStatus, Regex, combineRgb, runEntrypoint } = require('@companion-module/base')
const { Link } = require('./lib/link')
const vs = require('./lib/state')
const { presets } = require('./lib/presets')

const DEFAULT_PORT = 8780
const WHITE = combineRgb(255, 255, 255)
const RED = combineRgb(200, 0, 0)
const GREEN = combineRgb(0, 200, 0)
const ORANGE = combineRgb(200, 120, 0)

const LAYERS = [
	{ id: 'presenter', label: 'Presenter' },
	{ id: 'sp-program', label: 'SP-program' },
]
const KINDS = [
	{ id: 'cut', label: 'Cut' },
	{ id: 'fade', label: 'Fade' },
]
const FALSE_COLORS = [
	{ id: 'off', label: 'Off' },
	{ id: 'red-video', label: 'RED Video' },
	{ id: 'arri', label: 'ARRI' },
	{ id: 'spectrum', label: 'Spectrum' },
]
const PROGRAM = { id: 'program', label: 'Program' }
const SWITCH = [
	{ id: 'on', label: 'On' },
	{ id: 'off', label: 'Off' },
	{ id: 'toggle', label: 'Toggle' },
]

class VswitcherInstance extends InstanceBase {
	constructor(internal) {
		super(internal)
		this.link = null
		this.linkOptions = {} // tests shorten the times
		this.sourcesKey = null
		this.downWhy = null
		/** Until the mixer has answered once, a press beside a strih that runs OBS is not a fault. */
		this.seen = false
	}

	async init(config) {
		this.setVariableDefinitions(vs.VARIABLES)
		await this.configUpdated(config)
	}

	async configUpdated(config) {
		this.config = config
		this.link?.close()
		this.link = null
		this.downWhy = null
		this.seen = false
		this.sourcesKey = null
		this.defineAll()
		this.publish()
		const host = String(config.host ?? '').trim()
		if (!host) {
			this.updateStatus(InstanceStatus.BadConfig, 'Set the vswitcher host')
			return
		}
		const at = `${host}:${config.port || DEFAULT_PORT}`
		this.updateStatus(InstanceStatus.Connecting)
		this.log('info', `vswitcher at ${at}`)
		const link = new Link({
			...this.linkOptions,
			url: `ws://${at}/api/v1/ws`,
			client: `companion ${os.hostname()} (${this.label ?? 'vswitcher'})`,
			onState: (state) => link === this.link && this.onState(state, at),
			onAlive: () => link === this.link && this.onAlive(),
			onDown: (why) => link === this.link && this.onDown(why, at),
			onProblem: (why) => this.log('warn', `The mixer and this module did not understand each other: ${why}`),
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
				label: 'vswitcher host (DNS name, no http:// or port), e.g. strih.lan',
				width: 8,
				default: 'strih.lan',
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
			this.log('info', `Connected to vswitcher ${state.version} on ${state.box} at ${at}: program ${state.program}, preview ${state.preview}`)
		}
		const key = JSON.stringify([vs.sourceList(state).map((s) => [s.id, s.name, s.kind]), vs.ndiOutputs(state).map((o) => [o.id, o.name]), Object.keys(state.views ?? {})])
		if (key !== this.sourcesKey) {
			this.sourcesKey = key
			this.defineAll()
		}
		this.publish()
	}

	onAlive() {
		if (vs.isRecording(this.state, 'program')) this.setVariableValues({ recording_time: vs.recordingTime(this.state, Date.now()) })
	}

	/** Called for every failed try; the journal gets one line per outage. */
	onDown(why, at) {
		const first = this.downWhy === null
		this.downWhy = why
		if (!first) return
		this.log('warn', `vswitcher not reachable: ${at}, ${why}`)
		this.updateStatus(InstanceStatus.ConnectionFailure, why)
		this.publish()
	}

	publish() {
		this.setVariableValues(vs.variables(this.state, Date.now()))
		this.checkFeedbacks()
	}

	defineAll() {
		this.setActionDefinitions(this.actionDefinitions())
		this.setFeedbackDefinitions(this.feedbackDefinitions())
		this.setPresetDefinitions(presets(vs.sourceList(this.state), vs.ndiOutputs(this.state), { WHITE, RED, GREEN, ORANGE, BLACK: combineRgb(0, 0, 0) }))
	}

	/** Send one command. Never throws; says in the log what the mixer answered. */
	async run(name, args) {
		const what = `${name} ${JSON.stringify(args)}`
		if (!this.link?.connected) {
			this.log(this.seen ? 'warn' : 'debug', `${what} not sent: vswitcher is not connected`)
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

	/** `on` / `off` / `toggle` as a value; what the mixer cannot toggle is turned round from the state. */
	wanted(word, now) {
		return word === 'toggle' ? !now : word === 'on'
	}

	sourceOption(id = 'source', label = 'Source (pick, or type its id or name)', kinds, extra = []) {
		const choices = [...vs.choices(this.state, kinds), ...extra]
		return { type: 'dropdown', id, label, default: choices[0]?.id ?? 'cam1', choices, allowCustom: true }
	}

	ndiOption() {
		const choices = vs.ndiOutputs(this.state).map((o) => ({ id: o.id, label: `${o.name} (${o.id})` }))
		return { type: 'dropdown', id: 'output', label: 'Output (pick, or type its id or name)', default: choices[0]?.id ?? 'program', choices, allowCustom: true }
	}

	/** Which field of which picture; the numbers count from 0, as in the layout. */
	fieldOptions() {
		const choices = Object.keys(this.state?.views ?? {}).map((id) => ({ id, label: id }))
		const number = (id, label, value) => ({ type: 'number', id, label, default: value, min: 0, max: 99 })
		return [
			{ type: 'dropdown', id: 'view', label: 'Picture', default: 'shading', choices, allowCustom: true },
			number('area', 'Area (from 0; 1 in shading = beside Grading)', 1),
			number('field', 'Field in the area (from 0)', 0),
		]
	}

	msOption(id, label) {
		return { type: 'textinput', id, label: `${label} in ms (empty = the setting of the mixer)`, default: '', useVariables: true }
	}

	actionDefinitions() {
		const text = async (c, value) => c.parseVariablesInString(String(value ?? ''))
		const source = async (c, value) => vs.resolveSource(await text(c, value), this.state)
		/** Adds a length to the arguments; false when the key holds something else than a number. */
		const withMs = async (c, args, key, value) => {
			const raw = await text(c, value)
			const ms = vs.parseMs(raw)
			if (ms === null) {
				this.log('error', `"${raw}" is not a length in ms; nothing sent`)
				return false
			}
			if (ms !== undefined) args[key] = ms
			return true
		}
		const kindOption = { type: 'dropdown', id: 'kind', label: 'Transition', default: 'cut', choices: KINDS }
		const switchOption = (label) => ({ type: 'dropdown', id: 'on', label, default: 'toggle', choices: SWITCH })
		const fadeMs = { ...this.msOption('durationMs', 'Length of the fade'), isVisible: (o) => o.kind === 'fade' }
		return {
			preview: {
				name: 'Preview: put a source there',
				options: [this.sourceOption()],
				callback: async (a, c) => this.run('preview', { source: await source(c, a.options.source) }),
			},
			take: {
				name: 'Take: preview to program (cut or fade)',
				options: [kindOption, fadeMs],
				callback: async (a, c) => {
					const args = { kind: a.options.kind }
					if (args.kind === 'fade' && !(await withMs(c, args, 'durationMs', a.options.durationMs))) return
					await this.run('take', args)
				},
			},
			program: {
				name: 'Program: put a source straight on air',
				options: [this.sourceOption(), kindOption, fadeMs],
				callback: async (a, c) => {
					const args = { source: await source(c, a.options.source), kind: a.options.kind }
					if (args.kind === 'fade' && !(await withMs(c, args, 'durationMs', a.options.durationMs))) return
					await this.run('program', args)
				},
			},
			cg: {
				name: 'CG: a layer over the program',
				options: [{ type: 'dropdown', id: 'layer', label: 'Layer', default: 'presenter', choices: LAYERS }, switchOption('CG'), this.msOption('fadeMs', 'Length of the fade')],
				callback: async (a, c) => {
					const args = { layer: a.options.layer, on: a.options.on === 'toggle' ? 'toggle' : a.options.on === 'on' }
					if (await withMs(c, args, 'fadeMs', a.options.fadeMs)) await this.run('cg', args)
				},
			},
			moderatori: {
				name: 'Moderatori: choose the camera',
				options: [this.sourceOption('camera', 'Camera', ['camera'])],
				callback: async (a, c) => this.run('moderatori', { camera: await source(c, a.options.camera) }),
			},
			grading: {
				name: 'Grading: choose the picture for shading',
				options: [this.sourceOption('source', 'Camera or program', ['camera'], [PROGRAM])],
				callback: async (a, c) => this.run('grading', { source: await source(c, a.options.source) }),
			},
			crew: {
				name: 'Cameramen: camera 4 over Ableset',
				options: [switchOption('Camera 4')],
				callback: async (a) => this.run('crew', { cam4: this.wanted(a.options.on, Boolean(this.state?.crew?.cam4)) }),
			},
			recording: {
				name: 'Recording',
				options: [switchOption('Recording')],
				callback: async (a) => this.run('recording', { active: this.wanted(a.options.on, vs.recordingWanted(this.state, 'program')) }),
			},
			camera_recording: {
				name: 'Recording of a camera alone (without CG)',
				options: [this.sourceOption('camera', 'Camera', ['camera']), switchOption('Recording')],
				callback: async (a, c) => {
					const id = await source(c, a.options.camera)
					await this.run('camera-recording', { source: id, active: this.wanted(a.options.on, vs.recordingWanted(this.state, id)) })
				},
			},
			ndi: {
				name: 'NDI output',
				options: [this.ndiOption(), switchOption('Output')],
				callback: async (a, c) => {
					const output = vs.resolveNdi(await text(c, a.options.output), this.state)
					await this.run('ndi', { output, on: a.options.on === 'toggle' ? 'toggle' : a.options.on === 'on' })
				},
			},
			false_color: {
				name: 'False colour of a field (shading picture)',
				options: [...this.fieldOptions(), { type: 'dropdown', id: 'falseColor', label: 'False colour', default: 'next', choices: [{ id: 'next', label: 'Next one' }, ...FALSE_COLORS] }],
				callback: async (a) => {
					const { view, area, field, falseColor } = a.options
					await this.run('false-color', { view, area: Number(area), field: Number(field), falseColor })
				},
			},
			reload: {
				name: 'Web page: load again',
				options: [this.sourceOption('source', 'Page', ['page'])],
				callback: async (a, c) => this.run('reload', { source: await source(c, a.options.source) }),
			},
		}
	}

	feedbackDefinitions() {
		const is = async (c, value, id) => {
			if (!this.state || id === undefined) return false
			return vs.resolveSource(await c.parseVariablesInString(String(value ?? '')), this.state) === id
		}
		const ndi = async (f, c) => this.state?.ndi?.[vs.resolveNdi(await c.parseVariablesInString(String(f.options.output ?? '')), this.state)]
		const style = (bgcolor) => ({ bgcolor, color: WHITE })
		const boolean = (name, bgcolor, options, callback) => ({ type: 'boolean', name, defaultStyle: style(bgcolor), options, callback })
		return {
			on_program: boolean('Source is in program', RED, [this.sourceOption()], async (f, c) => is(c, f.options.source, this.state?.program)),
			in_preview: boolean('Source is in preview', GREEN, [this.sourceOption()], async (f, c) => is(c, f.options.source, this.state?.preview)),
			on_air: boolean('Camera is really seen (also in Moderatori and during a fade)', RED, [this.sourceOption('source', 'Camera', ['camera'])], async (f, c) => {
				for (const id of this.state?.tally?.program ?? []) if (await is(c, f.options.source, id)) return true
				return false
			}),
			transition: boolean('A fade is running', GREEN, [], () => Boolean(this.state?.transition?.active)),
			cg_on: boolean('CG layer is on', RED, [{ type: 'dropdown', id: 'layer', label: 'Layer', default: 'presenter', choices: LAYERS }], (f) => vs.cgOn(this.state, f.options.layer)),
			moderatori_camera: boolean('Camera is in Moderatori', combineRgb(0, 90, 200), [this.sourceOption('camera', 'Camera', ['camera'])], async (f, c) => is(c, f.options.camera, this.state?.moderatori?.camera)),
			grading_source: boolean('Picture is chosen for shading', combineRgb(128, 128, 255), [this.sourceOption('source', 'Camera or program', ['camera'], [PROGRAM])], async (f, c) => is(c, f.options.source, this.state?.grading?.source)),
			crew_cam4: boolean('Cameramen see camera 4', GREEN, [], () => Boolean(this.state?.crew?.cam4)),
			recording: boolean('Program is really being recorded', RED, [], () => vs.isRecording(this.state, 'program')),
			camera_recording: boolean('Camera alone is really being recorded', RED, [this.sourceOption('camera', 'Camera', ['camera'])], async (f, c) => vs.isRecording(this.state, vs.resolveSource(await c.parseVariablesInString(String(f.options.camera ?? '')), this.state))),
			recording_waiting: boolean('Recording was asked for, but nothing is written', ORANGE, [this.sourceOption('source', 'Program or camera', ['camera'], [PROGRAM])], async (f, c) => {
				const id = vs.resolveSource(await c.parseVariablesInString(String(f.options.source ?? '')), this.state)
				return vs.recordingWanted(this.state, id) && !vs.isRecording(this.state, id)
			}),
			ndi_on: boolean('NDI output is on', GREEN, [this.ndiOption()], async (f, c) => Boolean((await ndi(f, c))?.on)),
			ndi_lost: boolean('NDI output is on, but is not known to go out', ORANGE, [this.ndiOption()], async (f, c) => {
				const output = await ndi(f, c)
				return Boolean(output?.on) && output.signal !== 'ok'
			}),
			false_color: boolean('Field is shown in false colour', combineRgb(128, 128, 255), this.fieldOptions(), (f) => !['', 'off'].includes(vs.falseColor(this.state, f.options.view, Number(f.options.area), Number(f.options.field)))),
			disk_below: boolean('Less space for recordings than', ORANGE, [{ type: 'number', id: 'gb', label: 'GB', default: 50, min: 1, max: 100000 }], (f) => vs.freeGb(this.state) < Number(f.options.gb)),
			no_signal: boolean('Source has no good picture', ORANGE, [this.sourceOption()], async (f, c) => {
				const id = vs.resolveSource(await c.parseVariablesInString(String(f.options.source ?? '')), this.state)
				const hit = vs.sourceList(this.state).find((s) => s.id === id)
				return Boolean(hit) && hit.signal !== 'ok'
			}),
			alert: boolean('The mixer has an alert', ORANGE, [], () => (this.state?.alerts ?? []).length > 0),
			disconnected: boolean('vswitcher does not answer', combineRgb(80, 0, 80), [], () => !this.state),
		}
	}
}

module.exports = { VswitcherInstance }

runEntrypoint(VswitcherInstance, [])
