'use strict'

/**
 * Pure helpers over the state vswitcher sends (its docs/API.md, "State").
 * Unknown words and missing parts are passed over: API v1 only grows.
 */

const YES = 'yes'
const NO = 'no'

/** Take over a `change`: every key in `set` is a whole top-level part. */
function applyChange(state, change) {
	return { ...state, ...change.set, rev: change.rev }
}

function sourceList(state) {
	return Array.isArray(state?.sources) ? state.sources : []
}

const norm = (text) => String(text ?? '').trim().toLowerCase()

/**
 * The id a key's text names: an id (`cam1`) or the shown name (`Cam 1`), in any case.
 * Something unknown goes on as typed, so the mixer itself refuses it with its reason.
 */
function resolveSource(text, state) {
	const wanted = norm(text)
	const sources = sourceList(state)
	const hit = sources.find((s) => norm(s.id) === wanted) || sources.find((s) => norm(s.name) === wanted)
	return hit ? hit.id : String(text ?? '').trim()
}

function nameOf(id, state) {
	const hit = sourceList(state).find((s) => s.id === id)
	return hit ? hit.name : (id ?? '')
}

function choices(state, kinds) {
	return sourceList(state)
		.filter((s) => !kinds || kinds.includes(s.kind))
		.map((s) => ({ id: s.id, label: `${s.name} (${s.id})` }))
}

/** On, or on its way to on. */
function cgOn(state, layer) {
	const phase = state?.cg?.[layer]?.state
	return phase === 'on' || phase === 'fading-in'
}

/** `h:mm:ss` since an RFC 3339 time. */
function elapsed(since, now) {
	const start = Date.parse(since)
	if (!Number.isFinite(start)) return ''
	const s = Math.max(0, Math.floor((now - start) / 1000))
	const two = (n) => String(n).padStart(2, '0')
	return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`
}

/** `program` or a camera -> its part of the state. */
function recordingOf(state, id) {
	return id === 'program' ? state?.recording : state?.cameraRecordings?.[id]
}

/**
 * `active` is only the wish; a recording has its `file` while it is really being written.
 * A stopped one keeps the file for a moment until it is closed. It no longer counts: a
 * toggle turns `active` round, so a red key would start a new recording.
 */
function isRecording(state, id) {
	const recording = recordingOf(state, id)
	return Boolean(recording?.active && recording.file)
}

function recordingWanted(state, id) {
	return Boolean(recordingOf(state, id)?.active)
}

function recordingTime(state, now) {
	return isRecording(state, 'program') ? elapsed(state.recording.since, now) : ''
}

/** Outputs over NDI, sorted by id. They are a setting of the mixer, so they come from the state. */
function ndiOutputs(state) {
	return Object.entries(state?.ndi ?? {})
		.map(([id, output]) => ({ ...output, id }))
		.sort((a, b) => a.id.localeCompare(b.id))
}

/** Like resolveSource, for an output over NDI: its id or its name in the network. */
function resolveNdi(text, state) {
	const wanted = norm(text)
	const outputs = ndiOutputs(state)
	const hit = outputs.find((o) => norm(o.id) === wanted) || outputs.find((o) => norm(o.name) === wanted)
	return hit ? hit.id : String(text ?? '').trim()
}

/** The false colour of one field of a view; `off` when the mixer names none. '' without such a field. */
function falseColor(state, view, area, field) {
	const hit = state?.views?.[view]?.areas?.[area]?.fields?.[field]
	return hit ? (hit.falseColor ?? 'off') : ''
}

/** Free gigabytes on the disk of the recordings; undefined when the mixer does not know. */
function freeGb(state) {
	const gb = state?.recorder?.disk?.freeGb
	return Number.isFinite(gb) ? gb : undefined
}

const VARIABLES = [
	{ variableId: 'connected', name: 'vswitcher answers (yes/no)' },
	{ variableId: 'program', name: 'Program: id, e.g. cam1' },
	{ variableId: 'program_name', name: 'Program: name' },
	{ variableId: 'preview', name: 'Preview: id, e.g. cam1' },
	{ variableId: 'preview_name', name: 'Preview: name' },
	{ variableId: 'tally_program', name: 'Cameras really on air (ids)' },
	{ variableId: 'transition', name: 'A fade is running (yes/no)' },
	{ variableId: 'moderatori_camera', name: 'Camera in Moderatori: name' },
	{ variableId: 'grading_source', name: 'Picture for shading: name' },
	{ variableId: 'cg_presenter', name: 'CG from Presenter (off / fading-in / on / fading-out)' },
	{ variableId: 'cg_sp_program', name: 'CG from SP-program (off / fading-in / on / fading-out)' },
	{ variableId: 'recording', name: 'Program is really being recorded (yes/no)' },
	{ variableId: 'recording_time', name: 'Recording time (h:mm:ss)' },
	{ variableId: 'camera_recordings', name: 'Cameras really being recorded alone: names' },
	{ variableId: 'disk_free_gb', name: 'Free space for recordings in GB' },
	{ variableId: 'disk_time_left', name: 'Recording time that still fits on the disk (h:mm)' },
	{ variableId: 'missed', name: 'Pictures of the program not made in time since the start' },
	{ variableId: 'false_color', name: 'False colour beside Grading in the shading picture (off / red-video / arri / spectrum)' },
	{ variableId: 'alert', name: 'First alert of the mixer' },
	{ variableId: 'box', name: 'Box the mixer runs on' },
	{ variableId: 'version', name: 'Version of the mixer' },
]

/** Values of VARIABLES. Without a state (not connected) everything but `connected` is empty. */
function variables(state, now) {
	if (!state) return Object.fromEntries(VARIABLES.map(({ variableId: id }) => [id, id === 'connected' ? NO : '']))
	const flag = (on) => (on ? YES : NO)
	const grading = state.grading?.source
	const minutes = state.recorder?.disk?.minutesLeft
	return {
		connected: YES,
		program: state.program ?? '',
		program_name: nameOf(state.program, state),
		preview: state.preview ?? '',
		preview_name: nameOf(state.preview, state),
		tally_program: (state.tally?.program ?? []).join(', '),
		transition: flag(state.transition?.active),
		moderatori_camera: nameOf(state.moderatori?.camera, state),
		grading_source: grading === 'program' ? 'Program' : nameOf(grading, state),
		cg_presenter: state.cg?.presenter?.state ?? '',
		cg_sp_program: state.cg?.['sp-program']?.state ?? '',
		recording: flag(isRecording(state, 'program')),
		recording_time: recordingTime(state, now),
		camera_recordings: Object.keys(state.cameraRecordings ?? {})
			.filter((id) => isRecording(state, id))
			.map((id) => nameOf(id, state))
			.join(', '),
		disk_free_gb: freeGb(state) ?? '',
		disk_time_left: Number.isFinite(minutes) ? `${Math.floor(minutes / 60)}:${String(Math.floor(minutes % 60)).padStart(2, '0')}` : '',
		missed: state.health?.missed ?? '',
		false_color: falseColor(state, 'shading', 1, 0),
		alert: state.alerts?.[0]?.text ?? '',
		box: state.box ?? '',
		version: state.version ?? '',
	}
}

/**
 * A length typed on a key: '' = the mixer's own setting (undefined), else whole
 * milliseconds. null = not a length, nothing may be sent.
 */
function parseMs(text) {
	const t = String(text ?? '').trim()
	if (t === '') return undefined
	const n = Number(t)
	return Number.isInteger(n) && n >= 0 ? n : null
}

module.exports = { VARIABLES, applyChange, cgOn, choices, elapsed, falseColor, freeGb, isRecording, nameOf, ndiOutputs, parseMs, recordingTime, recordingWanted, resolveNdi, resolveSource, sourceList, variables }
