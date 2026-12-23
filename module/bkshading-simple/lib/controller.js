'use strict'

const { planStep, displayValues, StepError } = require('./steps')

/**
 * bkshading wire keys reported in `notApplied` for each step parameter. The
 * aperture step is `apertureStep`; `apertureNorm` is the panel's slider drag,
 * which bkshading reports the same way.
 */
const WIRE_KEYS = { iso: ['iso'], aperture: ['apertureStep', 'apertureNorm'], kelvin: ['kelvin'], tint: ['tint'] }
/** displayValues() key for each step parameter. */
const DISPLAY_KEY = { iso: 'iso', aperture: 'fnumber', kelvin: 'kelvin', tint: 'tint' }

/**
 * The module's view of bkshading: the latest camera list, which camera the
 * operator selected, and the writes.
 *
 * Writes to ONE camera go out strictly one after another, in press order, and
 * each step is computed when its turn comes, from the value the previous write
 * set. So three fast "+" presses are three steps (never three times the same
 * target), and the relay never gets two gphoto2 writes at once. No press is
 * dropped. Different cameras do not wait for each other.
 */
class ShadingController {
	/**
	 * @param {object} opts
	 * @param {{ setParams: (id: string, patch: object) => Promise<unknown> }} opts.client
	 * @param {() => number} [opts.now] a MONOTONIC clock: "did this poll leave
	 *   before that write ended?" must not flip when NTP steps the wall clock.
	 */
	constructor({ client, now = () => performance.now() }) {
		this.client = client
		this.now = now
		/** id -> camera view from GET /api/cameras (params patched by our own writes) */
		this.cameras = new Map()
		this.order = []
		this.serviceVersion = null
		/** when the poll behind `cameras` was sent */
		this.takenAt = 0
		this.selected = null
		/** id -> promise chain of that camera's writes */
		this.chains = new Map()
		/** id -> number of writes queued or running */
		this.busy = new Map()
		/** id -> time the last write to that camera finished */
		this.lastWriteDone = new Map()
		/** id -> when the GET of the last successful aperture read-back was sent */
		this.readBackSent = new Map()
	}

	/**
	 * Take a fresh GET /api/cameras answer. `pollStartedAt` (from `now()`) is
	 * when that GET was sent. For a camera written to after it, or still being
	 * written to, the answer may predate the write:
	 * - the params our own write set are kept, so a slow poll can never roll a
	 *   step back (everything else - online, caps, notApplied - is taken);
	 * - after an aperture read-back that left later than this poll, its
	 *   notApplied is kept too: the older answer would bring back a lens-end
	 *   refusal the step just cleared (or hide one it just got);
	 * - a "relay not reachable" answer is ignored: the relay is busy with our
	 *   write (its read waits for the write burst, and the service gives up on
	 *   a relay poll after 1.5 s), and taking it would fail the queued presses.
	 */
	applyAggregate(aggregate, pollStartedAt) {
		this.serviceVersion = aggregate.version ?? null
		const next = new Map()
		for (const cam of aggregate.cameras) {
			if (!cam || typeof cam.id !== 'string') continue
			const own = this.cameras.get(cam.id)
			const stale = (this.busy.get(cam.id) || 0) > 0 || (this.lastWriteDone.get(cam.id) ?? -Infinity) >= pollStartedAt
			if (stale && own && own.reachable && own.state && !(cam.reachable && cam.state)) {
				// The recording is the service's own knowledge, not the busy relay's.
				next.set(cam.id, { ...own, record: cam.record })
			} else if (stale && own && own.state && cam.state) {
				const heldView = (this.readBackSent.get(cam.id) ?? -Infinity) > pollStartedAt
				const notApplied = heldView ? own.state.notApplied : cam.state.notApplied
				next.set(cam.id, { ...cam, state: { ...cam.state, params: own.state.params, notApplied } })
			} else {
				next.set(cam.id, cam)
			}
		}
		this.cameras = next
		this.order = [...next.keys()]
		this.takenAt = pollStartedAt
	}

	/** Forget the camera list (the service is not reachable). The selection is kept. */
	clear() {
		this.cameras = new Map()
		this.order = []
	}

	camera(id) {
		return this.cameras.get(id)
	}

	select(id) {
		this.selected = id
	}

	/**
	 * The camera `dir` (+1 / -1) places away from the selected one in
	 * bkshading's order, wrapping around. A selection bkshading does not have
	 * starts at the first (+1) or last (-1) camera. null when no cameras are known.
	 */
	neighbour(dir) {
		const n = this.order.length
		if (!n) return null
		const at = this.order.indexOf(this.selected)
		if (at < 0) return dir > 0 ? this.order[0] : this.order[n - 1]
		return this.order[(at + (dir > 0 ? 1 : -1) + n) % n]
	}

	/** True when the camera is in bkshading, its relay answers and the camera is on USB. */
	isOnline(id) {
		const cam = this.cameras.get(id)
		return Boolean(cam && cam.reachable && cam.state && cam.state.online)
	}

	/** True when bkshading says the camera ignored the last write of `param`. */
	notApplied(id, param) {
		const cam = this.cameras.get(id)
		const list = cam && cam.state && Array.isArray(cam.state.notApplied) ? cam.state.notApplied : []
		return WIRE_KEYS[param].some((key) => list.includes(key))
	}

	/**
	 * Queue one step of `param` (+1 / -1) for camera `id`.
	 * Resolves to { from, label, unchanged, patch, ms } once the camera has the
	 * new value (`from` and `ms` are measured when the step's turn came, not
	 * when it was queued), or rejects with a StepError (cannot step) /
	 * BkshadingError (write failed).
	 */
	step(id, param, dir) {
		this.busy.set(id, (this.busy.get(id) || 0) + 1)
		const run = (this.chains.get(id) || Promise.resolve()).then(() => this.runStep(id, param, dir))
		const done = run.finally(() => {
			this.busy.set(id, this.busy.get(id) - 1)
			this.lastWriteDone.set(id, this.now())
		})
		// The chain must survive a failed step: the next press still runs.
		this.chains.set(
			id,
			done.catch(() => {}),
		)
		return done
	}

	async runStep(id, param, dir) {
		const cam = this.cameras.get(id)
		if (!cam) {
			const known = this.order.length ? this.order.join(', ') : 'none'
			throw new StepError(`camera "${id}" is not in bkshading (cameras: ${known})`)
		}
		if (!cam.reachable) throw new StepError(`the relay of ${id} is not reachable`)
		const started = this.now()
		const plan = planStep(cam.state, param, dir)
		const from = displayValues(cam.state.params)[DISPLAY_KEY[param]]
		if (plan.unchanged) return { from, label: plan.label, unchanged: true, ms: 0 }
		await this.client.setParams(id, plan.patch)
		if (plan.relative) return { from, ...(await this.readBack(id, param)), patch: plan.patch, ms: Math.round(this.now() - started) }
		// bkshading reflects a write in its very next GET; mirror that now so the
		// next queued step starts from the new value.
		const current = this.cameras.get(id)
		if (current && current.state) {
			this.cameras.set(id, { ...current, state: { ...current.state, params: plan.params } })
		}
		return { from, label: plan.label, unchanged: false, patch: plan.patch, ms: Math.round(this.now() - started) }
	}

	/**
	 * After a relative step only the camera knows where it landed. bkshading's
	 * GET /api/cameras polls the relays live and the relay answers its PUT only
	 * after the iris settled, so the next GET shows the landing. Take this
	 * camera's whole view from it (params AND notApplied: the relay refuses a
	 * step at the lens end there). A failed read leaves the camera as it was;
	 * the regular poll brings the value in.
	 */
	async readBack(id, param) {
		const sentAt = this.now()
		let fresh
		try {
			const aggregate = await this.client.cameras()
			fresh = aggregate.cameras.find((c) => c && c.id === id)
		} catch {
			fresh = null
		}
		if (!fresh || !fresh.state) return { label: '?', unchanged: false }
		this.cameras.set(id, fresh)
		this.readBackSent.set(id, sentAt)
		return { label: displayValues(fresh.state.params)[DISPLAY_KEY[param]], unchanged: this.notApplied(id, param) }
	}
}

module.exports = { ShadingController, WIRE_KEYS }
