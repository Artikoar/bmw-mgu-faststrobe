'use strict';
/*
 * autostart.js - at each head-unit start, ask Vizualyse Cast to put the CarPlay second screen
 * (the phone's cluster map, through hook111) on the cluster map.
 *
 * Why at start: Cast keeps what it plays in memory only, and the phone takes the size Cast asks
 * for (984x480 and the safe area that centres the map) only at its next CarPlay connection. Asked
 * before the phone connects, the map comes up by itself and centred.
 *
 * Cast's control socket (vizualyse-cast, control.js): newline-delimited JSON, a {"ev":"status"}
 * on connect and after each command; {"cmd":"carplay","output":"map"|"hud"} plays the second
 * screen; an error comes back as {"ev":"error","error":"<why>"}. We only send that one command.
 *
 * run(opts) never rejects: { result: 'started'|'already'|'cast-off'|'timeout', why }.
 */
const net = require('net');

const DEFAULTS = {
    socket: '/dev/shm/vizualyse-cast/ctl.sock',
    output: 'map',
    timeoutMs: 180000,   // the whole try: Cast, hook111's arm step and carplay come up within a minute or two
    retryMs: 2000,       // between tries (no socket yet, not ready, an error answer)
    replyMs: 3000,       // the wait for Cast's answer to one line
};

function playingCarplay(st) {
    return st.state === 'playing' && st.source === 'carplay';
}

/* One connection: the first status, then maybe the command and its answer.
 * Resolves { done: result } or { retry: why }. */
function attempt(o) {
    return new Promise((resolve) => {
        let settled = false, buf = '', sent = false, timer = null;
        const sock = net.createConnection(o.socket);
        const finish = (r) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            sock.destroy();
            resolve(r);
        };
        const arm = (why) => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => finish({ retry: why }), o.replyMs);
        };
        const onStatus = (st) => {
            if (st.enabled === false) return finish({ done: 'cast-off', why: 'Cast to cluster is switched off' });
            if (playingCarplay(st)) return finish({ done: sent ? 'started' : 'already' });
            // another Vizualyse tool holds the output: Cast resumes the second screen by itself later
            if (st.state === 'paused' && st.source === 'carplay') return finish({ done: 'paused', why: st.note || null });
            const cp = st.carplay || {};
            if (!cp.ready) return finish({ retry: cp.why || 'the CarPlay second screen is not ready' });
            if (sent) return;   // asked: wait for playing, an error, or the reply timer
            sent = true;
            sock.write(JSON.stringify({ cmd: 'carplay', output: o.output }) + '\n');
            o.log('asked Cast for the CarPlay second screen on ' + o.output);
            arm('no answer from Cast');
        };
        sock.setEncoding('utf8');
        sock.on('connect', () => arm('no status from Cast'));
        sock.on('data', (d) => {
            buf += d;
            let i;
            while (!settled && (i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i);
                buf = buf.slice(i + 1);
                let m = null;
                try { m = JSON.parse(line); } catch (e) { continue; }
                if (!m) continue;
                if (m.ev === 'error') finish({ retry: 'Cast: ' + m.error });
                else if (m.ev === 'status') onStatus(m);
            }
        });
        sock.on('error', (e) => finish({ retry: 'no control socket yet (' + (e.code || e.message) + ')' }));
        sock.on('close', () => finish({ retry: 'Cast closed the control socket' }));
    });
}

function run(opts) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    o.log = o.log || function () {};
    const deadline = Date.now() + o.timeoutMs;
    let lastWhy = null;
    const loop = () => attempt(o).then((r) => {
        if (r.done) return { result: r.done, why: r.why || null };
        if (r.retry !== lastWhy) { o.log('waiting: ' + r.retry); lastWhy = r.retry; }
        if (Date.now() + o.retryMs > deadline) return { result: 'timeout', why: r.retry };
        return new Promise((res) => setTimeout(res, o.retryMs)).then(loop);
    });
    return loop().catch((e) => ({ result: 'timeout', why: 'unexpected: ' + (e && e.message) }));
}

module.exports = { run: run, DEFAULTS: DEFAULTS };
