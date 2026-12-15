'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const v = require('./vdisplay')

const twoScreens = () => ({
	version: 2,
	cpus: [0, 1],
	screens: {
		'HDMI-A-1': { enabled: true, video: { ndi_source: 'A', bandwidth: 'full' }, audio: { source: 'off' }, output: { card: 'auto', mode: 'auto' } },
		'HDMI-A-2': { enabled: false, video: { ndi_source: null, bandwidth: 'preview' }, audio: { source: 'off' }, output: { card: 'auto', mode: 'auto' } },
	},
})

test('targetScreens: blank = every screen, a name matches ignoring case, unknown and empty configs are refused', () => {
	assert.deepEqual(v.targetScreens(twoScreens(), ''), ['HDMI-A-1', 'HDMI-A-2'])
	assert.deepEqual(v.targetScreens(twoScreens(), '  hdmi-a-2 '), ['HDMI-A-2'])
	assert.throws(() => v.targetScreens(twoScreens(), 'DP-1'), /no screen "DP-1".*HDMI-A-1, HDMI-A-2/)
	assert.throws(() => v.targetScreens({ version: 2, screens: {} }, ''), /has no screens/)
})

test('sourceValue / sourceText: blank and "(default)" mean null, the fleet default', () => {
	assert.equal(v.sourceValue(''), null)
	assert.equal(v.sourceValue(' (default) '), null)
	assert.equal(v.sourceValue(' STRIH-SNV (2ME PGM) '), 'STRIH-SNV (2ME PGM)')
	assert.equal(v.sourceText(null), '(default)')
	assert.equal(v.sourceText('X'), 'X')
})

test('withSource changes only video.ndi_source on the given screens and keeps every other field', () => {
	const config = twoScreens()
	const next = v.withSource(config, ['HDMI-A-2'], 'B')
	assert.equal(next.screens['HDMI-A-2'].video.ndi_source, 'B')
	assert.equal(next.screens['HDMI-A-2'].video.bandwidth, 'preview')
	assert.deepEqual(next.screens['HDMI-A-1'], config.screens['HDMI-A-1'])
	assert.deepEqual(next.cpus, [0, 1])
	assert.deepEqual(Object.keys(next), Object.keys(config))
	assert.equal(config.screens['HDMI-A-2'].video.ndi_source, null, 'the read config is not modified')
})

test('withSource returns null when every screen already has the source (null included)', () => {
	assert.equal(v.withSource(twoScreens(), ['HDMI-A-1'], 'A'), null)
	assert.equal(v.withSource(twoScreens(), ['HDMI-A-2'], null), null)
	assert.notEqual(v.withSource(twoScreens(), ['HDMI-A-1', 'HDMI-A-2'], 'A'), null)
})

test('withSource on a screen without a video section adds only ndi_source', () => {
	const next = v.withSource({ version: 2, screens: { auto: { enabled: true } } }, ['auto'], 'A')
	assert.deepEqual(next.screens.auto, { enabled: true, video: { ndi_source: 'A' } })
	assert.equal(v.withSource({ version: 2, screens: { auto: { enabled: true } } }, ['auto'], null), null)
})

test('shownScreen: the named one, else the first enabled one, else the first', () => {
	const status = { screens: { 'HDMI-A-1': { enabled: false }, 'HDMI-A-2': { enabled: true } } }
	assert.equal(v.shownScreen(status, ''), 'HDMI-A-2')
	assert.equal(v.shownScreen(status, 'hdmi-a-1'), 'HDMI-A-1')
	assert.equal(v.shownScreen(status, 'DP-9'), 'HDMI-A-2')
	assert.equal(v.shownScreen({ screens: { a: { enabled: false } } }, ''), 'a')
	assert.equal(v.shownScreen({ screens: {} }, ''), undefined)
})

test('screenView shows what plays and what is configured, "-" for unknowns', () => {
	const status = {
		config: twoScreens(),
		screens: {
			'HDMI-A-1': { health: 'ok', ndi_connected: true, ndi_source_name: 'A' },
			'HDMI-A-2': { health: 'bad', ndi_connected: false, ndi_source_name: null },
		},
	}
	assert.deepEqual(v.screenView(status, 'HDMI-A-1'), { screen: 'HDMI-A-1', active: 'A', connected: 'yes', configured: 'A', health: 'ok' })
	assert.deepEqual(v.screenView(status, 'HDMI-A-2'), { screen: 'HDMI-A-2', active: '-', connected: 'no', configured: '(default)', health: 'bad' })
	assert.deepEqual(v.screenView(null, undefined), { screen: '-', active: '-', connected: 'no', configured: '-', health: '-' })
})

test('sourceNames: names only, sorted, no duplicates or blanks, tolerant of a bad answer', () => {
	assert.deepEqual(v.sourceNames({ ndi: [{ name: 'b' }, { name: 'A' }, { name: 'b' }, { name: '' }, {}] }), ['A', 'b'])
	assert.deepEqual(v.sourceNames({ errors: ['no NDI runtime'] }), [])
	assert.deepEqual(v.sourceNames(null), [])
})
