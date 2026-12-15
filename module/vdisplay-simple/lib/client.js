'use strict'

/**
 * Minimal client for the vdisplay service API (zbynekdrlik/vstack,
 * display/vdisplay/src/api.rs, v0.1.46):
 *   GET /api/status   -> Status (health, problems, config, screens.<key>.ndi_source_name)
 *   GET /api/sources  -> { ndi: [{ name, address }], pcms, cards, errors }; 503 while
 *                        another listing holds its turn
 *   GET /api/config   -> the whole config + an ETag header
 *   PUT /api/config   <- the whole config, `If-Match: <ETag>`; 2xx = saved and applied,
 *                        412 = changed by someone else since it was read, 400 = refused
 */

const STATUS_TIMEOUT_MS = 3000
/** A listing runs an NDI find + ALSA/DRM reads and may wait for its turn (LISTING_WAIT). */
const SOURCES_TIMEOUT_MS = 15000
/** A PUT validates, fsyncs and renames the file, then applies. */
const WRITE_TIMEOUT_MS = 10000

class VdisplayError extends Error {
	constructor(message, status) {
		super(message)
		this.name = 'VdisplayError'
		this.status = status
	}
}

/** The config changed between our GET and our PUT (HTTP 412). */
class StaleConfigError extends VdisplayError {
	constructor(message) {
		super(message, 412)
		this.name = 'StaleConfigError'
	}
}

function errorText(err) {
	if (!err) return 'unknown error'
	const cause = err.cause && (err.cause.code || err.cause.message)
	return cause ? `${err.message} (${cause})` : err.message
}

/** vdisplay answers errors as { error: "..." }; fall back to the raw text. */
function detailOf(text) {
	try {
		const body = JSON.parse(text)
		if (body && typeof body.error === 'string') return body.error
	} catch {
		// not JSON
	}
	return text.trim().slice(0, 300)
}

class VdisplayClient {
	/**
	 * @param {object} opts
	 * @param {string} opts.baseUrl e.g. http://besiedka.lan:8790
	 * @param {number} [opts.statusTimeoutMs]
	 * @param {number} [opts.sourcesTimeoutMs]
	 * @param {number} [opts.writeTimeoutMs]
	 * @param {string} [opts.userAgent] vdisplay logs it as the author of every config change
	 * @param {typeof fetch} [opts.fetchImpl]
	 */
	constructor({
		baseUrl,
		userAgent = 'companion vdisplay-simple',
		statusTimeoutMs = STATUS_TIMEOUT_MS,
		sourcesTimeoutMs = SOURCES_TIMEOUT_MS,
		writeTimeoutMs = WRITE_TIMEOUT_MS,
		fetchImpl = globalThis.fetch,
	}) {
		this.baseUrl = baseUrl.replace(/\/+$/, '')
		this.statusTimeoutMs = statusTimeoutMs
		this.sourcesTimeoutMs = sourcesTimeoutMs
		this.writeTimeoutMs = writeTimeoutMs
		this.userAgent = userAgent
		this.fetch = fetchImpl
	}

	/** One request; resolves { status, headers, text } for a 2xx, throws VdisplayError otherwise. */
	async request(method, path, { body, headers, timeoutMs }) {
		const url = `${this.baseUrl}${path}`
		let res
		try {
			const init = { method, signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': this.userAgent, ...(headers || {}) } }
			if (body !== undefined) {
				init.headers['Content-Type'] = 'application/json'
				init.body = JSON.stringify(body)
			}
			res = await this.fetch(url, init)
		} catch (err) {
			const reason = err && err.name === 'TimeoutError' ? `no answer within ${timeoutMs} ms` : errorText(err)
			throw new VdisplayError(`${method} ${url} failed: ${reason}`)
		}
		let text
		try {
			text = await res.text()
		} catch (err) {
			throw new VdisplayError(`${method} ${url}: reading the answer failed: ${errorText(err)}`, res.status)
		}
		if (!res.ok) {
			const detail = detailOf(text)
			const message = `${method} ${url} answered HTTP ${res.status}${detail ? `: ${detail}` : ''}`
			if (res.status === 412) throw new StaleConfigError(message)
			throw new VdisplayError(message, res.status)
		}
		return { status: res.status, headers: res.headers, text }
	}

	parse(method, path, text) {
		try {
			return JSON.parse(text)
		} catch {
			throw new VdisplayError(`${method} ${this.baseUrl}${path} answered something that is not JSON: ${text.slice(0, 120)}`)
		}
	}

	async status() {
		const { text } = await this.request('GET', '/api/status', { timeoutMs: this.statusTimeoutMs })
		const body = this.parse('GET', '/api/status', text)
		if (!body || typeof body.screens !== 'object' || body.screens === null) {
			throw new VdisplayError(`GET ${this.baseUrl}/api/status: no "screens" in the answer (is this a vdisplay?)`)
		}
		return body
	}

	async sources() {
		const { text } = await this.request('GET', '/api/sources', { timeoutMs: this.sourcesTimeoutMs })
		return this.parse('GET', '/api/sources', text)
	}

	/** { config, etag } */
	async config() {
		const { text, headers } = await this.request('GET', '/api/config', { timeoutMs: this.statusTimeoutMs })
		const config = this.parse('GET', '/api/config', text)
		const etag = headers.get('etag')
		if (!etag) throw new VdisplayError(`GET ${this.baseUrl}/api/config answered without an ETag`)
		if (!config || typeof config.screens !== 'object' || config.screens === null) {
			throw new VdisplayError(`GET ${this.baseUrl}/api/config: no "screens" in the answer`)
		}
		return { config, etag }
	}

	/** PUT the whole config, made from the revision `etag`. Throws StaleConfigError on 412. */
	async putConfig(config, etag) {
		await this.request('PUT', '/api/config', { body: config, headers: { 'If-Match': etag }, timeoutMs: this.writeTimeoutMs })
	}
}

module.exports = {
	VdisplayClient,
	VdisplayError,
	StaleConfigError,
	STATUS_TIMEOUT_MS,
	SOURCES_TIMEOUT_MS,
	WRITE_TIMEOUT_MS,
}
