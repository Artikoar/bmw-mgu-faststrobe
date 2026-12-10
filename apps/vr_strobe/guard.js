'use strict';
/**
 * guard.js - the only frames vr_strobe may send:
 *  - to the headlight modules (FLM2 0x43 left, 0x44 right): the extended session and back, a flash of one LED
 *    channel 1-9 (FLM_KANAL A54B, 100 %, 1 s) and its stop, and the two channels the high beam lights (8 and 4) held dark (0 %, 3 s),
 *    and the low beam held dark (0 %, 5 s), a read of what each channel is doing (22 D6DB), and every channel (1-15) the high beam doesn't light held dark (0 %, 45 s);
 *  - to the body domain controller (BDC 0x40): the extended session and back, and the front fog light outputs
 *    left / right on or off (LICHT_AUSGANG_DIGITAL_STEUERN E3B5; our BDC wants a trailing 00, checked on the car),
 *    and one timed flash of the high beam, 80 ms, and its end (LEUCHTEN_FUNKTION 2E D542, as idrive7-apps' Ambient).
 * Every request of the app goes through check(); anything else throws before it is sent.
 */

const FLM = [0x43, 0x44];
const BDC = 0x40;
const FOG = [0x0B, 0x0C];          // NSW_L, NSW_R, in the order of FLM (left, right)
// the menu's order: the three main ones, then the other LED channels of the headlight (owner, 2026-11-15)
const CHANNEL = { low: 2, high: 8, drl: 6, ch9: 9, ch7: 7, ch4: 4, ch5: 5, ch1: 1, ch3: 3 };
const ALLOWED_CHANNELS = [1, 2, 3, 4, 5, 6, 7, 8, 9];

function flash(ch) {
    if (ALLOWED_CHANNELS.indexOf(ch) < 0) throw new Error('blocked: channel ' + ch);
    return { sid: 0x31, data: [0x01, 0xA5, 0x4B, ch, 0x64, 0x01] };
}

function fog(output, on) {
    if (FOG.indexOf(output) < 0) throw new Error('blocked: output ' + output);
    return { sid: 0x2F, data: [0xE3, 0xB5, 0x03, output, on ? 0x01 : 0x00, 0x00] };
}

// function 05 = high beam, both sides; the time is in 10 ms steps and the BDC switches it off by itself
const HIGH_FLASH = { sid: 0x2E, data: [0xD5, 0x42, 0x00, 0x05, 0x00, 0x08] };
const HIGH_OFF = { sid: 0x2E, data: [0xD5, 0x42, 0x00, 0x05, 0x00, 0x00] };

// the high beam of one headlight at 0 %: that side stays dark while the BDC flashes the other one. The BDC's high
// beam lights channel 8 and the inner section, channel 4 (seen on the car, G06), so both are held
const HIGH_DARK = Object.freeze([CHANNEL.high, CHANNEL.ch4].map((ch) => ({ sid: 0x31, data: [0x01, 0xA5, 0x4B, ch, 0x00, 0x03] })));

// the low beam off while the fast strobe runs; it comes back by itself 5 s after the last of these
const LOW_DARK = { sid: 0x31, data: [0x01, 0xA5, 0x4B, CHANNEL.low, 0x00, 0x05] };

// «both sides»: everything but the high beam's two channels off, the low beam and the daytime lights first;
// each comes back by itself 45 s after the last of these. The unit has 15 channels (idrive7-apps' Ambient reads
// them all): with only 1-9 held, the outer side sections of the low beam stayed lit (car, G06)
const OTHER_DARK = Object.freeze([2, 6, 5, 7, 9, 3, 1, 10, 11, 12, 13, 14, 15]
    .map((ch) => ({ sid: 0x31, data: [0x01, 0xA5, 0x4B, ch, 0x00, 0x2D] })));

// FLM_KANAL_ERGEBNISSE: a read only, for all 15 channels PWM %, current (2 bytes, mA), voltage, phase
const CHANNELS_READ = { sid: 0x22, data: [0xD6, 0xDB] };

const FRAMES = Object.freeze({
    channels: CHANNELS_READ,
    otherDark: OTHER_DARK,
    lowDark: LOW_DARK,
    highDark: HIGH_DARK,
    highFlash: HIGH_FLASH,
    highOff: HIGH_OFF,
    session: { sid: 0x10, data: [0x03] },
    normal: { sid: 0x10, data: [0x01] },
    stop: { sid: 0x31, data: [0x02, 0xA5, 0x4B] },
    flash: flash,
    fog: fog,
});

const SESSIONS = [FRAMES.session, FRAMES.normal];
const FLM_LIST = SESSIONS.concat([FRAMES.stop, LOW_DARK, CHANNELS_READ], HIGH_DARK, OTHER_DARK, ALLOWED_CHANNELS.map(flash));
const BDC_LIST = SESSIONS.concat([fog(0x0B, true), fog(0x0B, false), fog(0x0C, true), fog(0x0C, false), HIGH_FLASH, HIGH_OFF]);

function same(a, b) {
    return a.length === b.length && a.every((x, i) => x === b[i]);
}

function hexList(a) {
    return Array.prototype.map.call(a, (x) => ('0' + (x & 0xff).toString(16)).slice(-2)).join(' ');
}

function check(target, sid, data) {
    const d = Array.prototype.slice.call(data || []);
    const list = target === BDC ? BDC_LIST : (FLM.indexOf(target) >= 0 ? FLM_LIST : []);
    if (!list.some((f) => f.sid === sid && same(f.data, d))) {
        throw new Error('blocked: ' + (target >>> 0).toString(16) + ' ' + hexList([sid].concat(d)));
    }
}

module.exports = { FLM, BDC, FOG, CHANNEL, FRAMES, check, hexList };
