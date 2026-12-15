'use strict'

const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { VdisplayClient, VdisplayError, StaleConfigError } = require('./client')

/** A tiny server whose answer per path the test sets: { status, headers, body }. */
describe('VdisplayClient error paths', () => {
	const answers = {}
	let server
	let client

	before(async () => {
		server = http.createServer((req, res) => {
			req.resume()
			req.on('end', () => {
				const a = answers[`${req.method} ${req.url}`] || { status: 404, body: '{"error":"not found"}' }
				res.writeHead(a.status, { 'Content-Type': 'application/json', ...(a.headers || {}) })
				res.end(a.body)
			})
		})
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
		client = new VdisplayClient({ baseUrl: `http://127.0.0.1:${server.address().port}/` })
	})

	after(() => new Promise((resolve) => server.close(resolve)))

	test('the base URL loses its trailing slash', () => {
		assert.match(client.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
	})

	test('GET /api/config without an ETag is refused (a PUT could not name its revision)', async () => {
		answers['GET /api/config'] = { status: 200, body: JSON.stringify({ version: 2, screens: {} }) }
		await assert.rejects(client.config(), (err) => err instanceof VdisplayError && /answered without an ETag/.test(err.message))
	})

	test('GET /api/config returns the config and its ETag', async () => {
		answers['GET /api/config'] = { status: 200, headers: { ETag: '"abc"' }, body: JSON.stringify({ version: 2, screens: { auto: {} } }) }
		assert.deepEqual(await client.config(), { config: { version: 2, screens: { auto: {} } }, etag: '"abc"' })
	})

	test('an answer that is not JSON names what came back', async () => {
		answers['GET /api/status'] = { status: 200, body: '<html>router login</html>' }
		await assert.rejects(client.status(), /answered something that is not JSON: <html>router login/)
	})

	test('a status without screens is not a vdisplay', async () => {
		answers['GET /api/status'] = { status: 200, body: '{"app":"other"}' }
		await assert.rejects(client.status(), /no "screens" in the answer \(is this a vdisplay\?\)/)
	})

	test('412 becomes StaleConfigError with vdisplay\'s reason; 400 a plain VdisplayError', async () => {
		answers['PUT /api/config'] = { status: 412, body: '{"error":"config changed since it was read (If-Match \\"a\\", now \\"b\\")"}' }
		await assert.rejects(client.putConfig({}, '"a"'), (err) => err instanceof StaleConfigError && err.status === 412 && /HTTP 412: config changed since it was read/.test(err.message))
		answers['PUT /api/config'] = { status: 400, body: '{"error":"screens.x: unknown field `y`"}' }
		await assert.rejects(client.putConfig({}, '"a"'), (err) => !(err instanceof StaleConfigError) && err.status === 400 && /HTTP 400: screens\.x: unknown field `y`/.test(err.message))
	})

	test('a refused connection names the URL', async () => {
		const closed = http.createServer()
		await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve))
		const port = closed.address().port
		await new Promise((resolve) => closed.close(resolve))
		const dead = new VdisplayClient({ baseUrl: `http://127.0.0.1:${port}` })
		await assert.rejects(dead.status(), new RegExp(`GET http://127\\.0\\.0\\.1:${port}/api/status failed: .*ECONNREFUSED`))
	})
})
