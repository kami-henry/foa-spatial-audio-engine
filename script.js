(function () {
  'use strict';

  var SQRT3 = Math.sqrt(3);
  var INV_SQRT3 = 1 / SQRT3;
  var HEAD_RADIUS_M = 0.0875;
  var SPEED_OF_SOUND = 343.0;

  // 8-corner virtual cube in Ambisonic coordinates (x: Front+, y: Left+, z: Up+)
  var CUBE_SPEAKERS = [
    { id: 'UFL', label: 'U-FL', x: INV_SQRT3,  y: INV_SQRT3,  z: INV_SQRT3  },
    { id: 'UFR', label: 'U-FR', x: INV_SQRT3,  y: -INV_SQRT3, z: INV_SQRT3  },
    { id: 'URL', label: 'U-RL', x: -INV_SQRT3, y: INV_SQRT3,  z: INV_SQRT3  },
    { id: 'URR', label: 'U-RR', x: -INV_SQRT3, y: -INV_SQRT3, z: INV_SQRT3  },
    { id: 'LFL', label: 'L-FL', x: INV_SQRT3,  y: INV_SQRT3,  z: -INV_SQRT3 },
    { id: 'LFR', label: 'L-FR', x: INV_SQRT3,  y: -INV_SQRT3, z: -INV_SQRT3 },
    { id: 'LRL', label: 'L-RL', x: -INV_SQRT3, y: INV_SQRT3,  z: -INV_SQRT3 },
    { id: 'LRR', label: 'L-RR', x: -INV_SQRT3, y: -INV_SQRT3, z: -INV_SQRT3 }
  ];

  var state = {
    running: false,
    azimuthDeg: 0,
    elevationDeg: 0,
    decoderMode: 'magls',   // 'magls' or 'hrtf'
    dirWeight: 1.0,         // 1.0 = Max-rE (zero rear anti-phase), 1.732 = Basic
    crossoverHz: 1600,
    masterDb: -6.0,
    loopChirp: false,
    pinkNoiseOn: false,
    autoOrbit: false,
    acn: [1, 0, 0, 1],      // Strict ACN order: 0:W, 1:Y, 2:Z, 3:X
    speakerGains: [0, 0, 0, 0, 0, 0, 0, 0]
  };

  var audio = {
    ctx: null,
    sourceBus: null,
    masterGain: null,
    maglsBusGain: null,
    hrtfBusGain: null,
    pinkNode: null,
    pinkGain: null,
    speakers: []
  };

  var loopTimer = null;
  var animFrame = null;
  var lastTime = 0;
  var dragging = false;

  function byId(id) {
    return document.getElementById(id);
  }

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function dbToLin(db) {
    return Math.pow(10, db / 20);
  }

  function computeAcnWeights(azDeg, elDeg) {
    var az = azDeg * Math.PI / 180;
    var el = elDeg * Math.PI / 180;
    var cosEl = Math.cos(el);
    // Strict ACN / SN3D order: 0:W, 1:Y, 2:Z, 3:X
    var W = 1.0;
    var Y = Math.sin(az) * cosEl;
    var Z = Math.sin(el);
    var X = Math.cos(az) * cosEl;
    return [W, Y, Z, X];
  }

  function computeSpeakerGains(acn, dirWeight) {
    var gains = [];
    var i, s, dot, g;
    for (i = 0; i < CUBE_SPEAKERS.length; i++) {
      s = CUBE_SPEAKERS[i];
      // acn[0]=W, acn[1]=Y, acn[2]=Z, acn[3]=X
      dot = (s.y * acn[1]) + (s.z * acn[2]) + (s.x * acn[3]);
      g = (acn[0] + (dirWeight * SQRT3 * dot)) / 8.0;
      gains.push(g);
    }
    return gains;
  }

  // Woodworth-Schlosberg spherical-head ITD model
  function computeWoodworthItdSec(azRad, elRad) {
    var lateralSin = Math.sin(azRad) * Math.cos(elRad);
    var alpha = Math.asin(clamp(lateralSin, -1, 1));
    return (HEAD_RADIUS_M / SPEED_OF_SOUND) * (Math.abs(alpha) + Math.abs(Math.sin(alpha))) * (alpha >= 0 ? 1 : -1);
  }

  function createPinkNoiseBuffer(ctx) {
    var length = ctx.sampleRate * 3;
    var buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    var out = buffer.getChannelData(0);
    var b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    var i, white;
    for (i = 0; i < length; i++) {
      white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.09;
      b6 = white * 0.115926;
    }
    return buffer;
  }

  function buildAudioGraph() {
    var AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      return false;
    }
    var ctx = new AudioCtx();
    audio.ctx = ctx;

    audio.sourceBus = ctx.createGain();
    audio.sourceBus.gain.value = 1.0;

    audio.masterGain = ctx.createGain();
    audio.masterGain.gain.value = dbToLin(state.masterDb);

    // Master limiter / safety compressor
    var comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -3;
    comp.ratio.value = 12;

    audio.maglsBusGain = ctx.createGain();
    audio.hrtfBusGain = ctx.createGain();

    var maglsMerger = ctx.createChannelMerger(2);
    maglsMerger.connect(audio.maglsBusGain);
    audio.maglsBusGain.connect(audio.masterGain);
    audio.hrtfBusGain.connect(audio.masterGain);
    audio.masterGain.connect(comp);
    comp.connect(ctx.destination);

    // Continuous pink noise source (muted until toggled)
    audio.pinkNode = ctx.createBufferSource();
    audio.pinkNode.buffer = createPinkNoiseBuffer(ctx);
    audio.pinkNode.loop = true;
    audio.pinkGain = ctx.createGain();
    audio.pinkGain.gain.value = 0.0;
    audio.pinkNode.connect(audio.pinkGain);
    audio.pinkGain.connect(audio.sourceBus);
    audio.pinkNode.start();

    audio.speakers = [];

    var i, s, spkGain, azRad, elRad, itd, delayLSec, delayRSec;
    var lpSplit, hpSplit, dL, dR, lfGainL, lfGainR, hfShadowL, hfShadowR, elevShelf, hfGainL, hfGainR;
    var panner;

    for (i = 0; i < CUBE_SPEAKERS.length; i++) {
      s = CUBE_SPEAKERS[i];
      spkGain = ctx.createGain();
      spkGain.gain.value = 0.0;
      audio.sourceBus.connect(spkGain);

      azRad = Math.atan2(s.y, s.x);
      elRad = Math.asin(clamp(s.z, -1, 1));
      itd = computeWoodworthItdSec(azRad, elRad);

      // Positive ITD means source is on the left (+Y), so right ear is delayed
      delayLSec = itd < 0 ? Math.abs(itd) : 0.0;
      delayRSec = itd > 0 ? Math.abs(itd) : 0.0;

      // --- Path A: Dual-Band MagLS Synthetic Binaural ---
      lpSplit = ctx.createBiquadFilter();
      lpSplit.type = 'lowpass';
      lpSplit.frequency.value = state.crossoverHz;
      lpSplit.Q.value = 0.707;

      hpSplit = ctx.createBiquadFilter();
      hpSplit.type = 'highpass';
      hpSplit.frequency.value = state.crossoverHz;
      hpSplit.Q.value = 0.707;

      spkGain.connect(lpSplit);
      spkGain.connect(hpSplit);

      // LF band: phase-accurate Woodworth ITD delays
      dL = ctx.createDelay(0.01);
      dR = ctx.createDelay(0.01);
      dL.delayTime.value = delayLSec;
      dR.delayTime.value = delayRSec;

      lfGainL = ctx.createGain();
      lfGainR = ctx.createGain();
      lfGainL.gain.value = s.y > 0 ? 1.08 : 0.92;
      lfGainR.gain.value = s.y < 0 ? 1.08 : 0.92;

      lpSplit.connect(dL);
      lpSplit.connect(dR);
      dL.connect(lfGainL);
      dR.connect(lfGainR);
      lfGainL.connect(maglsMerger, 0, 0);
      lfGainR.connect(maglsMerger, 0, 1);

      // HF band: MagLS magnitude-only ILD head-shadow + pinna elevation tilt
      elevShelf = ctx.createBiquadFilter();
      elevShelf.type = 'highshelf';
      elevShelf.frequency.value = 4500;
      elevShelf.gain.value = s.z > 0 ? 3.5 : -4.0;
      hpSplit.connect(elevShelf);

      hfShadowL = ctx.createBiquadFilter();
      hfShadowL.type = 'lowpass';
      hfShadowL.frequency.value = s.y > 0 ? 16000 : 2800;

      hfShadowR = ctx.createBiquadFilter();
      hfShadowR.type = 'lowpass';
      hfShadowR.frequency.value = s.y < 0 ? 16000 : 2800;

      hfGainL = ctx.createGain();
      hfGainR = ctx.createGain();
      hfGainL.gain.value = s.y > 0 ? 1.25 : 0.42;
      hfGainR.gain.value = s.y < 0 ? 1.25 : 0.42;

      elevShelf.connect(hfShadowL);
      elevShelf.connect(hfShadowR);
      hfShadowL.connect(hfGainL);
      hfShadowR.connect(hfGainR);
      hfGainL.connect(maglsMerger, 0, 0);
      hfGainR.connect(maglsMerger, 0, 1);

      // --- Path B: Browser Native HRTF PannerNode ---
      // Web Audio listener coords: X=Right(-y), Y=Up(+z), Z=Back(-x)
      panner = ctx.createPanner();
      panner.panningModel = 'HRTF';
      panner.distanceModel = 'inverse';
      panner.refDistance = 1;
      panner.rolloffFactor = 0;
      if (panner.positionX) {
        panner.positionX.value = -s.y * 2.0;
        panner.positionY.value = s.z * 2.0;
        panner.positionZ.value = -s.x * 2.0;
      } else if (typeof panner.setPosition === 'function') {
        panner.setPosition(-s.y * 2.0, s.z * 2.0, -s.x * 2.0);
      }

      spkGain.connect(panner);
      panner.connect(audio.hrtfBusGain);

      audio.speakers.push({
        gainNode: spkGain,
        lpSplit: lpSplit,
        hpSplit: hpSplit
      });
    }

    syncDecoderRouting();
    applySpatialParameters();
    return true;
  }

  function syncDecoderRouting() {
    if (!audio.ctx) {
      return;
    }
    var now = audio.ctx.currentTime;
    var isMagls = state.decoderMode === 'magls';
    audio.maglsBusGain.gain.setTargetAtTime(isMagls ? 1.35 : 0.0, now, 0.015);
    audio.hrtfBusGain.gain.setTargetAtTime(isMagls ? 0.0 : 1.35, now, 0.015);
  }

  function applySpatialParameters() {
    state.acn = computeAcnWeights(state.azimuthDeg, state.elevationDeg);
    state.speakerGains = computeSpeakerGains(state.acn, state.dirWeight);

    if (audio.ctx && audio.speakers.length === CUBE_SPEAKERS.length) {
      var now = audio.ctx.currentTime;
      var i;
      for (i = 0; i < audio.speakers.length; i++) {
        audio.speakers[i].gainNode.gain.setTargetAtTime(state.speakerGains[i] * 2.2, now, 0.012);
        audio.speakers[i].lpSplit.frequency.setTargetAtTime(state.crossoverHz, now, 0.02);
        audio.speakers[i].hpSplit.frequency.setTargetAtTime(state.crossoverHz, now, 0.02);
      }
      audio.masterGain.gain.setTargetAtTime(dbToLin(state.masterDb), now, 0.02);
    }

    updateUI();
  }

  // 30 ms, 200 Hz - 8 kHz broadband logarithmic chirp across ITD & ILD bands
  function fireBroadbandChirp() {
    if (!state.running || !audio.ctx) {
      return;
    }
    var ctx = audio.ctx;
    var now = ctx.currentTime + 0.005;
    var dur = 0.030;

    var osc = ctx.createOscillator();
    var env = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(200, now);
    osc.frequency.exponentialRampToValueAtTime(8000, now + dur);

    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(0.75, now + 0.003);
    env.gain.exponentialRampToValueAtTime(0.0001, now + dur);

    osc.connect(env);
    env.connect(audio.sourceBus);
    osc.start(now);
    osc.stop(now + dur + 0.008);
  }

  function setLoopChirp(enabled) {
    state.loopChirp = enabled;
    if (loopTimer) {
      clearInterval(loopTimer);
      loopTimer = null;
    }
    if (state.loopChirp && state.running) {
      fireBroadbandChirp();
      loopTimer = setInterval(fireBroadbandChirp, 420);
    }
    var btn = byId('btnLoopChirp');
    if (btn) {
      btn.textContent = 'Loop Pulse Burst: ' + (state.loopChirp ? 'ON' : 'OFF');
      btn.className = 'btn btn-toggle' + (state.loopChirp ? ' active' : '');
    }
  }

  function setPinkNoise(enabled) {
    state.pinkNoiseOn = enabled;
    if (audio.ctx && audio.pinkGain) {
      audio.pinkGain.gain.setTargetAtTime(enabled ? 0.55 : 0.0, audio.ctx.currentTime, 0.03);
    }
    var btn = byId('btnPinkNoise');
    if (btn) {
      btn.textContent = 'Pink Noise: ' + (state.pinkNoiseOn ? 'ON' : 'OFF');
      btn.className = 'btn btn-toggle' + (state.pinkNoiseOn ? ' active' : '');
    }
  }

  function updateBipolarMeter(barId, valId, value) {
    var bar = byId(barId);
    var lbl = byId(valId);
    if (lbl) {
      lbl.textContent = (value >= 0 ? '+' : '') + value.toFixed(3);
    }
    if (bar) {
      var pct = Math.min(50, Math.abs(value) * 50);
      if (value >= 0) {
        bar.style.left = '50%';
        bar.style.width = pct.toFixed(1) + '%';
        bar.style.background = '#22d3ee';
      } else {
        bar.style.left = (50 - pct).toFixed(1) + '%';
        bar.style.width = pct.toFixed(1) + '%';
        bar.style.background = '#f59e0b';
      }
    }
  }

  function renderSpeakerGrid() {
    var grid = byId('speakerGrid');
    if (!grid) {
      return;
    }
    var html = '';
    var i, s, g, cls;
    var minGain = 0;
    for (i = 0; i < CUBE_SPEAKERS.length; i++) {
      s = CUBE_SPEAKERS[i];
      g = state.speakerGains[i];
      if (g < minGain) {
        minGain = g;
      }
      cls = g < -0.001 ? 'spk-val-neg' : 'spk-val-pos';
      html += '<div class="spk-cell"><span>' + s.label + '</span><span class="' + cls + '">' + g.toFixed(3) + '</span></div>';
    }
    grid.innerHTML = html;

    var leak = byId('leakageBadge');
    if (leak) {
      var absLeak = Math.abs(minGain);
      leak.textContent = 'REAR LEAK: ' + (minGain < -0.001 ? minGain.toFixed(3) : '0.000');
      leak.className = 'leak-pill' + (absLeak > 0.002 ? ' warn' : '');
    }
  }

  function drawRadar() {
    var canvas = byId('radarCanvas');
    if (!canvas || !canvas.getContext) {
      return;
    }
    var ctx = canvas.getContext('2d');
    var w = canvas.width;
    var h = canvas.height;
    var cx = w / 2;
    var cy = h / 2;
    var radius = w * 0.39;

    ctx.clearRect(0, 0, w, h);

    // Concentric elevation rings
    ctx.strokeStyle = '#1f2e42';
    ctx.lineWidth = 1;
    var rings = [0.33, 0.66, 1.0];
    var rIdx;
    for (rIdx = 0; rIdx < rings.length; rIdx++) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius * rings[rIdx], 0, Math.PI * 2);
      ctx.stroke();
    }

    // Crosshair axes
    ctx.beginPath();
    ctx.moveTo(cx - radius - 12, cy);
    ctx.lineTo(cx + radius + 12, cy);
    ctx.moveTo(cx, cy - radius - 12);
    ctx.lineTo(cx, cy + radius + 12);
    ctx.stroke();

    // Cardinal labels
    ctx.fillStyle = '#8ea3be';
    ctx.font = '11px monospace';
    ctx.textAlign = 'center';
    ctx.fillText('FRONT (0 deg)', cx, cy - radius - 16);
    ctx.fillText('REAR (+/-180)', cx, cy + radius + 22);
    ctx.fillText('L (+90)', cx - radius - 22, cy + 4);
    ctx.fillText('R (-90)', cx + radius + 22, cy + 4);

    // Draw 8 virtual cube speakers projected onto horizontal plane
    var i, s, g, sx, sy, spkR;
    for (i = 0; i < CUBE_SPEAKERS.length; i++) {
      s = CUBE_SPEAKERS[i];
      g = state.speakerGains[i];
      // Left (+Y) is left on screen (-x canvas), Front (+X) is up (-y canvas)
      var ringScale = s.z > 0 ? 1.04 : 0.84;
      sx = cx - (s.y / INV_SQRT3) * radius * 0.72 * ringScale;
      sy = cy - (s.x / INV_SQRT3) * radius * 0.72 * ringScale;
      spkR = 5 + Math.min(10, Math.abs(g) * 32);

      ctx.beginPath();
      ctx.arc(sx, sy, spkR, 0, Math.PI * 2);
      if (g < -0.001) {
        ctx.fillStyle = 'rgba(244, 63, 94, 0.75)';
      } else {
        ctx.fillStyle = 'rgba(34, 211, 238, ' + clamp(0.18 + g * 3.0, 0.18, 0.95).toFixed(2) + ')';
      }
      ctx.fill();
      ctx.strokeStyle = s.z > 0 ? '#e6edf7' : '#64748b';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    // Listener head icon at center
    ctx.beginPath();
    ctx.arc(cx, cy, 14, 0, Math.PI * 2);
    ctx.fillStyle = '#151f2e';
    ctx.fill();
    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Nose pointer
    ctx.beginPath();
    ctx.moveTo(cx - 5, cy - 13);
    ctx.lineTo(cx, cy - 22);
    ctx.lineTo(cx + 5, cy - 13);
    ctx.closePath();
    ctx.fillStyle = '#22d3ee';
    ctx.fill();

    // Source marker (radius shrinks slightly as elevation approaches +/-90 deg)
    var azRad = state.azimuthDeg * Math.PI / 180;
    var elRad = state.elevationDeg * Math.PI / 180;
    var horizR = radius * Math.cos(elRad);
    var px = cx - Math.sin(azRad) * horizR;
    var py = cy - Math.cos(azRad) * horizR;

    // Vector cable from head to source
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(px, py);
    ctx.strokeStyle = 'rgba(245, 158, 11, 0.7)';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Source dot
    ctx.beginPath();
    ctx.arc(px, py, 9, 0, Math.PI * 2);
    ctx.fillStyle = state.elevationDeg >= 0 ? '#f59e0b' : '#a855f7';
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  function updateUI() {
    var az = state.azimuthDeg;
    var el = state.elevationDeg;
    var azRad = az * Math.PI / 180;
    var elRad = el * Math.PI / 180;

    var itdUs = Math.round(computeWoodworthItdSec(azRad, elRad) * 1e6);
    var ildDb = (Math.sin(azRad) * Math.cos(elRad) * 12.5);

    var elAz = byId('valAzimuth');
    var elEl = byId('valElevation');
    var elItd = byId('valItd');
    var elIld = byId('valIld');
    var lblAz = byId('lblAzimuth');
    var lblEl = byId('lblElevation');
    var lblFc = byId('lblCrossover');
    var lblGain = byId('lblGain');
    var sAz = byId('sliderAzimuth');
    var sEl = byId('sliderElevation');

    if (elAz) elAz.textContent = az.toFixed(1) + ' deg';
    if (elEl) elEl.textContent = el.toFixed(1) + ' deg';
    if (elItd) elItd.textContent = (itdUs > 0 ? '+' : '') + itdUs + ' us';
    if (elIld) elIld.textContent = (ildDb > 0 ? '+' : '') + ildDb.toFixed(1) + ' dB';

    if (lblAz) lblAz.textContent = Math.round(az) + ' deg';
    if (lblEl) lblEl.textContent = Math.round(el) + ' deg';
    if (lblFc) lblFc.textContent = state.crossoverHz + ' Hz';
    if (lblGain) lblGain.textContent = state.masterDb.toFixed(1) + ' dB';

    if (sAz) sAz.value = String(Math.round(az));
    if (sEl) sEl.value = String(Math.round(el));

    // Strict ACN meters: 0:W, 1:Y, 2:Z, 3:X
    var wBar = byId('acnWBar');
    var wVal = byId('acnWVal');
    if (wVal) wVal.textContent = state.acn[0].toFixed(3);
    if (wBar) wBar.style.width = (state.acn[0] * 100).toFixed(1) + '%';

    updateBipolarMeter('acnYBar', 'acnYVal', state.acn[1]);
    updateBipolarMeter('acnZBar', 'acnZVal', state.acn[2]);
    updateBipolarMeter('acnXBar', 'acnXVal', state.acn[3]);

    renderSpeakerGrid();
    drawRadar();
  }

  function setSourceAngles(azDeg, elDeg) {
    var wrappedAz = ((azDeg + 180) % 360 + 360) % 360 - 180;
    state.azimuthDeg = clamp(wrappedAz, -180, 180);
    if (typeof elDeg === 'number' && !isNaN(elDeg)) {
      state.elevationDeg = clamp(elDeg, -90, 90);
    }
    applySpatialParameters();
  }

  function handleRadarPointer(evt) {
    var canvas = byId('radarCanvas');
    if (!canvas) {
      return;
    }
    var rect = canvas.getBoundingClientRect();
    var clientX = evt.touches ? evt.touches[0].clientX : evt.clientX;
    var clientY = evt.touches ? evt.touches[0].clientY : evt.clientY;
    var dx = clientX - (rect.left + rect.width / 2);
    var dy = clientY - (rect.top + rect.height / 2);
    // Screen left (-dx) is +Y (Left = +90 deg), Screen up (-dy) is +X (Front = 0 deg)
    var azRad = Math.atan2(-dx, -dy);
    var azDeg = azRad * 180 / Math.PI;
    setSourceAngles(azDeg, state.elevationDeg);
  }

  function orbitTick(ts) {
    if (!state.autoOrbit) {
      animFrame = null;
      return;
    }
    if (!lastTime) {
      lastTime = ts;
    }
    var dt = (ts - lastTime) / 1000;
    lastTime = ts;
    var nextAz = state.azimuthDeg + (dt * 42);
    if (nextAz > 180) {
      nextAz -= 360;
    }
    setSourceAngles(nextAz, state.elevationDeg);
    animFrame = window.requestAnimationFrame(orbitTick);
  }

  // Standalone external angle-input hook for future integrations
  window.FOASpatialEngine = {
    setSourceAngles: setSourceAngles,
    fireChirp: fireBroadbandChirp,
    getState: function () {
      return {
        azimuthDeg: state.azimuthDeg,
        elevationDeg: state.elevationDeg,
        acn: state.acn.slice(),
        decoderMode: state.decoderMode,
        dirWeight: state.dirWeight
      };
    }
  };

  document.addEventListener('DOMContentLoaded', function () {
    var btnPower = byId('btnPower');
    var statusPill = byId('engineStatus');
    var modeMagls = byId('modeMagls');
    var modeHrtf = byId('modeHrtf');
    var weightMaxRe = byId('weightMaxRe');
    var weightBasic = byId('weightBasic');
    var sliderAz = byId('sliderAzimuth');
    var sliderEl = byId('sliderElevation');
    var sliderFc = byId('sliderCrossover');
    var sliderGain = byId('sliderGain');
    var btnChirp = byId('btnChirp');
    var btnLoop = byId('btnLoopChirp');
    var btnPink = byId('btnPinkNoise');
    var btnOrbit = byId('btnAutoOrbit');
    var canvas = byId('radarCanvas');

    if (btnPower) {
      btnPower.addEventListener('click', function () {
        if (!state.running) {
          if (!audio.ctx) {
            buildAudioGraph();
          }
          if (audio.ctx && audio.ctx.state === 'suspended') {
            audio.ctx.resume();
          }
          state.running = true;
          btnPower.textContent = 'Stop Audio Engine';
          btnPower.className = 'btn btn-primary running';
          if (statusPill) {
            statusPill.textContent = 'LIVE DSP';
            statusPill.className = 'status-pill status-on';
          }
          if (state.loopChirp) {
            setLoopChirp(true);
          }
          if (state.pinkNoiseOn) {
            setPinkNoise(true);
          }
        } else {
          state.running = false;
          if (loopTimer) {
            clearInterval(loopTimer);
            loopTimer = null;
          }
          if (audio.ctx && audio.ctx.state === 'running') {
            audio.ctx.suspend();
          }
          btnPower.textContent = 'Start Audio Engine';
          btnPower.className = 'btn btn-primary';
          if (statusPill) {
            statusPill.textContent = 'STANDBY';
            statusPill.className = 'status-pill status-off';
          }
        }
      });
    }

    if (modeMagls) {
      modeMagls.addEventListener('click', function () {
        state.decoderMode = 'magls';
        modeMagls.className = 'seg-btn active';
        if (modeHrtf) modeHrtf.className = 'seg-btn';
        syncDecoderRouting();
      });
    }

    if (modeHrtf) {
      modeHrtf.addEventListener('click', function () {
        state.decoderMode = 'hrtf';
        modeHrtf.className = 'seg-btn active';
        if (modeMagls) modeMagls.className = 'seg-btn';
        syncDecoderRouting();
      });
    }

    if (weightMaxRe) {
      weightMaxRe.addEventListener('click', function () {
        state.dirWeight = 1.0;
        weightMaxRe.className = 'seg-btn active';
        if (weightBasic) weightBasic.className = 'seg-btn';
        applySpatialParameters();
      });
    }

    if (weightBasic) {
      weightBasic.addEventListener('click', function () {
        state.dirWeight = SQRT3;
        weightBasic.className = 'seg-btn active';
        if (weightMaxRe) weightMaxRe.className = 'seg-btn';
        applySpatialParameters();
      });
    }

    if (sliderAz) {
      sliderAz.addEventListener('input', function () {
        setSourceAngles(parseFloat(sliderAz.value), state.elevationDeg);
      });
    }

    if (sliderEl) {
      sliderEl.addEventListener('input', function () {
        setSourceAngles(state.azimuthDeg, parseFloat(sliderEl.value));
      });
    }

    if (sliderFc) {
      sliderFc.addEventListener('input', function () {
        state.crossoverHz = parseFloat(sliderFc.value);
        applySpatialParameters();
      });
    }

    if (sliderGain) {
      sliderGain.addEventListener('input', function () {
        state.masterDb = parseFloat(sliderGain.value);
        applySpatialParameters();
      });
    }

    if (btnChirp) {
      btnChirp.addEventListener('click', function () {
        fireBroadbandChirp();
      });
    }

    if (btnLoop) {
      btnLoop.addEventListener('click', function () {
        setLoopChirp(!state.loopChirp);
      });
    }

    if (btnPink) {
      btnPink.addEventListener('click', function () {
        setPinkNoise(!state.pinkNoiseOn);
      });
    }

    if (btnOrbit) {
      btnOrbit.addEventListener('click', function () {
        state.autoOrbit = !state.autoOrbit;
        btnOrbit.textContent = 'Auto-Orbit: ' + (state.autoOrbit ? 'ON' : 'OFF');
        btnOrbit.className = 'btn btn-toggle' + (state.autoOrbit ? ' active' : '');
        if (state.autoOrbit && !animFrame) {
          lastTime = 0;
          animFrame = window.requestAnimationFrame(orbitTick);
        }
      });
    }

    if (canvas) {
      canvas.addEventListener('mousedown', function (e) {
        dragging = true;
        handleRadarPointer(e);
      });
      window.addEventListener('mousemove', function (e) {
        if (dragging) handleRadarPointer(e);
      });
      window.addEventListener('mouseup', function () {
        dragging = false;
      });
      canvas.addEventListener('touchstart', function (e) {
        dragging = true;
        handleRadarPointer(e);
        e.preventDefault();
      }, { passive: false });
      canvas.addEventListener('touchmove', function (e) {
        if (dragging) {
          handleRadarPointer(e);
          e.preventDefault();
        }
      }, { passive: false });
      window.addEventListener('touchend', function () {
        dragging = false;
      });
    }

    applySpatialParameters();
  });
})();
