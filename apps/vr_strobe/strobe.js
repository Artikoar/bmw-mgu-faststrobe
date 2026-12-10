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
 * Speed «exp» is the on / off way without waiting for the module's answer: the next request goes out as soon as the
 * head unit has taken the last one. Answers are watched as they come in (reply()).
 * «Both sides» (a switch of its own) uses the same timed high beam on both headlights at once, three flashes and a
 * short pause, with every other channel held dark; the pause is where those holds are sent again, one at a time.
 * After a run the status line says how many requests and flashes a second got through. Not during it: a line that
 * changes twice a second keeps rewriting the screen's texts, the likely reason presses of the button got lost (car).
 * The channel check finds what stays lit: it reads which channels of each headlight are on, holds them dark as
 * «both sides» does, reads again, and shows both lists.
 * Every request that fails is put into words for the screen (errorText()).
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
const EXP_GAP_MS = 80;          // «exp»: the shortest time between two requests, so a flash is long enough to see
const EXP_LIMIT = 15;           // «exp»: this many requests unanswered, or refused in a row, by one module end it
const ERRORS_SHOWN = 4;
const BOTH_FLASHES = 3;         // «both sides»: this many flashes, then the pause
const BOTH_PAUSE_MS = 600;
const BOTH_RENEW_MS = 38000;    // «both sides»: a hold lasts 45 s; one this old is sent again without waiting its turn
const AUTO_OFF_S = [5, 10, 15, 30, 60];
const SCAN_LOOK_MS = 8000;        // the channel check: how long the dark stays for a look at the headlights
const TRANSPORT_OK = ['NO_ERROR', 'REQUEST_PENDING', '0', '1'];
const MODULE = { [BDC]: 'Блок кузова', [FLM[0]]: 'Левая фара', [FLM[1]]: 'Правая фара' };
const SERVICE = { 0x10: 'тестовый режим', 0x22: 'чтение каналов', 0x2E: 'мигнуть дальним', 0x2F: 'туманка', 0x31: 'канал фары' };
const REFUSAL = {
    0x10: 'отказ без объяснения', 0x11: 'команда не поддерживается', 0x12: 'такой вариант команды не поддерживается',
    0x13: 'неверная длина команды', 0x21: 'блок занят', 0x22: 'сейчас нельзя, условия не те',
    0x31: 'недопустимое значение', 0x33: 'доступ запрещён', 0x7E: 'недоступно в этом режиме', 0x7F: 'недоступно в этом режиме',
};
const STATUS = {
    off: 'Выключен',
    stopping: 'Выключается…',
    starting: 'Включается…',
    on: 'Строб работает',
    failed: 'Фары не отвечают',
    auto: 'Автовыключение',
    refused: 'Фары не перешли в тестовый режим',
    engine: 'Туманки работают только при заглушенном двигателе',
    noFlash: 'Машина не принимает быстрый дальний',
    scan: 'Проверяю каналы фар…',
    look: 'Смотрите на фары: что ещё горит?',
    scanned: 'Проверка закончена',
};
const NRC_CONDITIONS = 0x22;    // the BDC's answer to the fog outputs while the engine runs (car, 2026-11-15)
const NRC_PENDING = 0x78;

/** the lit channels in a 22 D6DB answer, in words */
function litChannels(reply) {
    if (!reply || reply.length < 3 + 5 * 15) return 'не удалось прочитать';
    const lit = [];
    for (let i = 0; i < 15; i++) {
        const pwm = reply[3 + 5 * i], mA = (reply[4 + 5 * i] << 8) | reply[5 + 5 * i];
        if (pwm && mA) lit.push((i + 1) + ' (' + pwm + ' %, ' + mA + ' мА)');
    }
    return lit.join(', ') || 'ничего';
}

/** why a request failed, in words: the module's refusal code, else the reason the link gave */
function why(r) {
    if (r && r.nrc !== undefined) {
        return (REFUSAL[r.nrc] || 'отказ') + ' (код 0x' + ('0' + r.nrc.toString(16)).slice(-2).toUpperCase() + ')';
    }
    return (r && r.reason) || 'нет ответа';
}

class Strobe {
    constructor(o) {
        this.send = o.send;
        this.fire = o.fire;             // sends without waiting for the answer; only «exp» uses it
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
        this.errors = [];
        this.report = '';               // what the channel check found
        this.exp = null;
        this.stats = null;              // requests and flashes since the flashing began
        this.speed = '';                // the same of the last run, in words
        this.done = Promise.resolve();
    }

    view() {
        const stopping = this.running && this.stopping;
        let status = stopping ? STATUS.stopping : this.status;
        if (!this.running && this.speed) status += ' · ' + this.speed;
        return { running: this.running, stopping: stopping, status: status, errors: this.errorText(), report: this.report };
    }

    _speed() {
        const s = this.stats;
        const seconds = s ? (this.now() - s.since) / 1000 : 0;
        if (seconds < 1) return '';
        return (s.commands / seconds).toFixed(1) + ' команд/с · ' + (s.flashes / seconds).toFixed(1) + ' вспышек/с';
    }

    /** the lights are ready and the flashing begins: the auto-off counts from here */
    _begin() {
        this.status = STATUS.on;
        this.stats = { since: this.now(), commands: 0, flashes: 0 };
        this._arm();
    }

    _arm() {
        this.clearTimeout(this.timer);
        this.timer = this.setTimeout(() => { this.stop(STATUS.auto); }, this.autoOffMs);
    }

    /** the last few different failures, newest first */
    errorText() {
        return this.errors.map((e) => e.text + (e.count > 1 ? ' ×' + e.count : '')).join('\n');
    }

    note(text) {
        const i = this.errors.findIndex((e) => e.text === text);
        const count = i < 0 ? 1 : this.errors.splice(i, 1)[0].count + 1;
        this.errors.unshift({ text: text, count: count });
        if (this.errors.length > ERRORS_SHOWN) this.errors.pop();
    }

    _noteRequest(target, sid, r) {
        this.note((MODULE[target] || 'Блок') + ', ' + (SERVICE[sid] || 'команда') + ': ' + why(r));
    }

    _fail(reason) {
        if (this.stopping) return;
        this.stopping = true;
        this.reason = reason;
    }

    /** one guarded request; true when the module answered it positively (the last answer stays in this.last) */
    _req(target, frame) {
        check(target, frame.sid, frame.data);
        if (this.stats) this.stats.commands++;
        return Promise.resolve(this.send(target, frame.sid, frame.data)).then(
            (r) => {
                this.last = r || {};
                if (!(r && r.ok)) this._noteRequest(target, frame.sid, r);
                return !!(r && r.ok);
            },
            (e) => {
                const error = String(e && e.message || e);
                this.last = {};
                this._noteRequest(target, frame.sid, { reason: error });
                this.log('send', { error: error });
                return false;
            });
    }

    /** «exp»: hand one request to the head unit and go on; true when it took it */
    async _fire(target, frame) {
        check(target, frame.sid, frame.data);
        const e = this.exp;
        let r;
        try {
            r = await this.fire(target, frame.sid, frame.data);
        } catch (err) {
            r = { ok: false, reason: String(err && err.message || err) };
        }
        const ok = !!(r && r.ok);
        if (ok) {
            if (this.stats) this.stats.commands++;
            e.unanswered[target] = (e.unanswered[target] || 0) + 1;
            if (e.unanswered[target] > EXP_LIMIT) {
                this.note((MODULE[target] || 'Блок') + ': ' + EXP_LIMIT + ' команд подряд без ответа');
                this._fail(STATUS.failed);
            }
        } else {
            this._noteRequest(target, frame.sid, r);
        }
        this.last = r || {};
        await this.sleep(EXP_GAP_MS);
        return ok;
    }

    /** an answer from a module, whenever it arrives; only «exp» needs them here */
    reply(target, uds) {
        const e = this.exp;
        if (!e || !this.running || !MODULE[target] || !uds || !uds.length) return;
        e.unanswered[target] = 0;
        if (uds[0] !== 0x7F) { e.refused[target] = 0; return; }
        if (uds[2] === NRC_PENDING || this.stopping) return;
        this._noteRequest(target, uds[1], { nrc: uds[2] });
        if (target === BDC && uds[1] === 0x2F && uds[2] === NRC_CONDITIONS) { this._fail(STATUS.engine); return; }
        e.refused[target] = (e.refused[target] || 0) + 1;
        if (e.refused[target] >= EXP_LIMIT) this._fail(STATUS.failed);
    }

    /** a request inside the loop: counts failures per module, three in a row from one module end the strobe
     *  (in fog + headlight modes the other module's answers must not hide a silent one) */
    async _loopReq(target, frame) {
        const ok = this.exp ? await this._fire(target, frame) : await this._req(target, frame);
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
        const seconds = AUTO_OFF_S.indexOf(Number(o.autoOffSec)) >= 0 ? Number(o.autoOffSec) : 30;
        const scan = o.scan === true;
        const both = !scan && o.both === true;
        this.running = true;
        this.stopping = false;
        this.reason = STATUS.off;
        this.failures = {};
        this.status = STATUS.starting;
        const exp = !both && !scan && o.speed === 'exp' && !!this.fire;
        const timed = !both && !scan && o.light === 'high' && hold === 0 && !exp;
        this.stats = null;
        this.speed = '';
        this.errors = [];
        this.exp = null;
        this.wantExp = exp;
        this.used = timed || both ? { timed: true, ch: CHANNEL.high } : light;
        // the check touches the headlights only
        if (scan) this.used = { ch: CHANNEL.high };
        this.report = '';
        this.autoOffMs = seconds * 1000;
        this._arm();
        this.log('start', { fog: light.fog, channel: light.ch, scan: scan, both: both, timed: timed, exp: exp, hold: hold, perSide: perSide, seconds: seconds });
        // done is set before the first request goes out, so a stop() from inside a send waits for the right run
        this.done = Promise.resolve().then(() => {
            if (scan) return this._runScan();
            if (both) return this._runBoth();
            return timed ? this._runTimed(light, perSide) : this._run(light, hold, perSide);
        });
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
            if (!this.stopping) {
                this._begin();
                if (this.wantExp) this.exp = { unanswered: {}, refused: {} };
            }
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
            if (!this.stopping) this._begin();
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
                if (await ask(BDC, FRAMES.highFlash)) this.stats.flashes++;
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

    /** the extended session on the body controller and both headlights */
    async _openBoth() {
        for (const t of [BDC].concat(FLM)) {
            if (!(await this._req(t, FRAMES.session))) {
                this._fail(STATUS.refused);
                break;
            }
        }
    }

    /** every channel but the high beam's, held dark: all() sends each once, keep() renews what is due */
    _darkness() {
        // the holds, oldest first; left and right take turns, so each headlight keeps hearing from us
        const holds = [];
        FRAMES.otherDark.forEach((frame) => FLM.forEach((target) => holds.push({ target: target, frame: frame, at: 0 })));
        // sends the oldest hold; a channel the headlight refuses is dropped, silence counts as usual
        const next = async () => {
            const h = holds.shift();
            if (!h) return;
            const at = this.now();
            const ok = await this._req(h.target, h.frame);
            if (!ok && this.last.nrc !== undefined) return;
            this.failures[h.target] = ok ? 0 : (this.failures[h.target] || 0) + 1;
            if (this.failures[h.target] >= MAX_FAILURES) this._fail(STATUS.failed);
            // one that got lost stays first in line: its light is still on
            if (!ok) { holds.unshift(h); return; }
            h.at = at;
            holds.push(h);
        };
        return {
            all: async () => { while (!this.stopping && holds.some((h) => !h.at)) await next(); },
            keep: async () => {
                await next();
                for (let i = holds.length; i > 0 && !this.stopping && this.now() - holds[0].at >= BOTH_RENEW_MS; i--) await next();
            },
        };
    }

    /** one series of flashes on both headlights */
    async _burst() {
        for (let i = 0; i < BOTH_FLASHES && !this.stopping; i++) {
            if (await this._loopReq(BDC, FRAMES.highFlash)) { if (this.stats) this.stats.flashes++; }
            else if (this.last.nrc !== undefined) this._fail(STATUS.noFlash);
        }
    }

    /** the pause after a series; the holds that are due go out inside it */
    async _pause(dark) {
        if (this.stopping) return;
        const from = this.now();
        if (dark) await dark.keep();
        const left = BOTH_PAUSE_MS - (this.now() - from);
        if (left > 0 && !this.stopping) await this.sleep(left);
    }

    /** both headlights flash by the timed high beam, everything else on them is held dark */
    async _runBoth() {
        try {
            await this._openBoth();
            const dark = this._darkness();
            await dark.all();
            if (!this.stopping) this._begin();
            while (!this.stopping) {
                await this._burst();
                await this._pause(dark);
            }
        } catch (e) {
            this.log('loop', { error: String(e && e.message || e) });
        }
        await this._finish();
    }

    /** the channel check: what is lit now, and what still is with everything held dark */
    async _runScan() {
        const names = ['Левая', 'Правая'];
        const read = async (title) => {
            const lines = [title];
            for (let i = 0; i < FLM.length && !this.stopping; i++) {
                const ok = await this._req(FLM[i], FRAMES.channels);
                lines.push(names[i] + ': ' + litChannels(ok ? this.last.reply : null));
            }
            this.report += (this.report ? '\n' : '') + lines.join('\n');
            this.log('channels', { title: title, lines: lines.slice(1) });
        };
        try {
            this.status = STATUS.scan;
            for (const t of FLM) {
                if (!(await this._req(t, FRAMES.session))) {
                    this._fail(STATUS.refused);
                    break;
                }
            }
            if (!this.stopping) await read('Горело до гашения:');
            const dark = this._darkness();
            await dark.all();
            if (!this.stopping) await read('Горит после гашения:');
            if (!this.stopping) this.status = STATUS.look;
            const from = this.now();
            while (!this.stopping && this.now() - from < SCAN_LOOK_MS) await this._pause(dark);
            if (!this.stopping) this.reason = STATUS.scanned;
        } catch (e) {
            this.log('loop', { error: String(e && e.message || e) });
        }
        await this._finish();
    }

    /** one side on or off: the fog output, then the headlight channel (each skipped once stopping) */
    async _side(light, side, on) {
        let done = false;
        if (light.fog && !this.stopping) done = await this._loopReq(BDC, FRAMES.fog(FOG[side], on));
        if (light.ch && !this.stopping) done = (await this._loopReq(FLM[side], on ? FRAMES.flash(light.ch) : FRAMES.stop)) || done;
        if (on && done && this.stats) this.stats.flashes++;
    }

    async _finish() {
        this.clearTimeout(this.timer);
        this.timer = null;
        this.speed = this._speed();
        this.stats = null;
        const used = this.used || LIGHTS.fog;
        if (this.exp) {
            this.exp = null;
            await this.sleep(300);      // let the answers still on their way arrive before «off» waits for its own
        }
        if (used.timed) {
            await this._req(BDC, FRAMES.highOff);
            await this._req(BDC, FRAMES.normal);
        }
        if (used.fog) {
            for (const o of FOG) await this._req(BDC, FRAMES.fog(o, false));
            await this._req(BDC, FRAMES.normal);
        }
        if (used.ch) {
            // sent again if lost: this is what gives the lights back to the car
            for (const t of FLM) if (!(await this._req(t, FRAMES.stop))) await this._req(t, FRAMES.stop);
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

module.exports = { Strobe, STATUS, LIGHTS, TRANSPORT_OK };
