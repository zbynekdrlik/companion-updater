'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const sp = require('./songplayer')
const { defaultState } = require('../testing/fake-songplayer')

const playlists = defaultState().playlists
const sources = sp.allSources(playlists)

test('sources = active non-test playlists, then the fixed three', () => {
	assert.deepEqual(
		sources.map((s) => s.id),
		[4, 7, 1303, 1397, -1, -2, -3],
	)
	const inactive = sp.allSources([{ id: 5, name: 'yt90s', kind: 'youtube', is_active: false, ndi_output_name: 'SP-90s' }])
	assert.deepEqual(
		inactive.map((s) => s.id),
		[-1, -2, -3],
	)
})

test('a key names its source by scene, name or id, in any case', () => {
	assert.equal(sp.resolveSource('sp-vianoce', sources).id, 1303)
	assert.equal(sp.resolveSource(' SP-FAST ', sources).id, 7)
	assert.equal(sp.resolveSource('ytslow', sources).id, 4)
	assert.equal(sp.resolveSource('1397', sources).id, 1397)
	assert.equal(sp.resolveSource('blank', sources).id, -2)
	assert.equal(sp.resolveSource('obs manuál', sources).id, -1)
	assert.equal(sp.resolveSource('-3', sources).id, -3)
	assert.equal(sp.resolveSource('SP-test', sources), null)
	assert.equal(sp.resolveSource('', sources), null)
	assert.equal(sp.resolveSource('12345', sources), null)
})

test('labels: scene, #id for an unknown one, - for none', () => {
	assert.equal(sp.labelOf(1303, sources), 'SP-vianoce')
	assert.equal(sp.labelOf(-2, sources), 'Blank')
	assert.equal(sp.labelOf(555, sources), '#555')
	assert.equal(sp.labelOf(null, sources), '-')
})

test('dropdown choices store the scene in lower case and show the name', () => {
	const c = sp.choices(sources)
	assert.deepEqual(c[0], { id: 'sp-slow', label: 'SP-slow (ytslow)' })
	assert.deepEqual(c.find((x) => x.id === 'blank'), { id: 'blank', label: 'Blank' })
})

test('variables from a program state, and all - without one', () => {
	const program = { ...defaultState().program, previous: 7, transition: { kind: 'fade', duration_ms: 2000, active: { from: 7 } } }
	assert.deepEqual(sp.variables(program, sources, 4), {
		program: 'SP-vianoce',
		previous: 'SP-fast',
		preview: 'SP-slow',
		on_air_title: 'Tichá noc',
		on_air_position: '1:23',
		fading: 'yes',
		connected: 'yes',
	})
	assert.deepEqual(sp.variables(null, sources, null), {
		program: '-',
		previous: '-',
		preview: '-',
		on_air_title: '-',
		on_air_position: '-',
		fading: 'no',
		connected: 'no',
	})
})

test('refused ids read cut_refused, and a null list refuses nothing', () => {
	assert.deepEqual([...sp.refusedIds({ cut_refused: [{ source: -1, reason: 'input_inactive' }] })], [-1])
	assert.equal(sp.refusedIds({ cut_refused: null }).size, 0)
	assert.equal(sp.mmss(605000), '10:05')
	assert.equal(sp.mmss(undefined), '-')
})
