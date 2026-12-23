'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { clock, failures, keyView, summary } = require('./record')
const { RECORD_TIMEOUT_MS } = require('./client')

const cam = (n, record = {}, recording) => ({
	id: `cam${n}`,
	label: `Cam ${n}`,
	state: { recording: recording ? { state: recording } : null },
	record: { wanted: false, expected: false, working: null, elapsedSeconds: null, atLeast: false, alarm: null, ...record },
})
const own = { armed: false, failed: [], age: 0 }
const view = (cams, o = {}) => keyView(summary(cams), { ...own, ...o })

test('a press is a stop when any camera records or should', () => {
	assert.equal(summary([cam(1), cam(2)]).active, false)
	assert.equal(summary([cam(1), cam(2, {}, 'recording')]).active, true)
	assert.equal(summary([cam(1), cam(2, { wanted: true })]).active, true)
	assert.equal(summary([cam(1), cam(2, { expected: true })]).active, true)
	assert.equal(summary([cam(1, {}, 'idle')]).active, false)
	assert.equal(summary([]).known, false)
	assert.equal(summary([{ id: 'cam1', state: null }]).known, false)
})

test('the longest recording gives the time, and it runs between polls', () => {
	const cams = [cam(1, { expected: true, elapsedSeconds: 10 }, 'recording'), cam(2, { expected: true, elapsedSeconds: 3700, atLeast: true }, 'recording')]
	assert.deepEqual(view(cams, { age: 1.5 }), { state: 'recording', text: 'KARTY\n1:01:41+' })
	assert.equal(view([cam(1, {}, 'recording')]).text, 'KARTY\nNAHRÁVA')
	assert.equal(clock(59.9), '0:00:59')
})

test('an alarm names the camera; a nearly full card yields to a worse one', () => {
	assert.deepEqual(view([cam(1, { expected: true, alarm: 'card-low' })]), { state: 'alarm', text: 'Cam 1\nmálo miesta' })
	assert.equal(view([cam(1, { alarm: 'card-low' }), cam(5, { alarm: 'no-card' })]).text, 'Cam 5 +1\nbez karty')
	assert.deepEqual(view([cam(3, { alarm: 'new-word' })]), { state: 'alarm', text: 'Cam 3\nnew-word' })
})

test('armed comes first, then working, then a failed press, then the alarm', () => {
	const cams = [cam(1, { wanted: true, working: 'stop', alarm: 'silent' })]
	const failed = [{ name: 'Cam 7', why: 'no-card' }]
	assert.equal(view(cams, { armed: true, failed }).state, 'armed')
	assert.deepEqual(view(cams, { failed }), { state: 'working', text: 'KARTY\nstop...' })
	assert.equal(view([cam(1, { alarm: 'silent' })], { failed }).text, 'Cam 7\nbez karty')
	assert.equal(view([cam(1, { working: 'start' })]).text, 'KARTY\nštart...')
	// The stop came from elsewhere meanwhile: nothing is left to confirm.
	assert.equal(view([cam(1)], { armed: true }).state, 'idle')
})

test('recording is shown only when a camera says so', () => {
	assert.deepEqual(view([cam(1, { wanted: true })]), { state: 'unknown', text: 'KARTY\n?' })
	assert.notEqual(view([cam(1)]).text, view([cam(1, {}, 'recording')]).text)
})

test('a camera at work does not hide the alarm of another one', () => {
	assert.equal(view([cam(1, { wanted: true, working: 'start' }), cam(2, { wanted: true, alarm: 'not-recording' })]).text, 'Cam 2\nnenahráva')
})

test('a camera that did not follow is told apart for a start and a stop', () => {
	const text = (press) => view([cam(1)], { failed: failures({ press, ok: false, cameras: [{ id: 'cam1', ok: false, refusal: 'camera-did-not-follow' }] }, [cam(1)]) }).text
	assert.equal(text('start'), 'Cam 1\nnezačala')
	assert.equal(text('stop'), 'Cam 1\nnezastavila')
})

test('only real refusals are failures', () => {
	const cams = [cam(1), cam(2)]
	assert.deepEqual(failures({ ok: true, cameras: [{ id: 'cam1', ok: true }, { id: 'cam2', ok: false, refusal: 'hidden' }] }, cams), [])
	assert.deepEqual(
		failures({ ok: false, cameras: [{ id: 'cam1', ok: false, refusal: 'no-card' }, { id: 'cam2', ok: false, refusal: 'bluetooth' }] }, cams).map((f) => [f.name, f.why]),
		[['Cam 1', 'no-card']],
	)
	const nobody = failures({ ok: false, cameras: [{ id: 'cam2', ok: false, refusal: 'hidden' }] }, cams)
	assert.equal(view(cams, { failed: nobody }).text, 'KARTY\nžiadna kam.')
	assert.equal(failures({ error: 'malformed' }, cams)[0].why, 'malformed')
})

test('the client waits longer than the 40 s the service may need', () => assert.ok(RECORD_TIMEOUT_MS > 40000))
