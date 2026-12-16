'use strict'

/**
 * Every log line of this module passes through scrub(). It removes PEM / OpenSSH
 * key blocks and any known secret (the loaded key text and each of its lines),
 * so a key can never reach the Companion log, even through an error message of
 * a library that quotes its input.
 */
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*-----|$)/g

function secretPieces(secret) {
	if (!secret) return []
	const text = String(secret)
	const pieces = [text]
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim()
		// base64 body lines of a key are long; short lines ("-----END…") are covered by PEM_BLOCK
		if (trimmed.length >= 16) pieces.push(trimmed)
	}
	return pieces
}

function scrub(message, secrets = []) {
	let out = String(message).replace(PEM_BLOCK, '<key removed>')
	for (const secret of secrets) {
		for (const piece of secretPieces(secret)) {
			if (piece) out = out.split(piece).join('<key removed>')
		}
	}
	return out
}

module.exports = { scrub }
