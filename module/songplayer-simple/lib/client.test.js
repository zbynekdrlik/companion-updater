'use strict'

const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { SongPlayerClient, SongPlayerError } = require('./client')
const { startFakeSongPlayer, stopFakeSongPlayer, closedPort } = require('../testing/fake-songplayer')

let fake
let client
beforeEach(async () => {
	fake = await startFakeSongPlayer()
	client = new SongPlayerClient({ baseUrl: `http://127.0.0.1:${fake.port}/`, userAgent: 'test-ua', readTimeoutMs: 300, writeTimeoutMs: 300 })
})
afterEach(() => stopFakeSongPlayer(fake))

test('reads program and playlists (test kind never listed)', async () => {
	assert.equal((await client.program()).source, 1303)
	const lists = await client.playlists()
	assert.ok(!lists.some((p) => p.kind === 'test'))
	assert.equal(fake.state.requests[0].ua, 'test-ua')
})

test('cut 200 returns the new program, sends { source }', async () => {
	const program = await client.cut(7)
	assert.equal(program.source, 7)
	assert.equal(program.previous, 1303)
	assert.deepEqual(fake.state.requests.at(-1).body, { source: 7 })
})

test('cut 409 throws with status, reason and the Slovak error', async () => {
	fake.state.refuse[-1] = { reason: 'input_inactive', error: 'Vstup OBS manuál je vypnutý' }
	await assert.rejects(client.cut(-1), (err) => {
		assert.ok(err instanceof SongPlayerError)
		assert.equal(err.status, 409)
		assert.equal(err.body.reason, 'input_inactive')
		assert.match(err.message, /Vstup OBS manuál je vypnutý/)
		return true
	})
})

test('cut 404 carries the text answer', async () => {
	await assert.rejects(client.cut(5555), (err) => err.status === 404 && /unknown playlist/.test(err.message))
})

test('a host that never answers times out with a clear message', async () => {
	fake.state.hang = true
	await assert.rejects(client.program(), /no answer within 300 ms/)
})

test('a dead host fails with the cause', async () => {
	const dead = new SongPlayerClient({ baseUrl: `http://127.0.0.1:${await closedPort()}`, readTimeoutMs: 300 })
	await assert.rejects(dead.program(), /ECONNREFUSED/)
})

test('transport and play-video hit the right routes with the right body', async () => {
	await client.transport(7, 'skip')
	await client.playVideo(1397, 12, 3)
	await client.playVideo(1397, 13)
	const lines = fake.state.requests.map((r) => r.line)
	assert.deepEqual(lines, ['POST /api/v1/playback/7/skip', 'POST /api/v1/playlists/1397/play-video', 'POST /api/v1/playlists/1397/play-video'])
	assert.deepEqual(fake.state.requests[1].body, { video_id: 12, item_id: 3 })
	assert.deepEqual(fake.state.requests[2].body, { video_id: 13 })
	await assert.rejects(client.transport(7, 'stop'), /unknown transport command/)
})
