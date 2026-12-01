'use strict';
/*
 * vr-cast-autostart: once per head-unit start, put the CarPlay second screen (Yandex / Google /
 * Apple map from the phone, through hook111 and Vizualyse Cast) on the cluster map.
 * Environment: CAST_AUTOSTART_OUTPUT (map | hud, default map), CAST_CTL_SOCKET (Cast's socket),
 * CAST_AUTOSTART_TIMEOUT_S (default 180). Always exits 0: a missing Cast or hook111 is no failure.
 */
const auto = require('./autostart.js');

function log(s) { console.log('vr-cast-autostart: ' + s); }

const output = process.env.CAST_AUTOSTART_OUTPUT === 'hud' ? 'hud' : 'map';
const t = Number(process.env.CAST_AUTOSTART_TIMEOUT_S);
const opts = { output: output, log: log };
if (process.env.CAST_CTL_SOCKET) opts.socket = process.env.CAST_CTL_SOCKET;
if (t > 0) opts.timeoutMs = t * 1000;

auto.run(opts).then((r) => {
    log('result: ' + r.result + (r.why ? ' (' + r.why + ')' : ''));
    process.exit(0);
});
