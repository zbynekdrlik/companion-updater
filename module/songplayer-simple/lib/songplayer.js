'use strict'

/**
 * Pure logic: SongPlayer's sources and program state as Companion shows them.
 *
 * A key names its source by text, never by id: playlist ids differ per rig
 * (ytvianoce is 1303 on snv and 912 on pp) while the scene label is the same.
 * The text matches, case-insensitively: a fixed source's label, a playlist's
 * scene (`ndi_output_name`, e.g. "SP-fast"), its name ("ytfast"), or its id.
 */

/** SongPlayer's fixed sources (crates/sp-server, PROGRAM_INPUT_ID / BLANK / SHARE). */
const FIXED = [
	{ id: -1, label: 'OBS manuál', scene: 'OBS manuál', name: 'OBS manuál', kind: 'input' },
	{ id: -2, label: 'Blank', scene: 'Blank', name: 'Blank', kind: 'blank' },
	{ id: -3, label: 'Zdieľanie NB', scene: 'Zdieľanie NB', name: 'Zdieľanie NB', kind: 'share' },
]

/** Active, non-test playlists as sources: { id, label, scene, name, kind }. */
function playlistSources(playlists) {
	return (Array.isArray(playlists) ? playlists : [])
		.filter((p) => p && Number.isInteger(p.id) && p.kind !== 'test' && p.is_active !== false)
		.map((p) => {
			const scene = String(p.ndi_output_name || p.name || p.id)
			return { id: p.id, label: scene, scene, name: String(p.name || ''), kind: String(p.kind || '') }
		})
}

/** Every source a cut can name: the playlists, then the fixed ones. */
function allSources(playlists) {
	return [...playlistSources(playlists), ...FIXED]
}

function norm(text) {
	return String(text ?? '')
		.trim()
		.toLowerCase()
}

/** The source a key's text names, or null. */
function resolveSource(text, sources) {
	const wanted = norm(text)
	if (!wanted) return null
	for (const s of sources) if (norm(s.scene) === wanted) return s
	for (const s of sources) if (norm(s.name) === wanted) return s
	if (/^-?\d+$/.test(wanted)) {
		const id = Number(wanted)
		const found = sources.find((s) => s.id === id)
		if (found) return found
	}
	return null
}

/** The label of a source id ('-' when none, `#<id>` when not in the list). */
function labelOf(id, sources) {
	if (id === null || id === undefined) return '-'
	const s = sources.find((x) => x.id === id)
	return s ? s.label : `#${id}`
}

/** A choice list for dropdowns: id = the scene label in lower case (what a key stores). */
function choices(sources) {
	return sources.map((s) => ({ id: norm(s.scene), label: s.name && norm(s.name) !== norm(s.scene) ? `${s.scene} (${s.name})` : s.scene }))
}

function mmss(ms) {
	if (!Number.isFinite(ms) || ms < 0) return '-'
	const total = Math.floor(ms / 1000)
	const m = Math.floor(total / 60)
	const s = total % 60
	return `${m}:${String(s).padStart(2, '0')}`
}

/** The ids a cut refuses now (`cut_refused` may be null when SongPlayer cannot read its playlists). */
function refusedIds(program) {
	const list = program && Array.isArray(program.cut_refused) ? program.cut_refused : []
	return new Set(list.map((r) => r && r.source).filter((x) => x !== undefined))
}

/** A fade is running (`transition.active` is null while idle). */
function fading(program) {
	return Boolean(program && program.transition && program.transition.active)
}

/** Variable values for a program state (null = not connected). */
function variables(program, sources, previewId) {
	const item = program ? program.on_air_item : null
	return {
		program: program ? labelOf(program.source, sources) : '-',
		previous: program ? labelOf(program.previous, sources) : '-',
		preview: labelOf(previewId, sources),
		on_air_title: item && item.title ? String(item.title) : '-',
		on_air_position: item ? mmss(item.position_ms) : '-',
		fading: fading(program) ? 'yes' : 'no',
		connected: program ? 'yes' : 'no',
	}
}

module.exports = { FIXED, playlistSources, allSources, resolveSource, labelOf, choices, mmss, refusedIds, fading, variables, norm }
