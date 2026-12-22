'use strict'

/** Ready keys made from the mixer's own sources, so a new camera gets its key by itself. */
function presets(sources, { WHITE, RED, GREEN, BLACK }) {
	const button = (category, name, text, action, feedbacks) => ({
		type: 'button',
		category,
		name,
		style: { text, size: 'auto', color: WHITE, bgcolor: BLACK },
		steps: [{ down: [action], up: [] }],
		feedbacks: feedbacks.map(([feedbackId, options, bgcolor]) => ({ feedbackId, options, style: { bgcolor, color: WHITE } })),
	})
	const out = {}
	for (const { id, name } of sources) {
		out[`preview_${id}`] = button('Preview', name, name, { actionId: 'preview', options: { source: id } }, [
			['in_preview', { source: id }, GREEN],
			['on_program', { source: id }, RED],
		])
	}
	out.cut = button('Take', 'Cut', 'CUT', { actionId: 'take', options: { kind: 'cut', durationMs: '' } }, [])
	out.fade = button('Take', 'Fade', 'FADE', { actionId: 'take', options: { kind: 'fade', durationMs: '' } }, [['transition', {}, GREEN]])
	for (const [layer, label] of [['presenter', 'CG'], ['sp-program', 'CG SP']]) {
		out[`cg_${layer}`] = button('CG', label, label, { actionId: 'cg', options: { layer, on: 'toggle', fadeMs: '' } }, [['cg_on', { layer }, RED]])
	}
	out.recording = button('Recording', 'Recording', 'REC\\n$(vswitcher:recording_time)', { actionId: 'recording', options: { on: 'toggle' } }, [['recording', {}, RED]])
	return out
}

module.exports = { presets }
