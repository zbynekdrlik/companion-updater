'use strict'

/** Ready keys made from the mixer's own sources, so a new camera gets its key by itself. */
function presets(sources, ndi, { WHITE, RED, GREEN, ORANGE, BLACK }) {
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
	out.recording.feedbacks.push({ feedbackId: 'recording_waiting', options: { source: 'program' }, style: { bgcolor: ORANGE, color: WHITE } })
	for (const { id, name } of sources.filter((s) => s.kind === 'camera')) {
		out[`camera_recording_${id}`] = button('Recording', `${name} alone`, `REC\\n${name}`, { actionId: 'camera_recording', options: { camera: id, on: 'toggle' } }, [
			['camera_recording', { camera: id }, RED],
			['recording_waiting', { source: id }, ORANGE],
		])
	}
	for (const { id, name } of ndi) {
		out[`ndi_${id}`] = button('NDI', name, `NDI\\n${name}`, { actionId: 'ndi', options: { output: id, on: 'toggle' } }, [
			['ndi_on', { output: id }, GREEN],
			['ndi_lost', { output: id }, ORANGE],
		])
	}
	const beside = { view: 'shading', area: 1, field: 0 }
	out.false_color = button('Shading', 'False colour', 'FALSE\\n$(vswitcher:false_color)', { actionId: 'false_color', options: { ...beside, falseColor: 'next' } }, [['false_color', beside, GREEN]])
	return out
}

module.exports = { presets }
