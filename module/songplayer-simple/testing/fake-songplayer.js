'use strict'

const http = require('node:http')

/**
 * A real HTTP server shaped like SongPlayer's API (zbynekdrlik/songplayer
 * crates/sp-server/src/api/, read 2026-12-18), for tests.
 *
 *   GET  /api/v1/playlists        -> state.playlists (kind `test` left out, like list_playlists)
 *   GET  /api/v1/program          -> state.program
 *   POST /api/v1/program/cut      <- { source }; state.refuse[source] = { reason, error } answers 409;
 *                                    an unknown playlist 404 "unknown playlist"; -1 with
 *                                    state.inputOff 404; otherwise program.source moves, 200 + program
 *   POST /api/v1/playback/{id}/play|pause|skip|previous -> 204
 *   POST /api/v1/playlists/{id}/play-video <- { video_id, item_id? } -> 202
 *
 * state: { playlists, program, refuse: {}, inputOff?, hang?, requests: [] }
 */

const ALLOWED = [
	/^GET \/api\/v1\/playlists$/,
	/^GET \/api\/v1\/program$/,
	/^POST \/api\/v1\/program\/cut$/,
	/^POST \/api\/v1\/playback\/\d+\/(play|pause|skip|previous)$/,
	/^POST \/api\/v1\/playlists\/\d+\/play-video$/,
]

function defaultState() {
	return {
		playlists: [
			{ id: 4, name: 'ytslow', kind: 'youtube', is_active: true, ndi_output_name: 'SP-slow' },
			{ id: 7, name: 'ytfast', kind: 'youtube', is_active: true, ndi_output_name: 'SP-fast' },
			{ id: 99, name: 'probe', kind: 'test', is_active: true, ndi_output_name: 'SP-test' },
			{ id: 1303, name: 'ytvianoce', kind: 'youtube', is_active: true, ndi_output_name: 'SP-vianoce' },
			{ id: 1397, name: 'vianocny koncert', kind: 'presentation', is_active: true, ndi_output_name: 'SP-pres1397' },
		],
		program: {
			source: 1303,
			previous: null,
			transition: { kind: 'fade', duration_ms: 2000, active: null },
			cut_refused: [],
			on_air_item: { playlist_id: 1303, video_id: 55, position_ms: 83000, title: 'Tichá noc' },
		},
		refuse: {},
		requests: [],
	}
}

function send(res, status, body) {
	if (body === undefined) {
		res.writeHead(status)
		res.end()
		return
	}
	const text = typeof body === 'string' ? body : JSON.stringify(body)
	res.writeHead(status, { 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json' })
	res.end(text)
}

function startFakeSongPlayer(state = defaultState()) {
	return new Promise((resolve) => {
		const server = http.createServer((req, res) => {
			let raw = ''
			req.on('data', (c) => (raw += c))
			req.on('end', () => {
				const line = `${req.method} ${req.url}`
				const body = raw ? JSON.parse(raw) : undefined
				state.requests.push({ line, body, ua: req.headers['user-agent'] })
				if (!ALLOWED.some((r) => r.test(line))) return send(res, 404, 'not allowed by the fake')
				if (state.hang) return // never answers
				if (line === 'GET /api/v1/playlists') return send(res, 200, state.playlists.filter((p) => p.kind !== 'test'))
				if (line === 'GET /api/v1/program') return send(res, 200, state.program)
				if (line === 'POST /api/v1/program/cut') {
					const id = body.source
					if (state.refuse[id]) return send(res, 409, state.refuse[id])
					if (id === -1 && state.inputOff) return send(res, 404, 'the NDI input is disabled or has no source')
					if (id > 0 && !state.playlists.some((p) => p.id === id)) return send(res, 404, 'unknown playlist')
					if (id === state.program.source) return send(res, 200, state.program)
					state.program = { ...state.program, previous: state.program.source, source: id }
					return send(res, 200, state.program)
				}
				if (line.startsWith('POST /api/v1/playback/')) return send(res, 204)
				return send(res, 202, { ok: true })
			})
		})
		server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }))
	})
}

function stopFakeSongPlayer(fake) {
	return new Promise((resolve) => {
		fake.server.closeAllConnections()
		fake.server.close(() => resolve())
	})
}

module.exports = { startFakeSongPlayer, stopFakeSongPlayer, defaultState, ALLOWED }

/** A local port nobody listens on (taken, then released). */
function closedPort() {
	return new Promise((resolve) => {
		const s = http.createServer()
		s.listen(0, '127.0.0.1', () => {
			const { port } = s.address()
			s.close(() => resolve(port))
		})
	})
}

module.exports.closedPort = closedPort
