'use strict';
/**
 * strobe.js - the strobe: the left side flashes N times, then the right side N times, round and round.
 * A side can be the front fog light (BDC output, on / off), a headlight LED channel (FLM_KANAL A54B start / stop),
 * or both together. TASU takes one request at a time (~150-200 ms each), so every request waits for its answer;
 * that wait is the flash. Speed «mid» / «slow» add a hold after «on» and after «off».
 * The high beam at speed «max» is different: one request is one whole flash, the body controller times it and
 * switches it off itself (as Ambient in idrive7-apps), so it flashes about twice as often. That function is both
 * sides at once, so the headlight that has to stay dark gets its high beam channels held at 0 %: N flashes show on
 * one side, then the hold moves over. A module refusing either request puts the run back on the on / off way.
 * The low beam of both headlights is held off meanwhile; the «stop» at the end gives it back to the car.
 * Stops on stop(), the auto-off timer, three failed requests in a row or a refused session; then everything that
 * was used gets «off» and the default session back. Every frame goes through guard.check().
 */
const { FLM, BDC, FOG, CHANNEL, FRAMES, check } = require('./guard');

// «Чем мигать»: fog lights first (owner, 2026-11-15), then the headlight alone
const LIGHTS = {
    fog: { fog: true, ch: null },
    fog_drl: { fog: true, ch: CHANNEL.drl },
    fog_low: { fog: true, ch: CHANNEL.low },
    fog_high: { fog: true, ch: CHANNEL.high },
};
Object.keys(CHANNEL).forEach((k) => { LIGHTS[k] = { fog: false, ch: CHANNEL[k] }; });
const HOLD_MS = { max: 0, mid: 150, slow: 400 };
const MAX_FAILURES = 3;
const RENEW_MS = 2000;          // timed high beam: the dark side's hold lasts 3 s, sent again when this old
const LOW_RENEW_MS = 3000;      // timed high beam: the low beam's hold lasts 5 s, sent again when this old
const STATUS = {
    off: 'Выключен',
    stopping: 'Выключается…',
    starting: 'Включается…',
    on: 'Строб работает',
    failed: 'Фары не отвечают',
    auto: 'Автовыключение',
    refused: 'Фары не перешли в тестовый режим',
    engine: 'Туманки работают только при заглушенном двигателе',
};
const NRC_CONDITIONS = 0x22;    // the BDC's answer to the fog outputs while the engine runs (car, 2026-11-15)

class Strobe {
    constructor(o) {
        this.send = o.send;
        this.sleep = o.sleep;
        this.now = o.now || Date.now;
        this.setTimeout = o.setTimeout || setTimeout;
        this.clearTimeout = o.clearTimeout || clearTimeout;
        this.log = o.log || (() => {});
        this.running = false;
        this.stopping = false;
        this.status = STATUS.off;
        this.failures = {};
        this.timer = null;
        this.used = null;
        this.last = {};
        this.done = Promise.resolve();
    }

    view() {
        const stopping = this.running && this.stopping;
        return { running: this.running, stopping: stopping, status: stopping ? STATUS.stopping : this.status };
    }

    /** one guarded request; true when the module answered it positively (the last answer stays in this.last) */
    _req(target, frame) {
        check(target, frame.sid, frame.data);
        return Promise.resolve(this.send(target, frame.sid, frame.data)).then(
            (r) => { this.last = r || {}; return !!(r && r.ok); },
            (e) => { this.last = {}; this.log('send', { error: String(e && e.message || e) }); return false; });
    }

    /** a request inside the loop: counts failures per module, three in a row from one module end the strobe
     *  (in fog + headlight modes the other module's answers must not hide a silent one) */
    async _loopReq(target, frame) {
        const ok = await this._req(target, frame);
        if (!ok && target === BDC && frame.sid === 0x2F && this.last.nrc === NRC_CONDITIONS && !this.stopping) {
            this.stopping = true;
            this.reason = STATUS.engine;
            return ok;
        }
        this.failures[target] = ok ? 0 : (this.failures[target] || 0) + 1;
        if (this.failures[target] >= MAX_FAILURES && !this.stopping) {
            this.stopping = true;
            this.reason = STATUS.failed;
        }
        return ok;
    }

    start(opts) {
        if (this.running) return this.done;
        const o = opts || {};
        const light = Object.prototype.hasOwnProperty.call(LIGHTS, o.light) ? LIGHTS[o.light] : LIGHTS.fog;
        const hold = Object.prototype.hasOwnProperty.call(HOLD_MS, o.speed) ? HOLD_MS[o.speed] : HOLD_MS.max;
        const perSide = Number(o.perSide) === 3 ? 3 : 2;
        const minutes = [1, 5, 10].indexOf(Number(o.autoOffMin)) >= 0 ? Number(o.autoOffMin) : 5;
        this.running = true;
        this.stopping = false;
        this.reason = STATUS.off;
        this.failures = {};
        this.status = STATUS.starting;
        const timed = o.light === 'high' && hold === 0;
        this.used = timed ? { timed: true, ch: light.ch } : light;
        this.timer = this.setTimeout(() => { this.stop(STATUS.auto); }, minutes * 60000);
        this.log('start', { fog: light.fog, channel: light.ch, timed: timed, hold: hold, perSide: perSide, minutes: minutes });
        // done is set before the first request goes out, so a stop() from inside a send waits for the right run
        this.done = Promise.resolve().then(() => (timed ? this._runTimed(light, perSide) : this._run(light, hold, perSide)));
        return this.done;
    }

    async _run(light, hold, perSide) {
        try {
            const sessions = (light.fog ? [BDC] : []).concat(light.ch ? FLM : []);
            for (const t of sessions) {
                if (!(await this._req(t, FRAMES.session))) {
                    this.stopping = true;
                    this.reason = STATUS.refused;
                    break;
                }
            }
            if (!this.stopping) this.status = STATUS.on;
            while (!this.stopping) {
                for (let side = 0; side < 2 && !this.stopping; side++) {
                    for (let i = 0; i < perSide && !this.stopping; i++) {
                        await this._side(light, side, true);
                        if (this.stopping) break;
                        if (hold) await this.sleep(hold);
                        await this._side(light, side, false);
                        if (this.stopping) break;
                        if (hold) await this.sleep(hold);
                    }
                }
            }
        } catch (e) {
            this.log('loop', { error: String(e && e.message || e) });
        }
        await this._finish();
    }

    /** the high beam by timed flashes: one request each, no «off» to send in between; the other side is held dark */
    async _runTimed(light, perSide) {
        let refused = false;
        // a refusal (the module answered «no») means this car can't do it this way; silence is counted as usual
        const ask = async (target, frame) => {
            const ok = await this._loopReq(target, frame);
            if (!ok && this.last.nrc !== undefined) refused = true;
            return ok;
        };
        try {
            for (const t of [BDC].concat(FLM)) {
                if (!(await this._req(t, FRAMES.session))) {
                    this.stopping = true;
                    this.reason = STATUS.refused;
                    break;
                }
            }
            if (!this.stopping) this.status = STATUS.on;
            const going = () => !this.stopping && !refused;
            const darken = async (target) => {
                for (const f of FRAMES.highDark) if (!going() || !(await ask(target, f))) return false;
                return true;
            };
            // when each headlight last got «low beam off»; a «stop» lets go of every channel, so it is forgotten then
            const lowAt = {};
            const keepLow = async (target) => {
                const at = this.now();
                if (!going() || (lowAt[target] !== undefined && at - lowAt[target] < LOW_RENEW_MS)) return;
                // not counted: a car that won't hold the low beam still gets its strobe
                if (await this._req(target, FRAMES.lowDark)) lowAt[target] = at;
            };
            let side = 0, held = null, heldAt = 0, flashes = 0;
            // one request at a time, and no flash until the other side is known to be dark: a lost «dark» would
            // flash both headlights
            while (going()) {
                const other = FLM[1 - side];
                const switching = held !== other;
                // before the check of the dark side's hold below: these requests take time too
                if (!switching) for (const t of FLM) await keepLow(t);
                if (switching || this.now() - heldAt >= RENEW_MS) {
                    const at = this.now();
                    if (!(await darken(other))) continue;
                    held = other;
                    heldAt = at;
                    if (switching) {
                        // the side about to flash was the dark one until now: let it go
                        while (going() && !(await ask(FLM[side], FRAMES.stop)));
                        delete lowAt[FLM[side]];
                        await keepLow(FLM[side]);
                        // on a slow link the hold may be old again by now: the check above renews it
                        continue;
                    }
                }
                await ask(BDC, FRAMES.highFlash);
                if (++flashes >= perSide) {
                    flashes = 0;
                    side = 1 - side;
                }
            }
        } catch (e) {
            this.log('loop', { error: String(e && e.message || e) });
        }
        if (refused && !this.stopping) {
            this.log('timed refused', { nrc: this.last.nrc });
            for (const t of FLM) await this._req(t, FRAMES.stop);
            this.failures = {};
            return this._run(light, 0, perSide);
        }
        await this._finish();
    }

    /** one side on or off: the fog output, then the headlight channel (each skipped once stopping) */
    async _side(light, side, on) {
        if (light.fog && !this.stopping) await this._loopReq(BDC, FRAMES.fog(FOG[side], on));
        if (light.ch && !this.stopping) await this._loopReq(FLM[side], on ? FRAMES.flash(light.ch) : FRAMES.stop);
    }

    async _finish() {
        this.clearTimeout(this.timer);
        this.timer = null;
        const used = this.used || LIGHTS.fog;
        if (used.timed) {
            await this._req(BDC, FRAMES.highOff);
            await this._req(BDC, FRAMES.normal);
        }
        if (used.fog) {
            for (const o of FOG) await this._req(BDC, FRAMES.fog(o, false));
            await this._req(BDC, FRAMES.normal);
        }
        if (used.ch) {
            for (const t of FLM) await this._req(t, FRAMES.stop);
            for (const t of FLM) await this._req(t, FRAMES.normal);
        }
        this.running = false;
        this.status = this.reason || STATUS.off;
        this.log('stopped', { status: this.status });
    }

    /** ends the strobe; resolves once everything used got «off» and the default session */
    stop(reason) {
        if (!this.running) return Promise.resolve();
        if (!this.stopping) {
            this.stopping = true;
            this.reason = reason || STATUS.off;
        }
        return this.done;
    }
}

module.exports = { Strobe, STATUS, LIGHTS };
