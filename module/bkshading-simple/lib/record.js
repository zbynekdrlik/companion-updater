'use strict'

/**
 * Recording on the cameras' cards (zbynekdrlik/shading docs/CONTRACT.md,
 * `api/record`, service 0.2.48): what the one record key shows and what a press
 * on it means. Everything comes from the service's state, never from a press.
 */

/** Short words for the key. An unknown word is shown as it came: it is still an alarm. */
const WORDS = {
	'not-recording': 'nenahráva',
	'no-card': 'bez karty',
	'card-full': 'plná karta',
	'card-low': 'málo miesta',
	silent: 'neodpovedá',
	'camera-refused': 'odmietla',
	'did-not-start': 'nezačala',
	'did-not-stop': 'nezastavila',
	'camera-not-answering': 'neodpovedá',
	'camera-offline': 'vypnutá',
	'relay-unreachable': 'box nejde',
	'relay-too-old': 'starý box',
	'service-off': 'vypnuté',
	busy: 'zaneprázd.',
}
/** Refusals that are no failure: the camera was left out on purpose. */
const LEFT_OUT = ['hidden', 'bluetooth']

const word = (w) => WORDS[w] ?? String(w)
const nameOf = (cam, id) => String(cam?.label ?? cam?.id ?? id)
const records = (cam) => cam.state?.recording?.state === 'recording'

/** h:mm:ss */
function clock(seconds) {
	const s = Math.max(0, Math.floor(seconds))
	const two = (n) => String(n).padStart(2, '0')
	return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`
}

/**
 * @param {object[]} cameras camera views of GET /api/cameras
 * @returns {{ known: boolean, active: boolean, working: 'start'|'stop'|null,
 *   recording: boolean, alarms: {name: string, alarm: string, working: boolean}[], elapsed: number|null, atLeast: boolean }}
 *   known = the service serves the record state at all; active = a press is a stop;
 *   recording = a camera itself says that it records
 */
function summary(cameras) {
	const cams = cameras.filter((c) => c.record)
	const active = cams.filter((c) => records(c) || c.record.wanted || c.record.expected || c.record.working === 'start')
	const alarms = cams.filter((c) => c.record.alarm).map((c) => ({ name: nameOf(c), alarm: String(c.record.alarm), working: Boolean(c.record.working) }))
	// A card that is nearly full still records; a camera that does not is worse.
	alarms.sort((a, b) => (a.alarm === 'card-low') - (b.alarm === 'card-low'))
	let longest = null
	for (const c of active) {
		if (Number.isFinite(c.record.elapsedSeconds) && !(longest?.elapsedSeconds >= c.record.elapsedSeconds)) longest = c.record
	}
	return {
		known: cams.length > 0,
		active: active.length > 0,
		recording: cams.some(records),
		working: cams.some((c) => c.record.working === 'stop') ? 'stop' : cams.some((c) => c.record.working) ? 'start' : null,
		alarms,
		elapsed: longest ? longest.elapsedSeconds : null,
		atLeast: Boolean(longest?.atLeast),
	}
}

/**
 * Cameras that did not do what was pressed: { name, why }[]. An answer that is
 * not ok without naming one (nothing to record with, press not understood) is
 * one entry without a name.
 */
function failures(answer, cameras) {
	if (answer?.ok === true) return []
	const failed = (Array.isArray(answer?.cameras) ? answer.cameras : []).filter((c) => !c.ok && !LEFT_OUT.includes(c.refusal))
	if (failed.length) {
		const why = (c) => (c.refusal === 'camera-did-not-follow' ? `did-not-${answer.press}` : String(c.refusal ?? 'unknown'))
		return failed.map((c) => ({ name: nameOf(cameras.find((v) => v.id === c.id), c.id), why: why(c) }))
	}
	return [{ name: '', why: String(answer?.error ?? 'no camera') }]
}

const STATES = [
	{ id: 'recording', label: 'Recording' },
	{ id: 'working', label: 'Starting or stopping' },
	{ id: 'armed', label: 'Waiting for the second press of a stop' },
	{ id: 'alarm', label: 'Alarm, or a press that failed on a camera' },
	{ id: 'idle', label: 'Ready, nothing records' },
	{ id: 'unknown', label: 'No state from the service' },
]

function trouble(list, text) {
	const more = list.length > 1 ? ` +${list.length - 1}` : ''
	return `${list[0].name || 'KARTY'}${more}\n${text}`
}

/**
 * What the key shows: { state (one of STATES), text }.
 * @param {ReturnType<summary>} sum
 * @param {{ armed: boolean, failed: {name: string, why: string}[], age: number }} own
 *   age = seconds since the state came, so the time runs between two polls
 */
function keyView(sum, { armed, failed, age }) {
	if (!sum.known) return { state: 'unknown', text: 'KARTY\n?' }
	if (armed && sum.active) return { state: 'armed', text: 'STOP?\nešte raz' }
	// A camera at work keeps nobody from seeing the trouble of another one.
	const others = sum.alarms.filter((a) => !a.working)
	if (sum.working && others.length) return { state: 'alarm', text: trouble(others, word(others[0].alarm)) }
	if (sum.working) return { state: 'working', text: sum.working === 'stop' ? 'KARTY\nstop...' : 'KARTY\nštart...' }
	if (failed.length) return { state: 'alarm', text: trouble(failed, failed[0].why === 'no camera' ? 'žiadna kam.' : word(failed[0].why)) }
	if (sum.alarms.length) return { state: 'alarm', text: trouble(sum.alarms, word(sum.alarms[0].alarm)) }
	if (sum.active && !sum.recording) return { state: 'unknown', text: 'KARTY\n?' }
	if (sum.active) {
		return { state: 'recording', text: `KARTY\n${sum.elapsed === null ? 'NAHRÁVA' : clock(sum.elapsed + age) + (sum.atLeast ? '+' : '')}` }
	}
	return { state: 'idle', text: 'KARTY\nnahrať' }
}

module.exports = { STATES, clock, failures, keyView, summary }
