'use strict'

const http = require('node:http')

/**
 * A real HTTP server shaped like the bkshading service API
 * (camera-box bkshading/service/src/http.rs, v1.7.0-dev.785), for tests.
 *
 *   GET /api/cameras              -> { version, cameras } as they were when the
 *                                    request ARRIVED (a delayed answer is old)
 *   PUT /api/cameras/:id/params   -> applies the absolute values like the relay
 *                                    projection does, answers { ok: true };
 *                                    404 unknown camera, 502 relay down.
 *                                    `apertureStep` (sign = direction) moves the
 *                                    iris one fine lens step (FINE_STEP_AV); at
 *                                    the lens end it moves nothing and reports
 *                                    notApplied: ["apertureStep"], like the relay
 *
 * state: { cameras: [CameraView], requests: [], writes: [],
 *          hang?: bool, putStatus?: number, delayMs?: (method, url) => ms }
 */
/**
 * One fine iris step of the fake lens, in APEX Av: 1/6 stop, as PP cam6 moves
 * on `apertureStep` (f/2.8 -> 2.95 -> 3.1 -> 3.2 -> 3.3, shading#6).
 */
const FINE_STEP_AV = 1 / 6

function startFakeBkshading(state) {
	state.requests = state.requests || []
	state.writes = state.writes || []
	const server = http.createServer((req, res) => {
		let body = ''
		req.on('data', (chunk) => (body += chunk))
		req.on('end', () => {
			state.requests.push(`${req.method} ${req.url}`)
			if (state.hang) return // never answer: a wedged service
			// The service builds its answer from what it knows NOW; a slow answer is old news.
			const snapshot = req.method === 'GET' ? JSON.stringify({ version: '1.7.0-dev.785', cameras: state.cameras }) : null
			const delay = state.delayMs ? state.delayMs(req.method, req.url) : 0
			setTimeout(() => answer(state, req, res, body, snapshot), delay)
		})
	})
	return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

function json(res, status, value) {
	res.writeHead(status, { 'Content-Type': 'application/json' })
	res.end(JSON.stringify(value))
}

function answer(state, req, res, body, snapshot) {
	if (req.method === 'GET' && req.url === '/api/cameras') {
		if (state.getStatus && state.getStatus !== 200) {
			res.writeHead(state.getStatus, { 'Content-Type': 'text/plain' })
			return res.end('service busy')
		}
		res.writeHead(200, { 'Content-Type': 'application/json' })
		return res.end(snapshot)
	}
	const rec = req.url.match(/^\/api\/record\/(start|stop)$/)
	if (rec && req.method === 'POST') {
		// Like the service: a stop without confirm does nothing, a start carries no body here.
		if (rec[1] === 'stop' && (!body || JSON.parse(body).confirm !== true)) return json(res, 200, { error: 'confirm' })
		state.records = [...(state.records || []), [rec[1], body]]
		if (state.recordAnswer) return json(res, 200, state.recordAnswer)
		const on = rec[1] === 'start'
		for (const cam of state.cameras) {
			cam.record = { ...idleRecord(), wanted: on, expected: on, elapsedSeconds: on ? 0 : null }
			if (cam.state) cam.state.recording = { state: on ? 'recording' : 'idle', card: null, noCard: false }
		}
		return json(res, 200, { press: rec[1], ok: true, cameras: state.cameras.map((c) => ({ id: c.id, ok: true })) })
	}
	const m = req.url.match(/^\/api\/cameras\/([^/]+)\/params$/)
	if (m && req.method === 'PUT') {
		const id = decodeURIComponent(m[1])
		const cam = state.cameras.find((c) => c.id === id)
		if (!cam) {
			res.writeHead(404, { 'Content-Type': 'text/plain' })
			return res.end(`no camera '${id}'`)
		}
		if (state.putStatus && state.putStatus !== 200) {
			res.writeHead(state.putStatus, { 'Content-Type': 'text/plain' })
			return res.end('relay cam: connection refused')
		}
		if (!cam.reachable || !cam.state) {
			res.writeHead(502, { 'Content-Type': 'text/plain' })
			return res.end(`relay ${id} unreachable`)
		}
		const patch = JSON.parse(body)
		state.writes.push({ id, patch })
		const p = cam.state.params
		if (patch.iso !== undefined) p.iso = patch.iso
		if (patch.kelvin !== undefined) p.kelvin = patch.kelvin
		if (patch.tint !== undefined) p.tint = patch.tint
		if (patch.apertureStep !== undefined) {
			const choices = cam.state.caps.fNumberChoices
			const [minAv, maxAv] = [2 * Math.log2(choices[0]), 2 * Math.log2(choices[choices.length - 1])]
			const target = p.apertureAv + Math.sign(patch.apertureStep) * FINE_STEP_AV
			if (target < minAv - 1e-9 || target > maxAv + 1e-9) {
				cam.state.notApplied = ['apertureStep']
			} else {
				p.apertureAv = target
				p.apertureNorm = (target - minAv) / (maxAv - minAv)
				cam.state.notApplied = []
			}
		}
		if (patch.apertureNorm !== undefined) {
			const choices = cam.state.caps.fNumberChoices
			const idx = Math.round(patch.apertureNorm * (choices.length - 1))
			p.apertureNorm = patch.apertureNorm
			p.apertureAv = 2 * Math.log2(choices[idx])
		}
		return json(res, 200, { ok: true })
	}
	res.writeHead(404)
	res.end()
}

/** `cameras[].record` of a camera nobody asked to record (read live on strih-snv, 0.2.48, 2026-12-23). */
function idleRecord() {
	return { wanted: false, expected: false, working: null, elapsedSeconds: null, atLeast: false, alarm: null }
}

function stopFakeBkshading(server) {
	return new Promise((resolve) => {
		server.closeAllConnections?.()
		server.close(() => resolve())
	})
}

/** cam6 on companion-pp as bkshading reported it on 2026-10-14 (companion-updater#22). */
function ppCam6() {
	return {
		id: 'cam6',
		label: 'Cam 6',
		transport: 'cambox-relay',
		hasPreview: true,
		previewLive: true,
		reachable: true,
		grabFps: 60,
		grabFpsDesync: false,
		fpsSync: 'mismatch',
		fpsAlignSettable: false,
		state: {
			online: true,
			camera: 'USB PTP Class Camera',
			params: {
				apertureAv: 4.526068811667588,
				apertureNorm: 0.2307692307692308,
				iso: 1600,
				kelvin: 5000,
				tint: 0,
				shutter: 83,
				fps100: 5000,
				sensorFps100: 6000,
				focusDistance: 0,
			},
			caps: {
				isoChoices: [25, 100, 125, 160, 200, 250, 320, 400, 500, 640, 800, 1000, 1250, 1600, 2000, 2500, 3200, 4000, 5000, 6400, 8000, 10000, 12800, 16000],
				fNumberChoices: [2.8, 3.2, 3.5, 3.7, 4.0, 4.5, 4.8, 5.2, 5.6, 6.2, 6.7, 7.3, 8.0, 8.7, 9.5, 10.0, 11.0, 12.0, 14.0, 15.0, 16.0, 17.0, 19.0, 21.0, 22.0, 25.0, 27.0],
				shutterChoices: [50, 60, 80, 100, 120, 125, 160, 200, 240, 250, 320, 400, 500, 640, 800, 1000, 1250, 1600, 2000],
				fpsChoices: [],
				fpsMin: 5,
				fpsMax: 60,
				kelvinMin: 2500,
				kelvinMax: 10000,
			},
			fpsSupported: true,
			captureFps: 60,
			version: '1.7.0-dev.755',
			notApplied: [],
		},
	}
}

/** A camera whose relay is up but has no camera on USB (pp cam4 on 2026-10-14). */
function offlineCam(id) {
	return {
		id,
		label: `Cam ${id.replace(/\D/g, '')}`,
		transport: 'cambox-relay',
		reachable: true,
		state: { online: false, camera: null, params: { apertureAv: null, apertureNorm: null, iso: null, kelvin: null, tint: null }, caps: null, notApplied: [] },
	}
}

/** A camera whose relay does not answer (snv cameras on 2026-10-14). */
function unreachableCam(id) {
	return { id, label: `Cam ${id.replace(/\D/g, '')}`, transport: 'cambox-relay', reachable: false, state: null }
}

module.exports = { idleRecord, FINE_STEP_AV, startFakeBkshading, stopFakeBkshading, ppCam6, offlineCam, unreachableCam }
