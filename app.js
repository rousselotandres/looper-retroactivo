/* Looper retroactivo: prototipo Fase 0/1.
   Graba siempre en un buffer circular y arma loops de lo que ya se tocó. */
{
'use strict';

const $ = (s) => document.querySelector(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem('lp.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('lp.' + k, JSON.stringify(v)); } catch (e) {} },
};

// ---------- Estado ----------
const S = {
  ctx: null, stream: null, src: null, node: null, sink: null, out: null,
  sr: 48000,
  ring: null, ringLen: 0, written: 0,          // muestras absolutas escritas
  env: null, envLen: 0, envBlock: 480, envWritten: 0, envPeak: 0, envCount: 0,
  minutes: store.get('minutes', 5),
  channel: store.get('channel', 'mix'),
  deviceId: store.get('deviceId', ''),
  bpb: store.get('bpb', 4),
  snap: store.get('snap', true),
  xfMs: store.get('xfMs', 10),
  wake: store.get('wake', false),
  aec: store.get('aec', false),
  outMode: store.get('outMode2', 'pausemic'),
  micPaused: false,
  bpmManual: null, taps: [],
  tempo: null,
  loop: null, history: [], player: null, playGain: null, playing: false,
  phraseRef: null, phraseBack: 0,
  level: 0,
  speechStartAbs: null,
};

const COMMANDS = {
  smart: 'Loop sí/no',
  phrase: 'Repetí eso',
  prev: 'La anterior',
  bars2: 'Últimos 2 compases',
  bars4: 'Últimos 4 compases',
  bars8: 'Últimos 8 compases',
  secs8: 'Últimos 8 segundos',
  stop: 'Pará',
  play: 'Seguí',
  undo: 'Deshacé',
  save: 'Guardalo',
  clear: 'Borrá todo',
};
const PEDAL_BUTTONS = [['I', 0x01], ['II', 0x02], ['A', 0x04], ['III', 0x08], ['IV', 0x10], ['B', 0x20]];
const DEFAULT_MAP = { I: 'smart', II: 'bars4', A: 'stop', III: 'prev', IV: 'undo', B: 'save' };
S.pedalMap = Object.assign({}, DEFAULT_MAP, store.get('pedalMap2', {}));
const DEFAULT_KEYS = { ArrowRight: 'smart', PageDown: 'smart', ' ': 'smart', Enter: 'smart', ArrowLeft: 'prev', PageUp: 'prev', ArrowUp: 'undo', ArrowDown: 'stop' };
S.keyMap = store.get('keyMap', null) || Object.assign({}, DEFAULT_KEYS);

// ---------- UI helpers ----------
function toast(msg, kind) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast show' + (kind ? ' ' + kind : '');
  clearTimeout(toast.h);
  toast.h = setTimeout(() => { t.className = 'toast'; }, 2600);
}
function log(msg) {
  const li = document.createElement('li');
  const d = new Date();
  li.textContent = d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + '  ' + msg;
  const ul = $('#log');
  ul.prepend(li);
  while (ul.children.length > 40) ul.lastChild.remove();
}
const fmtS = (s) => s >= 60 ? Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0') : s.toFixed(1) + ' s';

// ---------- Buffer circular ----------
function allocRing() {
  S.ringLen = Math.round(S.minutes * 60 * S.sr);
  S.ring = new Float32Array(S.ringLen);
  S.envBlock = Math.round(S.sr / 100);
  S.envLen = Math.ceil(S.ringLen / S.envBlock) + 4;
  S.env = new Float32Array(S.envLen);
  S.written = 0; S.envWritten = 0; S.envPeak = 0; S.envCount = 0;
}
function pushSamples(x) {
  const n = x.length, len = S.ringLen;
  let w = S.written % len;
  const first = Math.min(n, len - w);
  S.ring.set(x.subarray(0, first), w);
  if (first < n) S.ring.set(x.subarray(first), 0);
  S.written += n;
  let pk = S.envPeak, c = S.envCount, lvl = 0;
  const B = S.envBlock;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(x[i]);
    if (a > pk) pk = a;
    if (a > lvl) lvl = a;
    if (++c === B) { S.env[S.envWritten % S.envLen] = pk; S.envWritten++; pk = 0; c = 0; }
  }
  S.envPeak = pk; S.envCount = c;
  S.level = Math.max(lvl, S.level * 0.9);
}
const oldest = () => Math.max(S.clearedAt || 0, S.written - S.ringLen + S.sr * 0.05);
function extract(a, b) {
  a = Math.max(Math.floor(a), Math.ceil(oldest()));
  b = Math.min(Math.floor(b), S.written);
  const n = Math.max(0, b - a), out = new Float32Array(n), len = S.ringLen;
  if (!n) return out;
  const s = a % len, first = Math.min(n, len - s);
  out.set(S.ring.subarray(s, s + first), 0);
  if (first < n) out.set(S.ring.subarray(0, n - first), first);
  return out;
}

// ---------- Análisis: frases ----------
function regions(endAbs, seconds) {
  const B = S.envBlock;
  const eB = Math.min(S.envWritten, Math.floor(endAbs / B));
  const sB = Math.max(S.envWritten - S.envLen + 4, eB - Math.round(seconds * 100), Math.ceil((S.clearedAt || 0) / B), 0);
  const n = eB - sB;
  if (n < 20) return [];
  const v = new Float32Array(n);
  for (let i = 0; i < n; i++) v[i] = S.env[(sB + i) % S.envLen];
  const sorted = Float32Array.from(v).sort();
  const noise = sorted[Math.floor(n * 0.1)], top = sorted[Math.floor(n * 0.995)];
  const th = Math.max(noise * 3, top * 0.06, 0.004);
  const runs = [];
  let st = -1;
  for (let i = 0; i < n; i++) {
    if (v[i] > th) { if (st < 0) st = i; }
    else if (st >= 0) { runs.push([st, i]); st = -1; }
  }
  if (st >= 0) runs.push([st, n]);
  const merged = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && r[0] - last[1] < 45) last[1] = r[1]; else merged.push(r.slice());
  }
  return merged.filter((r) => r[1] - r[0] >= 30).map((r) => ({
    s: (sB + r[0]) * B, e: (sB + r[1]) * B, open: r[1] >= n - 2,
  }));
}
function lastActiveEnd(endAbs) {
  const r = regions(endAbs, 30);
  return r.length ? r[r.length - 1].e : endAbs;
}

// ---------- Análisis: tempo ----------
function analyzeTempo(endAbs, seconds) {
  const sr = S.sr, hop = 128, win = 256;
  const a = Math.max(oldest(), endAbs - seconds * sr);
  const x = extract(a, endAbs);
  const nF = Math.floor((x.length - win) / hop);
  if (nF < (4 * sr) / hop) return null;
  const le = new Float32Array(nF);
  for (let f = 0; f < nF; f++) {
    let e = 0; const o = f * hop;
    for (let i = 0; i < win; i++) e += x[o + i] * x[o + i];
    le[f] = Math.log10(e + 1e-7);
  }
  const odf = new Float32Array(nF);
  for (let f = 1; f < nF; f++) odf[f] = Math.max(0, le[f] - le[f - 1]);
  // restar media local para quedarnos con los ataques
  const M = 24, od2 = new Float32Array(nF);
  let acc = 0;
  for (let f = 0; f < nF; f++) {
    acc += odf[f]; if (f >= M) acc -= odf[f - M];
    od2[f] = Math.max(0, odf[f] - acc / Math.min(f + 1, M));
  }
  const hs = hop / sr;
  const minL = Math.floor(60 / 200 / hs), maxL = Math.ceil(60 / 50 / hs);
  const ac = new Float32Array(2 * maxL + 2);
  for (let l = minL; l <= 2 * maxL + 1 && l < nF; l++) {
    let s = 0;
    for (let i = 0; i + l < nF; i++) s += od2[i] * od2[i + l];
    ac[l] = s / (nF - l);
  }
  let best = -1, bestScore = 0, mean = 0, cnt = 0;
  for (let l = minL; l <= maxL; l++) {
    const bpm = 60 / (l * hs);
    const w = Math.exp(-0.5 * (Math.log2(bpm / 110) / 0.9) ** 2);
    const sc = (ac[l] + 0.5 * (ac[2 * l] || 0)) * w;
    mean += ac[l]; cnt++;
    if (sc > bestScore) { bestScore = sc; best = l; }
  }
  if (best < 0 || !mean) return null;
  mean /= cnt;
  const y0 = ac[best - 1] || 0, y1 = ac[best], y2 = ac[best + 1] || 0;
  const den = y0 - 2 * y1 + y2;
  const P = best + (den ? 0.5 * (y0 - y2) / den : 0);
  const conf = y1 / mean;
  // fase: dónde caen los tiempos
  let bestPh = 0, bestSum = -1;
  for (let ph = 0; ph < P; ph++) {
    let s = 0;
    for (let t = ph; t < nF; t += P) {
      const i = Math.round(t);
      s += Math.max(od2[i] || 0, od2[i - 1] || 0, od2[i + 1] || 0);
    }
    if (s > bestSum) { bestSum = s; bestPh = ph; }
  }
  return {
    bpm: 60 / (P * hs), period: P * hop, phase: a + bestPh * hop + win * 0.5,
    conf, ok: conf > 1.6, at: endAbs,
  };
}
function currentTempo(endAbs) {
  if (S.bpmManual) {
    const period = (60 / S.bpmManual) * S.sr;
    const r = regions(endAbs, 30);
    const phase = r.length ? r[r.length - 1].s : endAbs;
    return { bpm: S.bpmManual, period, phase, conf: 9, ok: true, manual: true };
  }
  const t = analyzeTempo(lastActiveEnd(endAbs), 20);
  if (t) S.tempo = t;
  renderTempo();
  return t && t.ok ? t : null;
}
const gridAtOrAfter = (t, x) => t.phase + Math.ceil((x - t.phase) / t.period) * t.period;
const gridNearest = (t, x) => t.phase + Math.round((x - t.phase) / t.period) * t.period;

// ---------- Selección de fragmentos ----------
function refEnd(src) {
  // Con comando de voz, terminamos donde empezaste a hablar (así no entra tu voz si usás el mic del celu)
  if (src === 'voz' && S.voiceEnd && S.written - S.voiceEnd < 12 * S.sr) return S.voiceEnd;
  return S.written;
}
function selPhrase(back, src) {
  const end = refEnd(src);
  if (!back || !S.phraseRef) {
    S.phraseRef = regions(end, 90); S.phraseBack = 0;
    // Con voz: si lo último es un sonido corto pegado al comando, es el comienzo de tu voz, no música
    const last = S.phraseRef[S.phraseRef.length - 1];
    if (src === 'voz' && last && last.e - last.s < 1.6 * S.sr && end - last.e < 0.4 * S.sr) S.phraseRef.pop();
  }
  const regs = S.phraseRef;
  const idx = regs.length - 1 - S.phraseBack;
  if (idx < 0) return null;
  const r = regs[idx];
  const sr = S.sr;
  if (r.e - r.s > 25 * sr) return selBars(4, src, r.e, 'Frase larga: últimos 4 compases');
  let s = r.s - 0.03 * sr;
  let e = Math.min(r.e + 0.15 * sr, regs[idx + 1] ? regs[idx + 1].s : end, end);
  let label = back ? 'Frase anterior' + (S.phraseBack > 1 ? ' (' + S.phraseBack + ' atrás)' : '') : 'Última frase';
  if (S.snap) {
    const t = currentTempo(r.e);
    if (t) {
      const bar = t.period * S.bpb;
      const s2 = gridNearest(t, r.s) - 0.005 * sr;
      let nb = Math.max(1, Math.round((r.e - s2) / bar));
      while (nb > 1 && s2 + nb * bar > end) nb--;
      if (s2 + nb * bar <= end && s2 > oldest()) {
        s = s2; e = s2 + nb * bar;
        label += ' · ' + nb + (nb === 1 ? ' compás' : ' compases');
      }
    }
  }
  return { s, e, label };
}
function selBars(n, src, endRef, labelOverride) {
  const end = refEnd(src);
  const t = currentTempo(endRef || end);
  if (!t) {
    toast('No encontré el tempo. Marcalo con TAP o usá "Repetí eso".', 'warn');
    return null;
  }
  const act = endRef || lastActiveEnd(end);
  let e = gridAtOrAfter(t, act - 0.25 * t.period);
  if (e > end) e -= t.period;
  const s = e - n * S.bpb * t.period;
  if (s < oldest()) { toast('Todavía no hay tanto grabado.', 'warn'); return null; }
  return { s, e, label: labelOverride || 'Últimos ' + n + ' compases · ' + Math.round(t.bpm) + ' BPM' };
}
function selSecs(n, src) {
  const e = refEnd(src);
  const s = Math.max(oldest(), e - n * S.sr);
  if (e - s < S.sr * 0.5) return null;
  return { s, e, label: 'Últimos ' + n + ' segundos' };
}

// ---------- Motor de loop ----------
function zeroCross(abs, rangeMs) {
  const r = Math.round((rangeMs / 1000) * S.sr);
  const x = extract(abs - r, abs + r + 1);
  if (x.length < 3) return abs;
  let best = abs, bd = Infinity;
  for (let i = 1; i < x.length; i++) {
    if ((x[i - 1] <= 0 && x[i] > 0)) {
      const d = Math.abs(i - r);
      if (d < bd) { bd = d; best = abs - r + i; }
    }
  }
  return best;
}
function buildLoop(sel) {
  const sr = S.sr;
  const s = zeroCross(sel.s, 1.5), e = zeroCross(sel.e, 1.5);
  const L = Math.round(e - s);
  if (L < sr * 0.25) return null;
  const xf = Math.min(Math.round((S.xfMs / 1000) * sr), Math.floor(L / 4));
  const body = extract(s, e);
  const pre = extract(s - xf, s);
  const out = new Float32Array(body);
  if (pre.length === xf && xf > 0) {
    for (let j = 0; j < xf; j++) {
      const k = j / xf, gOut = Math.cos(k * Math.PI / 2), gIn = Math.sin(k * Math.PI / 2);
      out[L - xf + j] = body[L - xf + j] * gOut + pre[j] * gIn;
    }
  }
  const buf = S.ctx.createBuffer(1, L, sr);
  buf.copyToChannel(out, 0);
  return { buf, data: out, s, e, label: sel.label, secs: L / sr, when: Date.now() };
}
function playLoop(loop) {
  stopPlayer(true);
  const ctx = S.ctx, g = ctx.createGain(), src = ctx.createBufferSource();
  src.buffer = loop.buf; src.loop = true;
  src.connect(g).connect(S.out);
  S.player = src; S.playGain = g; S.playing = true; S.playStart = ctx.currentTime + 1e6;
  g.gain.value = 0;
  const go = () => {
    if (S.player !== src) return; // lo pararon antes de arrancar
    const t = ctx.currentTime;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(1, t + 0.008);
    src.start(t);
    S.playStart = t;
  };
  if (S.audioEl && S.audioEl.paused) S.audioEl.play().catch(() => {});
  // Modo A: primero soltamos el micrófono y esperamos que el iPhone pase el sonido al Spark; recién ahí suena.
  if (S.outMode === 'pausemic') micPause().then(go); else go();
  renderLoop();
}
function stopPlayer(quick) {
  if (!S.player) { S.playing = false; return; }
  const t = S.ctx.currentTime, src = S.player, g = S.playGain;
  g.gain.cancelScheduledValues(t);
  g.gain.setValueAtTime(g.gain.value, t);
  g.gain.linearRampToValueAtTime(0, t + (quick ? 0.01 : 0.03));
  try { src.stop(t + (quick ? 0.012 : 0.035)); } catch (e) {}
  S.player = null; S.playing = false;
  if (S.outMode === 'pausemic') setTimeout(micResume, 60);
  renderLoop();
}

// ---------- Salida de sonido ----------
// En iPhone, con el micrófono abierto, Safari a veces manda el sonido al parlante de la oreja.
// 'element' saca el audio por un reproductor común, que suele ir al altavoz o al Bluetooth.
function setupOutput() {
  const ctx = S.ctx;
  if (S.outMode === 'element' && ctx.createMediaStreamDestination) {
    S.mdest = ctx.createMediaStreamDestination();
    S.out.connect(S.mdest);
    if (!S.audioEl) {
      S.audioEl = document.createElement('audio');
      S.audioEl.setAttribute('playsinline', '');
      S.audioEl.autoplay = true;
      document.body.append(S.audioEl);
    }
    S.audioEl.srcObject = S.mdest.stream;
    S.audioEl.play().catch(() => {});
  } else {
    if (S.audioEl) { S.audioEl.pause(); S.audioEl.srcObject = null; }
    S.out.connect(ctx.destination);
  }
}
function micPause() {
  if (S.pausing) return S.pausing;
  if (S.micPaused || !S.stream) return Promise.resolve();
  S.pausing = doMicPause().finally(() => { S.pausing = null; });
  return S.pausing;
}
async function doMicPause() {
  S.micPaused = true;
  try { S.src.disconnect(); } catch (e) {}
  S.stream.getTracks().forEach((t) => t.stop());
  // La voz también usa el micrófono: si sigue escuchando, el iPhone manda el sonido a la oreja.
  if (V.on && V.rec) { V.held = true; try { V.rec.abort(); } catch (e) {} renderVoice(); }
  setSession('playback');
  // reiniciar el motor de audio para que tome la nueva salida (Spark)
  try { await S.ctx.suspend(); await new Promise((r) => setTimeout(r, 250)); await S.ctx.resume(); } catch (e) {}
  log('Micrófono en pausa mientras suena el loop' + (V.held ? ' (voz en pausa)' : '') + ' · sesión: ' + (navigator.audioSession ? navigator.audioSession.type : 'n/d'));
}
async function micResume() {
  if (S.pausing) await S.pausing;
  if (!S.micPaused || S.playing || S.toneBusy || !S.ctx) return;
  try {
    S.stream = await openMic(S.constraints);
    S.src = S.ctx.createMediaStreamSource(S.stream);
    S.src.connect(S.node);
    S.micPaused = false;
    if (V.held) { V.held = false; setTimeout(() => { if (V.on) { try { V.session++; V.rec.start(); } catch (e) {} } renderVoice(); }, 200); }
    log('Micrófono grabando de nuevo · sesión: ' + (navigator.audioSession ? navigator.audioSession.type : 'n/d'));
  } catch (e) { toast('No pude volver a abrir el micrófono: ' + e.message, 'warn'); }
}
async function testTone() {
  if (!S.ctx) await start();
  if (!S.ctx) return;
  if (S.audioEl && S.audioEl.paused) S.audioEl.play().catch(() => {});
  if (S.outMode === 'pausemic') { S.toneBusy = true; await micPause(); }
  const t = S.ctx.currentTime, o = S.ctx.createOscillator(), g = S.ctx.createGain();
  o.frequency.value = 440;
  log('Probar sonido');
  g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.4, t + 0.02);
  g.gain.setValueAtTime(0.4, t + 0.9); g.gain.linearRampToValueAtTime(0, t + 1);
  o.connect(g).connect(S.out); o.start(t); o.stop(t + 1.05);
  if (S.outMode === 'pausemic') setTimeout(() => { S.toneBusy = false; micResume(); }, 1200);
}
async function copyLog() {
  const txt = $('#diag').textContent + '\n' + [...document.querySelectorAll('#log li')].map((li) => li.textContent).join('\n');
  try { await navigator.clipboard.writeText(txt); toast('Registro copiado. Pegalo en el chat.'); }
  catch (e) {
    const ta = document.createElement('textarea'); ta.value = txt; document.body.append(ta); ta.select();
    try { document.execCommand('copy'); toast('Registro copiado. Pegalo en el chat.'); } catch (e2) { toast('No pude copiar.', 'warn'); }
    ta.remove();
  }
}

// ---------- Comandos ----------
function run(cmd, src) {
  src = src || 'pantalla';
  if (!S.ctx) { toast('Primero tocá "Empezar a grabar".', 'warn'); return; }
  const name = COMMANDS[cmd] || cmd;
  let sel = null;
  switch (cmd) {
    case 'phrase': sel = selPhrase(0, src); if (!sel) toast('No escuché nada para repetir.', 'warn'); break;
    case 'prev':
      if (!S.phraseRef) S.phraseRef = regions(refEnd(src), 90);
      S.phraseBack++;
      sel = selPhrase(1, src);
      if (!sel) { S.phraseBack--; toast('No hay una frase anterior.', 'warn'); }
      break;
    case 'bars2': sel = selBars(2, src); break;
    case 'bars4': sel = selBars(4, src); break;
    case 'bars8': sel = selBars(8, src); break;
    case 'secs8': sel = selSecs(8, src); break;
    case 'stop': stopPlayer(); log(src + ' · Pará'); return;
    case 'play': if (S.loop) playLoop(S.loop); log(src + ' · Seguí'); return;
    case 'toggle': S.playing ? stopPlayer() : S.loop && playLoop(S.loop); return;
    case 'smart':
      if (S.playing) { stopPlayer(); log(src + ' · Pará'); return; }
      sel = selPhrase(0, src); if (!sel) toast('No escuché nada para repetir.', 'warn');
      break;
    case 'undo':
      if (!S.history.length) { toast('No hay un loop anterior.', 'warn'); return; }
      S.loop = S.history.pop(); playLoop(S.loop); log(src + ' · Deshacé → ' + S.loop.label); drawWave(true); return;
    case 'save': saveLoop(); log(src + ' · Guardalo'); return;
    case 'clear':
      stopPlayer(true);
      S.loop = null; S.history = []; S.phraseRef = null; S.tempo = null;
      S.clearedAt = S.written;
      if (S.env) S.env.fill(0);
      renderLoop(); renderTempo(); drawWave(true);
      toast('Borrado. Tocá de nuevo cuando quieras.');
      log(src + ' · Borrá todo');
      return;
  }
  if (!sel) return;
  const loop = buildLoop(sel);
  if (!loop) { toast('El fragmento es muy corto.', 'warn'); return; }
  if (S.loop && cmd !== 'prev') { S.history.push(S.loop); if (S.history.length > 10) S.history.shift(); }
  S.loop = loop;
  playLoop(loop);
  log(src + ' · ' + name + ' → ' + loop.label + ' (' + loop.secs.toFixed(2) + ' s)');
  flash();
  drawWave(true);
}
function flash() { const el = $('#looppanel'); el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }

// ---------- Exportar WAV ----------
function wav(data, sr) {
  const n = data.length, b = new ArrayBuffer(44 + n * 3), v = new DataView(b);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 3, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 3, true); v.setUint16(32, 3, true); v.setUint16(34, 24, true);
  w(36, 'data'); v.setUint32(40, n * 3, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    let x = Math.max(-1, Math.min(1, data[i]));
    let q = Math.round(x < 0 ? x * 8388608 : x * 8388607);
    v.setUint8(o, q & 255); v.setUint8(o + 1, (q >> 8) & 255); v.setUint8(o + 2, (q >> 16) & 255); o += 3;
  }
  return new Blob([b], { type: 'audio/wav' });
}
function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}
async function offerFile(blob, name) {
  const file = new File([blob], name, { type: 'audio/wav' });
  const li = document.createElement('li');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.textContent = name;
  li.append(a);
  $('#ideas').prepend(li);
  $('#ideasbox').hidden = false;
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; }
  } catch (e) { if (e && e.name === 'AbortError') return; }
  a.click();
}
function saveLoop() {
  if (!S.loop) { toast('No hay loop para guardar.', 'warn'); return; }
  offerFile(wav(S.loop.data, S.sr), 'idea-' + stamp() + '.wav');
  toast('Loop guardado.');
}
function saveBuffer() {
  if (!S.ctx) return;
  const x = extract(oldest(), S.written);
  offerFile(wav(x, S.sr), 'memoria-' + stamp() + '.wav');
}

// ---------- Audio: arranque ----------
// iPhone: si la sesión de audio quedó en "solo reproducir", el micrófono no abre. La volvemos a poner en modo grabar.
function setSession(t) { try { if (navigator.audioSession) navigator.audioSession.type = t; } catch (e) {} }
async function openMic(constraints) {
  setSession('auto');
  try { return await navigator.mediaDevices.getUserMedia({ audio: constraints }); }
  catch (e) {
    setSession('play-and-record');
    await new Promise((r) => setTimeout(r, 250));
    return await navigator.mediaDevices.getUserMedia({ audio: constraints });
  }
}
async function start() {
  if (S.ctx) return;
  $('#startbtn').disabled = true;
  try {
    const c = { echoCancellation: S.aec, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } };
    if (S.deviceId) c.deviceId = { exact: S.deviceId };
    try { S.stream = await openMic(c); }
    catch (e) {
      if (S.deviceId) { delete c.deviceId; S.deviceId = ''; S.stream = await openMic(c); }
      else throw e;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    S.ctx = new AC({ latencyHint: 'interactive' });
    S.sr = S.ctx.sampleRate;
    if (S.ctx.state !== 'running') await S.ctx.resume();
    allocRing();
    S.constraints = c;
    S.out = S.ctx.createGain();
    setupOutput();
    S.src = S.ctx.createMediaStreamSource(S.stream);
    S.sink = S.ctx.createGain(); S.sink.gain.value = 0; S.sink.connect(S.ctx.destination);
    let worklet = false;
    if (S.ctx.audioWorklet) {
      try {
        await S.ctx.audioWorklet.addModule('worklet.js?v=0.12');
        S.node = new AudioWorkletNode(S.ctx, 'rec', { numberOfOutputs: 1, outputChannelCount: [1], processorOptions: { channel: S.channel } });
        S.node.port.onmessage = (e) => pushSamples(e.data);
        worklet = true;
      } catch (e) { console.warn('worklet', e); }
    }
    if (!worklet) {
      const sp = S.ctx.createScriptProcessor(2048, 2, 1);
      sp.onaudioprocess = (ev) => {
        const ib = ev.inputBuffer, L = ib.getChannelData(0), R = ib.numberOfChannels > 1 ? ib.getChannelData(1) : L;
        const x = new Float32Array(L.length);
        for (let i = 0; i < x.length; i++) x[i] = S.channel === 'L' ? L[i] : S.channel === 'R' ? R[i] : (L[i] + R[i]) * 0.5;
        pushSamples(x);
      };
      S.node = sp;
    }
    S.src.connect(S.node); S.node.connect(S.sink);
    S.stream.getAudioTracks()[0].addEventListener('ended', () => { toast('Se desconectó la entrada de audio.', 'warn'); log('Entrada desconectada'); });
    document.body.classList.add('rec');
    keepAwake();
    await listDevices();
    renderDiag();
    log('Grabando: ' + inputLabel() + ' · ' + S.sr + ' Hz · ' + (worklet ? 'AudioWorklet' : 'ScriptProcessor'));
    requestAnimationFrame(tick);
  } catch (e) {
    console.error(e);
    $('#startbtn').disabled = false;
    toast('No pude abrir el audio: ' + (e.message || e.name), 'warn');
    log('Error de audio: ' + (e.message || e.name));
  }
}
async function restartInput() {
  if (!S.ctx) return;
  stopPlayer(true);
  try { S.stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
  try { await S.ctx.close(); } catch (e) {}
  S.micPaused = false;
  S.clearedAt = 0; S.ctx = null; S.loop = null; S.history = []; S.phraseRef = null; S.tempo = null;
  document.body.classList.remove('rec');
  await start();
}
function inputLabel() {
  const t = S.stream && S.stream.getAudioTracks()[0];
  return (t && t.label) || 'entrada por defecto';
}
async function listDevices() {
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    const sel = $('#device');
    sel.innerHTML = '';
    const cur = S.stream && S.stream.getAudioTracks()[0].getSettings().deviceId;
    devs.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId; o.textContent = d.label || 'Entrada ' + (i + 1);
      if (d.deviceId === cur) o.selected = true;
      sel.append(o);
    });
  } catch (e) {}
}
let wakeLock = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.ctx) {
    keepAwake();
    if (S.ctx.state !== 'running') S.ctx.resume().catch(() => {});
  }
});

// ---------- Tap tempo ----------
function tap() {
  const now = performance.now();
  S.taps = S.taps.filter((t) => now - t < 3000);
  S.taps.push(now);
  if (S.taps.length >= 3) {
    const d = [];
    for (let i = 1; i < S.taps.length; i++) d.push(S.taps[i] - S.taps[i - 1]);
    d.sort((a, b) => a - b);
    S.bpmManual = Math.round(60000 / d[Math.floor(d.length / 2)]);
  }
  renderTempo();
}

// ---------- Voz ----------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const V = { rec: null, on: false, held: false, fired: new Set(), first: new Map(), lastCmd: 0 };
const NUM = { un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, diez: 10, doce: 12, dieciseis: 16 };
function norm(t) { return t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim(); }
function parseVoice(raw) {
  const t = norm(raw);
  if (S.wake && !/\b(looper|luper|lupe|loper)\b/.test(t)) return null;
  let n = null;
  const m = t.match(/\b(\d{1,2})\b/);
  if (m) n = +m[1];
  else for (const w of t.split(' ')) if (NUM[w]) { n = NUM[w]; break; }
  if (/compa/.test(t)) return n === 2 ? 'bars2' : n === 8 ? 'bars8' : 'bars4';
  if (/segundo/.test(t)) return 'secs8';
  if (/anterior|lo de antes|la otra/.test(t)) return 'prev';
  if (/deshac|volve|atras/.test(t)) return 'undo';
  if (/guarda|salva/.test(t)) return 'save';
  if (/borra|limpia|de cero/.test(t)) return 'clear';
  if (/\b(para|pare|parar|stop|basta|corta|frena|silencio)\b/.test(t)) return 'stop';
  if (/segui|de nuevo/.test(t)) return 'play';
  if (/repet|repit|loop|eso|dale/.test(t)) return 'phrase';
  return null;
}
function voiceStart() {
  if (!SR) { toast('Este navegador no tiene reconocimiento de voz.', 'warn'); return; }
  V.on = true;
  const r = new SR();
  r.lang = 'es-AR'; r.continuous = true; r.interimResults = true; r.maxAlternatives = 1;

  r.onresult = (ev) => {
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const res = ev.results[i], txt = res[0].transcript;
      $('#heard').textContent = '“' + txt.trim() + '”';
      const key = V.session + ':' + i;
      if (!V.first.has(key) && S.ctx) V.first.set(key, S.written);
      if (V.fired.has(key)) continue;
      const cmd = parseVoice(txt);
      if (cmd && (res.isFinal || res[0].confidence === 0 || res[0].confidence > 0.5 || txt.length > 4)) {
        V.fired.add(key);
        const now = performance.now();
        if (now - V.lastCmd < 2000) continue;
        // Mientras suena un loop, el iPhone también escucha el Spark: no volver a capturar por voz
        if (S.playing && /^(phrase|bars|secs|smart)/.test(cmd)) { log('voz · ignorado mientras suena el loop: ' + txt.trim()); continue; }
        V.lastCmd = now;
        // Tu voz empezó un poco antes de que el reconocedor la escuchara: cortamos antes
        if (S.ctx) S.voiceEnd = Math.max(oldest(), (V.first.get(key) || S.written) - 1.2 * S.sr);
        run(cmd, 'voz');
      }
    }
  };
  r.onerror = (e) => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { V.on = false; toast('Permiso de voz denegado.', 'warn'); renderVoice(); }
  };
  r.onend = () => { if (V.on && !V.held) setTimeout(() => { try { V.session++; r.start(); } catch (e) {} }, 150); else renderVoice(); };
  V.session = 1; V.fired.clear(); V.first.clear();
  try { r.start(); } catch (e) {}
  V.rec = r;
  renderVoice();
}
function voiceStop() { V.on = false; V.held = false; try { V.rec && V.rec.stop(); } catch (e) {} renderVoice(); }
function renderVoice() {
  $('#voicebtn').textContent = V.on ? 'Apagar voz' : 'Activar voz';
  $('#voicebtn').classList.toggle('on', V.on);
  $('#voicestate').textContent = !SR ? 'No disponible en este navegador' : V.on && V.held ? 'En pausa mientras suena el loop (usá el pedal o la pantalla para parar)' : V.on ? 'Escuchando' + (S.wake ? ' (decí “looper…” antes)' : '') : 'Apagada';
}

// ---------- Pedal Spark Control X (Bluetooth) ----------
const CX_SVC = '7bdb8dc0-6c95-11e3-981f-0800200c9a66';
const CX_CHR = '362f71a0-6c96-11e3-981f-0800200c9a66';
const P = { dev: null, prev: 0 };
async function pedalConnect() {
  if (!navigator.bluetooth) {
    toast('Este navegador no permite Bluetooth. En iPhone, abrí la página en la app Bluefy.', 'warn');
    return;
  }
  try {
    const dev = await navigator.bluetooth.requestDevice({
      filters: [{ services: [CX_SVC] }, { namePrefix: 'Spark' }],
      optionalServices: [CX_SVC],
    });
    P.dev = dev;
    dev.addEventListener('gattserverdisconnected', () => { setPedal('Desconectado. Reintentando…'); setTimeout(pedalAttach, 1500); });
    await pedalAttach();
  } catch (e) {
    if (e.name !== 'NotFoundError') toast('Pedal: ' + e.message, 'warn');
  }
}
async function pedalAttach() {
  if (!P.dev) return;
  try {
    const srv = await P.dev.gatt.connect();
    const svc = await srv.getPrimaryService(CX_SVC);
    const ch = await svc.getCharacteristic(CX_CHR);
    ch.addEventListener('characteristicvaluechanged', (ev) => {
      const v = ev.target.value.getUint8(0), down = v & ~P.prev;
      P.prev = v;
      for (const [name, bit] of PEDAL_BUTTONS) if (down & bit) { pedalPress(name); }
    });
    await ch.startNotifications();
    setPedal('Conectado: ' + (P.dev.name || 'Control X'));
    log('Pedal conectado');
  } catch (e) { setPedal('Error: ' + e.message); }
}
function pedalPress(name) {
  const b = document.querySelector('[data-pedal="' + name + '"]');
  if (b) { b.classList.add('hit'); setTimeout(() => b.classList.remove('hit'), 200); }
  run(S.pedalMap[name], 'pedal ' + name);
}
function setPedal(t) { $('#pedalstate').textContent = t; }

// Pedales tipo teclado / pasapáginas Bluetooth
const keyName = (k) => ({ ' ': 'Espacio', ArrowRight: 'Flecha →', ArrowLeft: 'Flecha ←', ArrowUp: 'Flecha ↑', ArrowDown: 'Flecha ↓', Enter: 'Enter', PageUp: 'Página arriba', PageDown: 'Página abajo' }[k] || k);
let learning = false;
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea')) return;
  if (e.repeat) { e.preventDefault(); return; }
  const k = e.key;
  $('#lastkey').textContent = keyName(k);
  if (learning) {
    e.preventDefault();
    learning = false;
    if (!S.keyMap[k]) S.keyMap[k] = 'smart';
    store.set('keyMap', S.keyMap);
    renderKeys();
    $('#learn').textContent = 'Agregar un pedal';
    toast('Pedal agregado: ' + keyName(k));
    return;
  }
  const cmd = S.keyMap[k];
  if (cmd) { e.preventDefault(); run(cmd, 'pedal (' + keyName(k) + ')'); }
});
function renderKeys() {
  const box = $('#keymap');
  box.innerHTML = '';
  for (const [k, cmd] of Object.entries(S.keyMap)) {
    const row = document.createElement('div');
    row.className = 'krow';
    const b = document.createElement('b'); b.textContent = keyName(k);
    const sel = document.createElement('select');
    sel.setAttribute('aria-label', 'Acción para ' + keyName(k));
    for (const [id, txt] of Object.entries(COMMANDS)) { const o = document.createElement('option'); o.value = id; o.textContent = txt; sel.append(o); }
    sel.value = cmd;
    sel.onchange = () => { S.keyMap[k] = sel.value; store.set('keyMap', S.keyMap); };
    const del = document.createElement('button'); del.textContent = 'Quitar';
    del.onclick = () => { delete S.keyMap[k]; store.set('keyMap', S.keyMap); renderKeys(); };
    row.append(b, sel, del);
    box.append(row);
  }
}

// ---------- Render ----------
function renderTempo() {
  const t = S.bpmManual ? { bpm: S.bpmManual, manual: true, ok: true } : S.tempo;
  $('#bpm').textContent = t ? Math.round(t.bpm) : '–';
  $('#bpmsrc').textContent = S.bpmManual ? 'marcado con TAP' : t ? (t.ok ? 'detectado' : 'dudoso') : 'tocá algo con pulso';
  $('#bpmclear').hidden = !S.bpmManual;
}
function renderLoop() {
  const l = S.loop;
  $('#loopname').textContent = l ? l.label : 'Sin loop todavía';
  $('#loopmeta').textContent = l ? l.secs.toFixed(2) + ' s' + (S.history.length ? ' · ' + S.history.length + ' para deshacer' : '') : 'Tocá algo y pedí “Repetí eso”.';
  $('#looppanel').classList.toggle('playing', !!S.playing);
  $('#toggle').textContent = S.playing ? 'Pará' : 'Seguí';
  $('#toggle').disabled = !l;
}
function renderDiag() {
  if (!S.ctx) return;
  const st = S.stream.getAudioTracks()[0].getSettings();
  const lat = ((S.ctx.baseLatency || 0) + (S.ctx.outputLatency || 0)) * 1000;
  const mb = (S.ringLen * 4 + S.envLen * 4) / 1048576;
  $('#diag').textContent = [
    'Versión: 0.12',
    'Entrada: ' + inputLabel(),
    'Frecuencia: ' + S.sr + ' Hz · canales de entrada: ' + (st.channelCount || '?'),
    'Latencia de salida aprox.: ' + (lat ? lat.toFixed(1) + ' ms' : 'sin dato'),
    'Memoria: ' + S.minutes + ' min (' + mb.toFixed(0) + ' MB)',
    'Voz: ' + (SR ? 'disponible' : 'no disponible') + ' · Bluetooth: ' + (navigator.bluetooth ? 'disponible' : 'no disponible'),
  ].join('\n');
}

const cv = $('#wave');
let lastDraw = 0;
function drawWave(force) {
  const now = performance.now();
  if (!force && now - lastDraw < 50) return;
  lastDraw = now;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const cs = getComputedStyle(cv);
  const ink = cs.getPropertyValue('--wave').trim() || '#9ab', acc = cs.getPropertyValue('--acc').trim() || '#f50', grid = cs.getPropertyValue('--grid').trim() || '#333';
  const span = 30, blocks = span * 100;
  const endB = S.envWritten, startB = endB - blocks;
  const mid = H / 2;
  // compases del loop actual
  if (S.loop && S.ctx) {
    const x0 = ((S.loop.s / S.envBlock - startB) / blocks) * W, x1 = ((S.loop.e / S.envBlock - startB) / blocks) * W;
    if (x1 > 0) {
      g.fillStyle = acc; g.globalAlpha = 0.18;
      g.fillRect(Math.max(0, x0), 0, Math.min(W, x1) - Math.max(0, x0), H);
      g.globalAlpha = 1; g.fillStyle = acc;
      g.fillRect(Math.max(0, x0), 0, 2, H); g.fillRect(Math.min(W, x1) - 2, 0, 2, H);
    }
  }
  // grilla de tiempos
  const t = S.tempo && S.tempo.ok ? S.tempo : null;
  if (t && S.ctx && !S.bpmManual) {
    g.fillStyle = grid;
    const sAbs = startB * S.envBlock, eAbs = endB * S.envBlock;
    let k = Math.ceil((sAbs - t.phase) / t.period);
    for (let x = t.phase + k * t.period; x < eAbs; x += t.period, k++) {
      const px = ((x / S.envBlock - startB) / blocks) * W;
      g.globalAlpha = ((k % S.bpb) + S.bpb) % S.bpb === 0 ? 0.9 : 0.35;
      g.fillRect(px, H - 8, 1, 8);
    }
    g.globalAlpha = 1;
  }
  g.fillStyle = ink;
  if (S.env) {
    const per = blocks / W;
    for (let px = 0; px < W; px++) {
      const b0 = Math.floor(startB + px * per), b1 = Math.floor(startB + (px + 1) * per);
      let m = 0;
      for (let b = b0; b < b1; b++) if (b >= 0 && b < endB && endB - b < S.envLen - 4) { const v = S.env[b % S.envLen]; if (v > m) m = v; }
      const h = Math.max(1, Math.sqrt(Math.min(1, m)) * (H / 2 - 4));
      g.fillRect(px, mid - h, 1, h * 2);
    }
  }
  // cabezal de reproducción
  if (S.playing && S.loop) {
    const pos = ((S.ctx.currentTime - S.playStart) % S.loop.secs) / S.loop.secs;
    $('#playhead').style.width = (pos * 100).toFixed(2) + '%';
  } else $('#playhead').style.width = '0%';
}
let lastStat = 0;
function tick() {
  if (!S.ctx) return;
  drawWave();
  const now = performance.now();
  $('#meter').style.width = Math.min(100, Math.sqrt(S.level) * 100).toFixed(1) + '%';
  $('#meter').classList.toggle('clip', S.level > 0.98);
  if (now - lastStat > 500) {
    lastStat = now;
    const secs = Math.min(S.written, S.ringLen) / S.sr;
    $('#memtime').textContent = fmtS(secs) + ' de ' + S.minutes + ' min';
  }
  if (now - (tick.lastTempo || 0) > 4000 && !S.bpmManual) { tick.lastTempo = now; const tt = analyzeTempo(lastActiveEnd(S.written), 12); if (tt) { S.tempo = tt; renderTempo(); } }
  requestAnimationFrame(tick);
}

// ---------- Wiring ----------
function initUI() {
  $('#startbtn').onclick = start;
  document.querySelectorAll('[data-cmd]').forEach((b) => b.addEventListener('click', () => run(b.dataset.cmd, 'pantalla')));
  $('#toggle').onclick = () => run('toggle', 'pantalla');
  $('#tap').onclick = tap;
  $('#bpmclear').onclick = () => { S.bpmManual = null; S.taps = []; renderTempo(); };
  $('#voicebtn').onclick = () => (V.on ? voiceStop() : voiceStart());
  $('#pedalbtn').onclick = pedalConnect;
  $('#savebuf').onclick = saveBuffer;

  const mins = $('#minutes'); mins.value = S.minutes;
  mins.onchange = () => { S.minutes = +mins.value; store.set('minutes', S.minutes); restartInput(); };
  const ch = $('#channel'); ch.value = S.channel;
  ch.onchange = () => { S.channel = ch.value; store.set('channel', S.channel); if (S.node && S.node.port) S.node.port.postMessage({ channel: S.channel }); };
  $('#device').onchange = (e) => { S.deviceId = e.target.value; store.set('deviceId', S.deviceId); restartInput(); };
  const bpb = $('#bpb'); bpb.value = S.bpb;
  bpb.onchange = () => { S.bpb = +bpb.value; store.set('bpb', S.bpb); };
  const snap = $('#snap'); snap.checked = S.snap;
  snap.onchange = () => { S.snap = snap.checked; store.set('snap', S.snap); };
  const wake = $('#wakeword'); wake.checked = S.wake;
  wake.onchange = () => { S.wake = wake.checked; store.set('wake', S.wake); renderVoice(); };
  const HELP = {
    pausemic: 'Modo A: mientras suena el loop, el micrófono descansa. Es el que más chances tiene de sonar por el Spark.',
    element: 'Modo B: el micrófono sigue grabando mientras suena el loop.',
    direct: 'Modo C: otra forma de sacar el sonido, también grabando siempre.',
  };
  const renderOut = () => {
    document.querySelectorAll('#outmode button').forEach((b) => b.classList.toggle('sel', b.dataset.mode === S.outMode));
    $('#outhelp').textContent = HELP[S.outMode] + ' Tocá Probar sonido: si sale por la oreja, probá otro modo.';
  };
  document.querySelectorAll('#outmode button').forEach((b) => b.addEventListener('click', () => {
    if (S.outMode === b.dataset.mode) return;
    S.outMode = b.dataset.mode; store.set('outMode2', S.outMode); renderOut(); restartInput();
    log('Salida: ' + b.textContent);
  }));
  renderOut();
  $('#testtone').onclick = testTone;
  $('#copylog').onclick = copyLog;
  renderKeys();
  $('#learn').onclick = () => { learning = true; $('#learn').textContent = 'Pisá el pedal ahora…'; $('#learn').blur(); };
  $('#keyreset').onclick = () => { S.keyMap = Object.assign({}, DEFAULT_KEYS); store.set('keyMap', S.keyMap); renderKeys(); };
  const aec = $('#aec'); aec.checked = S.aec;
  aec.onchange = () => { S.aec = aec.checked; store.set('aec', S.aec); restartInput(); };
  const xf = $('#xf'); xf.value = S.xfMs;
  xf.onchange = () => { S.xfMs = +xf.value; store.set('xfMs', S.xfMs); };

  // mapeo del pedal
  const pm = $('#pedalmap');
  pm.innerHTML = '';
  for (const [name] of PEDAL_BUTTONS) {
    const lab = document.createElement('label');
    lab.className = 'pbtn'; lab.dataset.pedal = name;
    const b = document.createElement('b'); b.textContent = name;
    const s = document.createElement('select');
    s.id = 'pm-' + name;
    for (const [id, txt] of Object.entries(COMMANDS)) {
      const o = document.createElement('option'); o.value = id; o.textContent = txt; s.append(o);
    }
    s.value = S.pedalMap[name];
    s.onchange = () => { S.pedalMap[name] = s.value; store.set('pedalMap2', S.pedalMap); };
    lab.append(b, s);
    pm.append(lab);
  }
  if (!navigator.bluetooth) setPedal('Este navegador no permite Bluetooth.');
  renderVoice(); renderTempo(); renderLoop();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    $('#startbtn').disabled = true;
    toast('Este navegador no da acceso al audio. Abrila en Safari o Chrome.', 'warn');
  }
  window.addEventListener('resize', () => drawWave(true));
  drawWave(true);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js?v=0.12').catch(() => {});
}
initUI();

// para pruebas
window.__looper = { S, run, regions, analyzeTempo, parseVoice, extract };
}
