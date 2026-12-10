'use strict';
/*
 * vr_strobe - «Строб»: the left side (fog light and / or headlight) flashes, then the right one (or, switched so,
 * both headlights together), until the button, the auto-off or an exit. The loop is strobe.js, the frames guard.js; here only the kit: the menu, the settings and
 * the diagnostic link (TASU: one request at a time, every request waits for its own answer).
 */
const mgu = require('./kit/mgu');
const { Diag, replyTo } = require('./kit/diag');
const { Strobe, TRANSPORT_OK } = require('./strobe');

const STATUS_MS = 500;
const ERRORS_MS = 3000;     // while running, the error list is rewritten no more often than this

mgu.run({
    async start(ctx) {
        const ui = ctx.ui, log = ctx.log, settings = ctx.settings;
        let diag = null;
        const strobe = new Strobe({
            send: (target, sid, data) => {
                if (!diag || !diag.p) return Promise.resolve({ ok: false, reason: 'канал не готов' });
                return diag.physical(target, sid, data, 1500, replyTo(sid, data), { retryBaseMs: 20, maxRetries: 6 })
                    .then((reply) => (reply && reply[0] === sid + 0x40 ? { ok: true, reply: reply }
                        : { ok: false, nrc: reply ? reply[2] : undefined,
                            reason: reply ? 'отказ 0x' + (reply[2] || 0).toString(16) : 'нет ответа' }));
            },
            fire: (target, sid, data) => {
                if (!diag || !diag.p) return Promise.resolve({ ok: false, reason: 'канал не готов' });
                return diag.send(target, sid, data, { retryBaseMs: 20, maxRetries: 6, callTimeoutMs: 1500 })
                    .then((v) => (TRANSPORT_OK.indexOf(v) >= 0 ? { ok: true }
                        : { ok: false, reason: 'головное устройство не приняло (' + v + ')' }));
            },
            sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
            log: (event, d) => log.info('strobe ' + event + ' ' + JSON.stringify(d)),
        });
        const options = () => ({ both: !!settings.get('both'), light: settings.get('light'), speed: settings.get('speed'),
            perSide: settings.get('perSide'), autoOffSec: settings.get('autoOffSec') });
        // «both sides» has its own light, speed and count: those three are greyed out while it is on
        const lock = () => Promise.all(['SET_LIGHT', 'SET_SPEED', 'SET_PERSIDE']
            .map((name) => ui.enabled(name, !settings.get('both')))).catch((e) => log.warn('lock: ' + e));

        let shownStatus = null, shownButton = null, shownErrors = null, errorsAt = 0;
        let shownCheck = null, shownCheckStatus = null, shownReport = null;
        let checking = false;       // the channel check is what runs now
        function draw() {
            const v = strobe.view();
            const status = !diag || !diag.p ? 'Канал не готов' : v.status;
            const button = v.running && !v.stopping ? 'Выключить строб' : 'Включить строб';
            const errors = v.errors ? 'Ошибки:\n' + v.errors : 'Ошибок нет';
            // the «Отладка» screen: what the channel check found, with the failures under it
            const check = checking && v.running ? 'Прервать проверку' : 'Проверить каналы фар';
            const report = v.report ? v.report + '\n' + errors : errors;
            const jobs = [];
            // rewriting texts all the time gets in the way of the button, so failures that pile up wait their turn
            if (errors !== shownErrors && (!v.running || Date.now() - errorsAt >= ERRORS_MS)) {
                shownErrors = errors;
                errorsAt = Date.now();
                jobs.push(ui.text('ERRORS', errors));
            }
            if (status !== shownStatus) { shownStatus = status; jobs.push(ui.text('STATUS', status)); }
            if (button !== shownButton) { shownButton = button; jobs.push(ui.text('BTN_TOGGLE', button)); }
            if (check !== shownCheck) { shownCheck = check; jobs.push(ui.text('BTN_CHECK', check)); }
            if (status !== shownCheckStatus) { shownCheckStatus = status; jobs.push(ui.text('CHECK_STATUS', status)); }
            if (report !== shownReport) { shownReport = report; jobs.push(ui.text('REPORT', report)); }
            return Promise.all(jobs).catch((e) => log.warn('draw: ' + e));
        }
        // wanted: the user's last word (button / shutdown). A settings change restarts only a strobe still wanted,
        // never one that is already stopping (button, auto-off, failures, exit)
        let wanted = false, restarting = false;
        function run() {
            wanted = true;
            checking = false;
            const p = strobe.start(options()).catch((e) => log.error('strobe', e))
                .then(() => { if (!restarting) wanted = false; }).then(draw);
            draw();
            return p;
        }
        function halt() {
            wanted = false;
            const p = strobe.stop().then(draw);
            draw();
            return p;
        }

        ui.onClick('BTN_TOGGLE', () => {
            if (!diag || !diag.p) { draw(); return null; }
            // a second press while it is still switching off must not turn it on again
            if (strobe.view().stopping) return null;
            if (strobe.view().running) return halt();
            run();
            return null;
        });
        ui.onClick('BTN_DEBUG', () => ui.open('DEBUG'));
        // runs once and ends by itself; a second press ends it early
        ui.onClick('BTN_CHECK', () => {
            if (!diag || !diag.p || strobe.view().stopping) return null;
            // while the strobe itself runs, this button leaves it alone
            if (strobe.view().running) return checking ? halt() : null;
            wanted = false;     // a settings change must not turn the check into a strobe
            checking = true;
            strobe.start({ scan: true, autoOffSec: '60' }).catch((e) => log.error('check', e)).then(draw);
            draw();
            return null;
        });
        // a new light / speed / count / auto-off while running: restart with it
        settings.onChange(() => {
            lock();
            if (!wanted || restarting || !strobe.view().running || strobe.stopping) return;
            restarting = true;
            strobe.stop().then(() => { restarting = false; if (wanted) run(); else draw(); });
        });
        let timer = null;
        const open = new Set();     // our screens now showing
        ui.onVisible((name, v) => {
            if (name !== 'MAIN' && name !== 'DEBUG') return;
            if (v) {
                open.add(name);
                // a screen that comes back gets all its texts again
                shownStatus = shownButton = shownErrors = shownCheck = shownCheckStatus = shownReport = null;
                if (name === 'MAIN') lock();
                draw();
                if (timer === null) timer = setInterval(draw, STATUS_MS);
            } else {
                open.delete(name);
                if (!open.size && timer !== null) { clearInterval(timer); timer = null; }
            }
        });
        process.once('SIGTERM', () => {
            const cap = new Promise((res) => setTimeout(res, 1000));
            wanted = false;
            Promise.race([strobe.stop(), cap]).then(() => process.exit(0));
        });
        // MainApp's own shutdown: the kit exits 200 ms later without a SIGTERM; start the stop (fog off first)
        ctx.app.on('shutdown', () => { wanted = false; strobe.stop(); });
        lock();
        draw();

        new Diag(ctx.signals, log).init().then((d) => {
            d.quiet = true;           // a request every ~200 ms while running: the app logs its own lines
            diag = d;
            d.on('frame', (f) => strobe.reply(f.ecu, f.uds));
            d.on('tasError', (e) => strobe.note('Головное устройство: ' + e));
            d.on('tasReject', (code) => strobe.note('Головное устройство отклонило команду (код ' + code + ')'));
            draw();
        }).catch((e) => log.warn('diag: ' + e));
    },
});
