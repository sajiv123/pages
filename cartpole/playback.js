/* Recorded-state playback: no physics integration or invented cart positions. */
(function (root) {
  'use strict';
  const finite = Number.isFinite;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const scale = 600 / 870;

  function runName(job) {
    const physics = job.filename === 'native-auto-demo.py' || Boolean(job.result?.physics_demo);
    const date = new Date(job.created * 1000);
    const stamp = Number.isFinite(date.getTime()) ? date.toISOString().replace('T','_').replace(/:/g,'-').replace(/\.\d{3}Z$/,'Z') : 'undated';
    return `run_${physics ? 'physics' : 'policy'}_${stamp}`;
  }
  root.PortalRunNames = {runName};

  function recording(data) {
    const samples = [];
    const hasCart = Array.isArray(data.x_mm);
    for (let i = 0; i < (data.t || []).length; i++) {
      const t = data.t[i], angle = data.angle_deg?.[i], x = hasCart ? data.x_mm[i] : null;
      if (!finite(t) || !finite(angle) || (hasCart && x !== null && !finite(x))) continue;
      // Keep original ordering. Repeated timestamps resolve to the last report.
      if (samples.length && t < samples[samples.length - 1].t) continue;
      samples.push({ t, angle, x, sourceIndex: i });
    }
    const rail = data.rail || {}, railSamples = [];
    for (let i = 0; i < (rail.t || []).length; i++) {
      if (!finite(rail.t[i]) || (railSamples.length && rail.t[i] < railSamples.at(-1).t)) continue;
      railSamples.push({t:rail.t[i],valid:rail.valid?.[i]===true,
        height:rail.height_delta_mm?.[i],tilt:rail.tilt_deg?.[i],left:rail.left_mm?.[i],right:rail.right_mm?.[i]});
    }
    return { samples, railSamples, hasCart, start: samples[0]?.t ?? 0, end: samples.at(-1)?.t ?? 0 };
  }

  function sampleAt(samples, time) {
    if (!samples.length) return null;
    let lo = 0, hi = samples.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (samples[mid].t <= time) lo = mid + 1;
      else hi = mid;
    }
    return samples[Math.max(0, lo - 1)];
  }

  function pose(sample) {
    const radians = sample.angle * Math.PI / 180;
    return { cartX: 500 + (sample.x ?? 0) * scale, tipX: 150 * Math.sin(radians), tipY: 210.5 - 150 * Math.cos(radians) };
  }
  function railAt(samples,time) {
    const sample=sampleAt(samples,time);
    return sample && sample.t<=time && time-sample.t<=.5 && sample.valid &&
      [sample.height,sample.tilt,sample.left,sample.right].every(finite) ? sample : null;
  }

  // Shared with the focused data-fidelity tests; the browser uses the same functions.
  if (typeof module !== 'undefined' && module.exports) module.exports = { recording, sampleAt, railAt, pose, runName };
  if (!root.document) return;
  const $ = id => document.getElementById(id);
  const plots = ['angle', 'position', 'velocity', 'acceleration','rail-height','rail-tilt'];
  let data = null, time = 0, playing = false, frame = 0, lastFrame = null;
  let lastCursor = -Infinity, cursorBusy = false, generation = 0;
  let cursorTime = null, cursorGeneration = -1;
  const seconds = n => n.toFixed(3) + ' s';
  const signed = n => (n > 0 ? '+' : '') + n.toFixed(2);

  function updatePlayButton() {
    const label = playing ? 'Pause' : time >= (data?.end ?? Infinity) ? 'Replay' : 'Play';
    $('replay-toggle').setAttribute('aria-label', label);
    $('replay-toggle').title = label;
    $('replay-toggle-icon').setAttribute('d', playing ? 'M6 5h4v14H6zM14 5h4v14h-4z' : 'M8 5v14l11-7z');
  }

  function stop() {
    playing = false;
    cancelAnimationFrame(frame);
    frame = 0;
    lastFrame = null;
    updatePlayButton();
  }

  function reset(message) {
    generation++;
    stop();
    data = null;
    time = 0;
    lastCursor = -Infinity;
    for (const id of ['replay-toggle', 'replay-seek']) $(id).disabled = true;
    updatePlayButton();
    for (const id of ['replay-time', 'replay-position', 'replay-angle', 'replay-sample', 'replay-duration']) $(id).textContent = '—';
    for (const id of ['replay-rail-height','replay-rail-tilt','replay-screws']) $(id).textContent='Not recorded';
    $('replay-assembly').removeAttribute('transform');
    $('replay-seek').value = 0;
    $('replay-empty').hidden = false;
    $('replay-empty').textContent = message;
    $('replay-scene').style.visibility = 'hidden';
    $('replay-status').textContent = message;
  }

  function syncPlots(force) {
    if (!data || !root.Plotly || cursorBusy) return;
    const now = performance.now();
    if (!force && now - lastCursor < 100) return;
    lastCursor = now;
    const ticket = generation;
    cursorTime = time;
    cursorGeneration = ticket;
    const cursor = { type: 'line', xref: 'x', yref: 'paper', x0: time, x1: time, y0: 0, y1: 1,
      line: { color: '#d0782f', width: 2, dash: 'dot' }, layer: 'above' };
    cursorBusy = true;
    Promise.all(plots.filter(id => $(id)?._fullLayout).map(id =>
      Plotly.relayout(id, { shapes: [cursor] })
    )).catch(() => {}).finally(() => {
      cursorBusy = false;
      // Scrubbing or changing trial can occur while Plotly is rendering.
      if (data && (cursorGeneration !== generation || (!playing && cursorTime !== time))) syncPlots(true);
    });
  }

  function render(force = false) {
    const sample = sampleAt(data.samples, time);
    if (!sample) return;
    const p = pose(sample);
    const rail=railAt(data.railSamples,time);
    $('replay-assembly').setAttribute('transform',rail ? `translate(0 ${-rail.height*scale}) rotate(${-rail.tilt} 500 230)` : '');
    $('replay-rail-height').textContent=rail ? signed(rail.height)+' mm' : 'Not recorded';
    $('replay-rail-tilt').textContent=rail ? signed(rail.tilt)+'°' : 'Not recorded';
    $('replay-screws').textContent=rail ? signed(rail.left)+' / '+signed(rail.right)+' mm' : 'Not recorded';
    $('replay-cart').setAttribute('transform', `translate(${p.cartX} 0)`);
    $('replay-pole').setAttribute('x2', p.tipX);
    $('replay-pole').setAttribute('y2', p.tipY);
    $('replay-tip').setAttribute('cx', p.tipX);
    $('replay-tip').setAttribute('cy', p.tipY);
    $('replay-time').textContent = seconds(time);
    $('replay-position').textContent = sample.x === null ? 'Not recorded' : signed(sample.x) + ' mm';
    $('replay-angle').textContent = signed(sample.angle) + '°';
    $('replay-sample').textContent = seconds(sample.t);
    $('replay-seek').value = time;
    $('replay-seek').setAttribute('aria-valuetext', seconds(time) + ' of ' + seconds(data.end));
    $('replay-scene-desc').textContent = `At ${seconds(time)}, cart ${sample.x === null ? 'position not recorded, pivot shown fixed' : signed(sample.x) + ' millimetres'}, pole ${signed(sample.angle)} degrees from its upright reference. `+
      (rail ? `Estimated rail height change ${signed(rail.height)} millimetres and tilt ${signed(rail.tilt)} degrees, positive right side up.` : 'Rail motion was not recorded or is unavailable at this time; rail shown neutral.');
    $('replay-scene-state').textContent = time >= data.end ? 'END OF RECORDING' : playing ? 'PLAYING' : 'PAUSED';
    syncPlots(force);
  }

  function tick(now) {
    if (!playing || !data) return;
    if (lastFrame !== null) time += (now - lastFrame) / 1000;
    lastFrame = now;
    if (time >= data.end) {
      time = data.end;
      stop();
      $('replay-status').textContent = 'End of recording';
      render(true);
      return;
    }
    render();
    frame = requestAnimationFrame(tick);
  }

  function load(stream) {
    reset('No usable motion samples in this recording.');
    const next = recording(stream);
    if (!next.samples.length) return;
    data = next;
    time = data.start;
    $('replay-scene').style.visibility = '';
    $('replay-empty').hidden = true;
    for (const id of ['replay-toggle', 'replay-seek']) $(id).disabled = data.end <= data.start;
    $('replay-seek').min = data.start;
    $('replay-seek').max = data.end;
    $('replay-duration').textContent = seconds(data.end - data.start) + ' recorded';
    $('replay-status').textContent = 'Ready · ' + data.samples.length.toLocaleString() + ' samples';
    render(true);
  }

  $('replay-toggle').onclick = () => {
    if (!data) return;
    if (playing) {
      stop();
      $('replay-status').textContent = 'Paused';
      render(true);
      return;
    }
    if (time >= data.end) time = data.start;
    playing = true;
    lastFrame = null;
    updatePlayButton();
    $('replay-status').textContent = 'Playing';
    render(true);
    frame = requestAnimationFrame(tick);
  };
  $('replay-seek').oninput = () => {
    if (!data) return;
    stop();
    time = clamp(Number($('replay-seek').value), data.start, data.end);
    updatePlayButton();
    $('replay-status').textContent = time >= data.end ? 'End of recording' : 'Paused';
    render(true);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && playing) {
      stop();
      $('replay-status').textContent = 'Paused while tab is hidden';
      render(true);
    }
  });
  root.TrialPlayback = { load, reset, pause() { stop(); if (data) render(true); } };
})(typeof window !== 'undefined' ? window : globalThis);
