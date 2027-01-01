'use strict'

/**
 * Pure helpers over the state wall-server sends (zbynekdrlik/wall-bridge, `/api/v1/openapi.json`).
 * Unknown words and missing parts are passed over: API v1 only grows.
 */

const YES = 'yes'
const NO = 'no'

/** Take over a `change`: every key in `set` is a whole top-level part. */
function applyChange(state, change) {
	return { ...state, ...change.set, rev: change.rev }
}

/** The scenes in the order of a service, as choices of an option. They are files there, so the list can change. */
function sceneChoices(state) {
	return (state?.scenes ?? []).map(({ key, scene }) => ({ id: key, label: scene?.name || key }))
}

const nameOf = (state, key) => (key ? (sceneChoices(state).find((c) => c.id === key)?.label ?? key) : '')

/** Off, nothing is drawn or sent, whatever `on` still says. */
const isOff = (state) => Boolean(state?.isOff)
const onWall = (state) => (state && !isOff(state) ? (state.on?.scene ?? null) : null)
const comingScene = (state) => (state && !isOff(state) ? (state.coming ?? null) : null)
const isBehind = (state) => onWall(state) !== null && Boolean(state.on.isBehind)

const VARIABLES = [
	{ variableId: 'connected', name: 'wall-bridge answers (yes/no)' },
	{ variableId: 'off', name: 'The wall is off in wall-bridge, no scene can be started (yes/no)' },
	{ variableId: 'scene', name: 'Scene on the wall, its name' },
	{ variableId: 'scene_key', name: 'Scene on the wall, its key' },
	{ variableId: 'coming', name: 'Scene that was started and comes, its name' },
	{ variableId: 'behind', name: 'The scene was changed since it came (yes/no)' },
	{ variableId: 'troubles', name: 'How many troubles wall-bridge has' },
	{ variableId: 'version', name: 'Version of wall-bridge' },
]

/** Values of VARIABLES. Without a state (not connected) everything but `connected` is empty. */
function variables(state) {
	if (!state) return Object.fromEntries(VARIABLES.map(({ variableId: id }) => [id, id === 'connected' ? NO : '']))
	const flag = (on) => (on ? YES : NO)
	return {
		connected: YES,
		off: flag(isOff(state)),
		scene: nameOf(state, onWall(state)),
		scene_key: onWall(state) ?? '',
		coming: nameOf(state, comingScene(state)),
		behind: flag(isBehind(state)),
		troubles: (state.troubles ?? []).length,
		version: state.version ?? '',
	}
}

module.exports = { VARIABLES, applyChange, comingScene, isBehind, isOff, onWall, sceneChoices, variables }
