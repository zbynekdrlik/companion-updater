'use strict'

const http = require('node:http')
const crypto = require('node:crypto')

/**
 * A real HTTP server shaped like the vdisplay service API
 * (zbynekdrlik/vstack display/vdisplay/src/api.rs, v0.1.46), for tests.
 *
 *   GET /api/status   -> { app, version, health, problems, config, screens: { <key>: { enabled,
 *                        health, ndi_connected, ndi_source_name } } }; a screen plays
 *                        its configured source, or `defaultSource` when that is null,
 *                        unless `offline` names the source as not on the network
 *   GET /api/sources  -> { ndi: [{ name, address }], pcms, cards, errors }; `sourcesStatus`
 *                        503 answers like a listing that waited too long for its turn
 *   GET /api/config   -> the config + ETag (a hash of the config, like Config::etag)
 *   PUT /api/config   <- the whole config; If-Match must name the current ETag (else 412),
 *                        keys outside the shape are refused with 400 (deny_unknown_fields)
 *
 * state: { config, sourceNames, defaultSource, offline: [], requests: [], puts: [],
 *          hang?: bool, sourcesStatus?: number, beforePut?: (state) => void,
 *          statusDelayMs?: number }  a delayed status answer is built when the request ARRIVED
 */

const SCREEN_KEYS = new Set(['enabled', 'video', 'audio', 'output'])
const VIDEO_KEYS = new Set(['ndi_source', 'bandwidth'])

function etagOf(config) {
	return `"${crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 16)}"`
}

/** What Config::from_json would refuse, as its error text; null = valid. */
function refusal(config) {
	if (!config || config.version !== 2 || typeof config.screens !== 'object') return 'version: expected 2 with screens'
	for (const [key, screen] of Object.entries(config.screens)) {
		for (const k of Object.keys(screen)) if (!SCREEN_KEYS.has(k)) return `screens.${key}: unknown field \`${k}\``
		for (const k of Object.keys(screen.video || {})) if (!VIDEO_KEYS.has(k)) return `screens.${key}.video: unknown field \`${k}\``
		const src = screen.video ? screen.video.ndi_source : null
		if (src !== null && src !== undefined && (typeof src !== 'string' || src.trim() === '')) return `screens.${key}.video.ndi_source: blank`
	}
	return null
}

function statusOf(state) {
	const screens = {}
	for (const [key, screen] of Object.entries(state.config.screens)) {
		const wanted = screen.video && screen.video.ndi_source ? screen.video.ndi_source : state.defaultSource
		const playing = screen.enabled !== false && wanted && !(state.offline || []).includes(wanted)
		screens[key] = {
			health: playing ? 'ok' : 'bad',
			problems: playing ? [] : ['no NDI source connected'],
			enabled: screen.enabled !== false,
			output: playing ? `/dev/dri/card0 ${key} 1920x1080@50` : null,
			ndi_connected: Boolean(playing),
			ndi_source_name: playing ? wanted : null,
		}
	}
	const bad = Object.entries(screens).filter(([, s]) => s.health !== 'ok')
	return {
		app: 'vdisplay',
		version: '0.1.46',
		run_id: '19b2c3d4-1234',
		health: bad.length ? 'bad' : 'ok',
		problems: bad.map(([k, s]) => `${k}: ${s.problems.join(', ')}`),
		config: state.config,
		config_error: null,
		screens,
		receivers: [],
	}
}

function json(res, status, value, headers = {}) {
	res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
	res.end(JSON.stringify(value))
}

function startFakeVdisplay(state) {
	state.requests = state.requests || []
	state.puts = state.puts || []
	const server = http.createServer((req, res) => {
		let body = ''
		req.on('data', (chunk) => (body += chunk))
		req.on('end', () => {
			state.requests.push(`${req.method} ${req.url}`)
			if (state.hang) return // never answer: a wedged service
			if (req.method === 'GET' && req.url === '/api/status') {
				const snapshot = statusOf(state) // the service answers what it knew when asked
				return setTimeout(() => json(res, 200, snapshot), state.statusDelayMs || 0)
			}
			if (req.method === 'GET' && req.url === '/api/sources') {
				if (state.sourcesStatus === 503) return json(res, 503, { error: 'an earlier listing is still running after 20s' }, { 'Retry-After': '20' })
				return json(res, 200, {
					ndi: (state.sourceNames || []).map((name, i) => ({ name, address: `10.77.9.${10 + i}:5961` })),
					pcms: ['hdmi:CARD=PCH,DEV=0'],
					cards: [],
					errors: [],
				})
			}
			if (req.method === 'GET' && req.url === '/api/config') return json(res, 200, state.config, { ETag: etagOf(state.config) })
			if (req.method === 'PUT' && req.url === '/api/config') {
				let cfg
				try {
					cfg = JSON.parse(body)
				} catch (err) {
					return json(res, 400, { error: `not JSON: ${err.message}` })
				}
				const why = refusal(cfg)
				if (why) return json(res, 400, { error: why })
				if (state.beforePut) state.beforePut(state)
				const want = req.headers['if-match']
				const now = etagOf(state.config)
				if (want !== undefined && want !== now) {
					return json(res, 412, { error: `config changed since it was read (If-Match ${want}, now ${now})` })
				}
				state.puts.push({ ifMatch: want, userAgent: req.headers['user-agent'], config: cfg })
				state.config = cfg
				return json(res, 200, cfg)
			}
			json(res, 404, { error: 'not found' })
		})
	})
	return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

function stopFakeVdisplay(server) {
	server.closeAllConnections()
	return new Promise((resolve) => server.close(() => resolve()))
}

/** One screen, as besiedka's install writes it (a full v2 config with every field). */
function oneScreenConfig(source = 'STRIH-SNV (2ME PGM)') {
	return {
		version: 2,
		cpus: null,
		screens: {
			'HDMI-A-1': {
				enabled: true,
				video: { ndi_source: source, bandwidth: 'full' },
				audio: { source: 'ndi', pcm: 'hdmi:CARD=PCH,DEV=0', gain_db: 0, latency_ms: 40, sync: 'lowest_latency' },
				output: { card: 'auto', mode: 'auto' },
			},
		},
	}
}

module.exports = { startFakeVdisplay, stopFakeVdisplay, oneScreenConfig, etagOf }
