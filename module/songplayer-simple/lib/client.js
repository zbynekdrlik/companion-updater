'use strict'

/**
 * Minimal client for SongPlayer's HTTP API (zbynekdrlik/songplayer,
 * crates/sp-server/src/api/, read 2026-12-18). No auth, LAN only.
 *   GET  /api/v1/playlists                      -> [{ id, name, kind, is_active, ndi_output_name, ... }] (no `test` kind)
 *   GET  /api/v1/program                        -> { source, previous, transition: { kind, duration_ms, active }, cut_refused, on_air_item, ... }
 *   POST /api/v1/program/cut { source }         -> 200 the new program state; 409 { reason, error }; 404 text (unknown
 *                                                  playlist, NDI input off or without a source, nobody shares a screen)
 *   POST /api/v1/playback/{id}/play|pause|skip|previous -> 204
 *   POST /api/v1/playlists/{id}/play-video { video_id, item_id? } -> 2xx
 */

const READ_TIMEOUT_MS = 2000
/** A cut persists the selection and starts the switch before it answers. */
const WRITE_TIMEOUT_MS = 5000
const TRANSPORT = ['play', 'pause', 'skip', 'previous']

class SongPlayerError extends Error {
	constructor(message, status, body) {
		super(message)
		this.name = 'SongPlayerError'
		this.status = status
		this.body = body
	}
}

function errorText(err) {
	if (!err) return 'unknown error'
	const cause = err.cause && (err.cause.code || err.cause.message)
	return cause ? `${err.message} (${cause})` : err.message
}

function jsonOrNull(text) {
	try {
		return JSON.parse(text)
	} catch {
		return null
	}
}

class SongPlayerClient {
	/**
	 * @param {object} opts
	 * @param {string} opts.baseUrl e.g. http://resolume-snv.lan:8920
	 * @param {string} [opts.userAgent]
	 * @param {number} [opts.readTimeoutMs]
	 * @param {number} [opts.writeTimeoutMs]
	 * @param {typeof fetch} [opts.fetchImpl]
	 */
	constructor({ baseUrl, userAgent = 'companion songplayer-simple', readTimeoutMs = READ_TIMEOUT_MS, writeTimeoutMs = WRITE_TIMEOUT_MS, fetchImpl = globalThis.fetch }) {
		this.baseUrl = baseUrl.replace(/\/+$/, '')
		this.userAgent = userAgent
		this.readTimeoutMs = readTimeoutMs
		this.writeTimeoutMs = writeTimeoutMs
		this.fetch = fetchImpl
	}

	/** One request; resolves { status, text } for a 2xx, throws SongPlayerError otherwise. */
	async request(method, path, { body, timeoutMs }) {
		const url = `${this.baseUrl}${path}`
		const init = { method, signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': this.userAgent } }
		if (body !== undefined) {
			init.headers['Content-Type'] = 'application/json'
			init.body = JSON.stringify(body)
		}
		let res
		try {
			res = await this.fetch(url, init)
		} catch (err) {
			const reason = err && err.name === 'TimeoutError' ? `no answer within ${timeoutMs} ms` : errorText(err)
			throw new SongPlayerError(`${method} ${url} failed: ${reason}`)
		}
		let text
		try {
			text = await res.text()
		} catch (err) {
			throw new SongPlayerError(`${method} ${url}: reading the answer failed: ${errorText(err)}`, res.status)
		}
		if (!res.ok) {
			const parsed = jsonOrNull(text)
			const detail = parsed && typeof parsed.error === 'string' ? parsed.error : text.trim().slice(0, 300)
			throw new SongPlayerError(`${method} ${url} answered HTTP ${res.status}${detail ? `: ${detail}` : ''}`, res.status, parsed ?? text)
		}
		return { status: res.status, text }
	}

	parse(method, path, text) {
		const body = jsonOrNull(text)
		if (body === null) throw new SongPlayerError(`${method} ${this.baseUrl}${path} answered something that is not JSON: ${text.slice(0, 120)}`)
		return body
	}

	async program() {
		const path = '/api/v1/program'
		const { text } = await this.request('GET', path, { timeoutMs: this.readTimeoutMs })
		const body = this.parse('GET', path, text)
		if (!body || typeof body !== 'object' || !('source' in body)) {
			throw new SongPlayerError(`GET ${this.baseUrl}${path}: no "source" in the answer (is this a SongPlayer?)`)
		}
		return body
	}

	async playlists() {
		const path = '/api/v1/playlists'
		const { text } = await this.request('GET', path, { timeoutMs: this.readTimeoutMs })
		const body = this.parse('GET', path, text)
		if (!Array.isArray(body)) throw new SongPlayerError(`GET ${this.baseUrl}${path}: the answer is not a list`)
		return body
	}

	/** Cut the program to a source id; resolves the new program state. 409/404 throw with `status` set. */
	async cut(source) {
		const path = '/api/v1/program/cut'
		const { text } = await this.request('POST', path, { body: { source }, timeoutMs: this.writeTimeoutMs })
		return this.parse('POST', path, text)
	}

	async transport(playlistId, verb) {
		if (!TRANSPORT.includes(verb)) throw new SongPlayerError(`unknown transport command ${verb}`)
		await this.request('POST', `/api/v1/playback/${playlistId}/${verb}`, { timeoutMs: this.writeTimeoutMs })
	}

	async playVideo(playlistId, videoId, itemId) {
		const body = { video_id: videoId }
		if (itemId !== undefined && itemId !== null) body.item_id = itemId
		await this.request('POST', `/api/v1/playlists/${playlistId}/play-video`, { body, timeoutMs: this.writeTimeoutMs })
	}
}

module.exports = { SongPlayerClient, SongPlayerError, READ_TIMEOUT_MS, WRITE_TIMEOUT_MS, TRANSPORT }
