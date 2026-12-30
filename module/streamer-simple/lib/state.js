'use strict'

/**
 * Pure helpers over the state streamer sends (zbynekdrlik/streamer docs/API.md, "State").
 * Unknown words and missing parts are passed over: API v1 only grows.
 */

const YES = 'yes'
const NO = 'no'

/** The pictures of streamer. There are no others and nobody adds any. */
const SOURCES = [
	{ id: 'pre', label: 'PRE' },
	{ id: 'pro', label: 'PRO' },
	{ id: 'post', label: 'POST' },
	{ id: 'test', label: 'TEST' },
]

/** Take over a `change`: every key in `set` is a whole top-level part. */
function applyChange(state, change) {
	return { ...state, ...change.set, rev: change.rev }
}

/** `h:mm:ss` between two times in ms. */
function elapsed(sinceMs, now) {
	if (!Number.isFinite(sinceMs)) return ''
	const s = Math.max(0, Math.floor((now - sinceMs) / 1000))
	const two = (n) => String(n).padStart(2, '0')
	return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`
}

/** Asked for. An outage is no end: streamer connects again by itself. */
const broadcastOn = (state) => Boolean(state?.broadcast?.on)
const isLive = (state) => broadcastOn(state) && state.broadcast.state === 'live'

const recordingOn = (state) => Boolean(state?.recording?.on)
/** Really in the file. */
const isRecording = (state) => recordingOn(state) && state.recording.state === 'writing'

const recordingTime = (state, now) => (isRecording(state) ? elapsed(state.recording.sinceMs, now) : '')

function signalOf(state, id) {
	return (state?.sources ?? []).find((s) => s.id === id)?.signal
}

const VARIABLES = [
	{ variableId: 'connected', name: 'streamer answers (yes/no)' },
	{ variableId: 'program', name: 'On the air: pre / pro / post / test' },
	{ variableId: 'preview', name: 'Preview: pre / pro / post / test' },
	{ variableId: 'transition', name: 'A fade is running (yes/no)' },
	{ variableId: 'broadcast', name: 'Broadcast is asked for (yes/no)' },
	{ variableId: 'broadcast_state', name: 'Broadcast (off / connecting / live / retrying)' },
	{ variableId: 'recording', name: 'Really being recorded (yes/no)' },
	{ variableId: 'recording_state', name: 'Recording (off / starting / writing / failed)' },
	{ variableId: 'recording_time', name: 'Recording time (h:mm:ss)' },
	{ variableId: 'fits_hours', name: 'Whole hours of a recording that still fit on the disk' },
	{ variableId: 'alert', name: 'Worst alert of streamer' },
	{ variableId: 'box', name: 'Computer streamer runs on' },
	{ variableId: 'version', name: 'Version of streamer' },
]

/** Values of VARIABLES. Without a state (not connected) everything but `connected` is empty. */
function variables(state, now) {
	if (!state) return Object.fromEntries(VARIABLES.map(({ variableId: id }) => [id, id === 'connected' ? NO : '']))
	const flag = (on) => (on ? YES : NO)
	return {
		connected: YES,
		program: state.program ?? '',
		preview: state.preview ?? '',
		transition: flag(state.transition?.active),
		broadcast: flag(broadcastOn(state)),
		broadcast_state: state.broadcast?.state ?? '',
		recording: flag(isRecording(state)),
		recording_state: state.recording?.state ?? '',
		recording_time: recordingTime(state, now),
		fits_hours: state.recording?.fitsHours ?? '',
		alert: state.alerts?.[0]?.text ?? '',
		box: state.box ?? '',
		version: state.version ?? '',
	}
}

/**
 * A length typed on a key: '' = streamer's own setting (undefined), else whole
 * milliseconds. null = not a length, nothing may be sent.
 */
function parseMs(text) {
	const t = String(text ?? '').trim()
	if (t === '') return undefined
	const n = Number(t)
	return Number.isInteger(n) && n >= 0 ? n : null
}

module.exports = { SOURCES, VARIABLES, applyChange, broadcastOn, elapsed, isLive, isRecording, parseMs, recordingOn, recordingTime, signalOf, variables }
