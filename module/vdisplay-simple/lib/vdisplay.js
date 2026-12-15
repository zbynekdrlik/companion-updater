'use strict'

/**
 * Pure logic over vdisplay's config and status (zbynekdrlik/vstack,
 * display/vdisplay-config/src/lib.rs, v0.1.46). No I/O here.
 *
 * Config v2: { version: 2, cpus, screens: { <connector or "auto">: { enabled, video: { ndi_source, bandwidth }, audio, output } } }
 * Status:    { app, version, health, problems, config, screens: { <key>: { health, ndi_connected, ndi_source_name, ... } } }
 *
 * `video.ndi_source` is an exact NDI name; null = the fleet default.
 * Screen keys are unique ignoring case.
 */

/** The value an action uses for "no pin: the fleet default" (null in the config). */
const DEFAULT_SOURCE = '(default)'

class VdisplayConfigError extends Error {
	constructor(message) {
		super(message)
		this.name = 'VdisplayConfigError'
	}
}

/** The screen keys of a config (or status), in the service's order. */
function screenKeys(doc) {
	return doc && doc.screens && typeof doc.screens === 'object' ? Object.keys(doc.screens) : []
}

/** The config's key for `wanted` (matched ignoring case, as vdisplay keeps them unique), or undefined. */
function findScreenKey(doc, wanted) {
	const w = String(wanted).trim().toLowerCase()
	return screenKeys(doc).find((k) => k.toLowerCase() === w)
}

/**
 * The screens a source change acts on: every screen when `wanted` is blank,
 * else the one named. Throws when the config has no screens or not that one.
 */
function targetScreens(config, wanted) {
	const keys = screenKeys(config)
	if (keys.length === 0) throw new VdisplayConfigError('the vdisplay config has no screens')
	const name = String(wanted ?? '').trim()
	if (!name) return keys
	const key = findScreenKey(config, name)
	if (!key) throw new VdisplayConfigError(`no screen "${name}" in the vdisplay config (screens: ${keys.join(', ')})`)
	return [key]
}

/** An action's source text as the config value: blank or "(default)" -> null. */
function sourceValue(text) {
	const s = String(text ?? '').trim()
	return s === '' || s === DEFAULT_SOURCE ? null : s
}

/** A config value as text for logs and variables. */
function sourceText(value) {
	return value === null || value === undefined ? DEFAULT_SOURCE : String(value)
}

/**
 * A copy of `config` with `video.ndi_source` = `source` on the given screens,
 * every other field exactly as read (vdisplay refuses unknown keys, so nothing
 * is added). Returns null when every screen already has that source.
 */
function withSource(config, keys, source) {
	const next = JSON.parse(JSON.stringify(config))
	let changed = false
	for (const key of keys) {
		const screen = next.screens[key]
		if (!screen.video || typeof screen.video !== 'object') screen.video = {}
		const current = screen.video.ndi_source === undefined ? null : screen.video.ndi_source
		if (current !== source) {
			screen.video.ndi_source = source
			changed = true
		}
	}
	return changed ? next : null
}

/**
 * The screen the variables and feedbacks show: the one named (if the status
 * has it), else the first enabled screen, else the first screen.
 */
function shownScreen(status, wanted) {
	const keys = screenKeys(status)
	if (keys.length === 0) return undefined
	const name = String(wanted ?? '').trim()
	if (name) {
		const key = findScreenKey(status, name)
		if (key) return key
	}
	return keys.find((k) => status.screens[k] && status.screens[k].enabled !== false) ?? keys[0]
}

/** What one screen shows, for variables: '-' for anything unknown. */
function screenView(status, key) {
	const screen = status && key ? status.screens[key] : undefined
	const configured = status && status.config && status.config.screens && key ? status.config.screens[key] : undefined
	return {
		screen: key ?? '-',
		active: screen && screen.ndi_source_name ? String(screen.ndi_source_name) : '-',
		connected: screen && screen.ndi_connected ? 'yes' : 'no',
		configured: configured ? sourceText(configured.video ? configured.video.ndi_source : null) : '-',
		health: screen && screen.health ? String(screen.health) : '-',
	}
}

/** The NDI source names of a GET /api/sources answer, sorted, without duplicates. */
function sourceNames(sources) {
	const list = sources && Array.isArray(sources.ndi) ? sources.ndi : []
	const names = list.map((s) => (s && typeof s.name === 'string' ? s.name : '')).filter((n) => n !== '')
	return [...new Set(names)].sort((a, b) => a.localeCompare(b))
}

module.exports = {
	DEFAULT_SOURCE,
	VdisplayConfigError,
	screenKeys,
	findScreenKey,
	targetScreens,
	sourceValue,
	sourceText,
	withSource,
	shownScreen,
	screenView,
	sourceNames,
}
