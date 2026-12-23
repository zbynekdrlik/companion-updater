'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const vs = require('./state')

const state = {
	rev: 5,
	program: 'cam5',
	preview: 'cam2',
	sources: [
		{ id: 'cam2', name: 'Cam 2', kind: 'camera', signal: 'ok' },
		{ id: 'cam5', name: 'Vľavo', kind: 'camera', signal: 'ok' },
		{ id: 'bible', name: 'cam2', kind: 'page', signal: 'ok' },
	],
}

test('a change replaces whole parts and moves the number', () => {
	const next = vs.applyChange(state, { rev: 6, set: { program: 'cam2', newPart: 1 } })
	assert.equal(next.program, 'cam2')
	assert.equal(next.preview, 'cam2')
	assert.equal(next.rev, 6)
	assert.equal(next.newPart, 1)
	assert.equal(state.program, 'cam5')
})

test('a source is found by id first, then by name, in any case', () => {
	assert.equal(vs.resolveSource(' CAM2 ', state), 'cam2')
	assert.equal(vs.resolveSource('vľavo', state), 'cam5')
	assert.equal(vs.resolveSource('cam9', state), 'cam9')
	assert.equal(vs.resolveSource('cam1', null), 'cam1')
})

test('choices can be limited to a kind', () => {
	assert.deepEqual(vs.choices(state, ['page']), [{ id: 'bible', label: 'cam2 (bible)' }])
	assert.equal(vs.choices(state).length, 3)
	assert.deepEqual(vs.choices(null), [])
})

test('CG counts as on while it fades in, not while it fades out', () => {
	const cg = (s) => ({ cg: { presenter: { state: s } } })
	assert.equal(vs.cgOn(cg('on'), 'presenter'), true)
	assert.equal(vs.cgOn(cg('fading-in'), 'presenter'), true)
	assert.equal(vs.cgOn(cg('fading-out'), 'presenter'), false)
	assert.equal(vs.cgOn(cg('off'), 'presenter'), false)
	assert.equal(vs.cgOn(cg('on'), 'sp-program'), false)
	assert.equal(vs.cgOn(null, 'presenter'), false)
})

test('the recording time runs from the start with its offset', () => {
	const now = Date.parse('2026-12-22T11:02:03+01:00')
	assert.equal(vs.recordingTime({ recording: { active: true, file: 'x.mkv', since: '2026-12-22T10:00:00+01:00' } }, now), '1:02:03')
	assert.equal(vs.recordingTime({ recording: { active: true, file: 'x.mkv', since: '2026-12-22T11:02:05+01:00' } }, now), '0:00:00')
	assert.equal(vs.recordingTime({ recording: { active: true, file: 'x.mkv' } }, now), '')
	assert.equal(vs.recordingTime({ recording: { active: true, since: '2026-12-22T10:00:00+01:00' } }, now), '')
	assert.equal(vs.recordingTime({ recording: { active: false, since: '2026-12-22T10:00:00+01:00' } }, now), '')
})

test('every defined variable gets a value, connected or not', () => {
	const ids = vs.VARIABLES.map((v) => v.variableId).sort()
	assert.deepEqual(Object.keys(vs.variables(state, 0)).sort(), ids)
	assert.deepEqual(Object.keys(vs.variables(null, 0)).sort(), ids)
	assert.equal(vs.variables(null, 0).connected, 'no')
	assert.equal(vs.variables(null, 0).program, '')
	assert.equal(vs.variables(state, 0).program_name, 'Vľavo')
})

test('a length is empty, whole milliseconds, or refused', () => {
	assert.equal(vs.parseMs(''), undefined)
	assert.equal(vs.parseMs(undefined), undefined)
	assert.equal(vs.parseMs(' 500 '), 500)
	assert.equal(vs.parseMs('0'), 0)
	for (const bad of ['abc', '-1', '1.5', '$(custom:x)', 'Infinity']) assert.equal(vs.parseMs(bad), null)
})
