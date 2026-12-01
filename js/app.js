/* Elevation Maximizer — UI */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const COLORS = ['#e4572e', '#2e86de', '#8e44ad', '#16a085', '#d4a017'];
  const MI = 1609.344, FT = 3.28084;

  // ------------------------------------------------------------ settings
  const defaults = { distance: 6, unit: 'mi', mode: 'run', goal: 'max', repeats: true, minLoop: 1, outback: false, layer: 'osm', start: null, view: null };
  let S = Object.assign({}, defaults);
  try { S = Object.assign(S, JSON.parse(localStorage.getItem('elevmax-settings') || '{}')); } catch (e) {}
  const save = () => { try { localStorage.setItem('elevmax-settings', JSON.stringify(S)); } catch (e) {} };

  // ------------------------------------------------------------ map
  const map = L.map('map', { zoomControl: false, attributionControl: true });
  L.control.zoom({ position: 'topright' }).addTo(map);
  map.attributionControl.setPosition('topright');
  const LAYERS = {
    osm: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }),
    topo: L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxZoom: 17, subdomains: 'abc', attribution: '© OpenStreetMap, SRTM | © OpenTopoMap (CC-BY-SA)' }),
  };
  LAYERS[S.layer in LAYERS ? S.layer : 'osm'].addTo(map);
  if (S.view) map.setView(S.view.c, S.view.z); else if (S.start) map.setView(S.start, 14); else map.setView([39.5, -98.35], 4);
  map.on('moveend', () => { S.view = { c: [map.getCenter().lat, map.getCenter().lng], z: map.getZoom() }; save(); });

  $('layerBtn').onclick = () => {
    map.removeLayer(LAYERS[S.layer]);
    S.layer = S.layer === 'osm' ? 'topo' : 'osm';
    LAYERS[S.layer].addTo(map); save();
    toast(S.layer === 'topo' ? 'Topographic map (contours)' : 'Street map');
  };

  const startIcon = L.divIcon({ className: '', html: '<div class="start-pin"></div>', iconSize: [22, 22], iconAnchor: [11, 11] });
  let startMarker = null;
  function setStart(lat, lon, pan) {
    S.start = [lat, lon]; save();
    if (!startMarker) {
      startMarker = L.marker(S.start, { icon: startIcon, draggable: true, zIndexOffset: 1000 }).addTo(map);
      startMarker.on('dragend', () => { const p = startMarker.getLatLng(); setStart(p.lat, p.lng, false); });
    } else startMarker.setLatLng(S.start);
    if (pan) map.setView(S.start, Math.max(map.getZoom(), 14));
    $('startHint').textContent = `Start set (${lat.toFixed(4)}, ${lon.toFixed(4)}). Tap the map or drag the pin to move it.`;
    $('startHint').classList.add('ok');
  }
  if (S.start) setStart(S.start[0], S.start[1], false);
  map.on('click', (e) => { if (busy) return; setStart(e.latlng.lat, e.latlng.lng, false); });

  // ------------------------------------------------------------ location + search
  $('locBtn').onclick = () => {
    if (!navigator.geolocation) return toast('Location is not available in this browser');
    $('locBtn').classList.add('busy');
    navigator.geolocation.getCurrentPosition((p) => {
      $('locBtn').classList.remove('busy');
      setStart(p.coords.latitude, p.coords.longitude, true);
    }, (err) => {
      $('locBtn').classList.remove('busy');
      toast('Could not get your location' + (err && err.code === 1 ? ' (permission denied)' : ''));
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  };

  $('searchForm').onsubmit = async (e) => {
    e.preventDefault();
    const q = $('search').value.trim();
    const ul = $('searchResults');
    if (!q) { ul.hidden = true; return; }
    $('search').blur();
    try {
      const c = map.getCenter();
      const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=${encodeURIComponent(q)}&viewbox=${c.lng - 1},${c.lat + 1},${c.lng + 1},${c.lat - 1}`;
      const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
      const items = await res.json();
      ul.innerHTML = '';
      if (!items.length) { ul.innerHTML = '<li>No matches</li>'; }
      for (const it of items) {
        const li = document.createElement('li');
        li.textContent = it.display_name;
        li.onclick = () => { ul.hidden = true; $('search').value = it.display_name.split(',')[0]; setStart(+it.lat, +it.lon, true); };
        ul.appendChild(li);
      }
      ul.hidden = false;
    } catch (err) { toast('Search failed — check your connection'); }
  };
  $('search').addEventListener('input', () => { if (!$('search').value) $('searchResults').hidden = true; });
  map.on('movestart', () => { $('searchResults').hidden = true; });

  // ------------------------------------------------------------ controls
  function seg(id, key, onChange) {
    const el = $(id);
    const sync = () => el.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === S[key]));
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      S[key] = b.dataset.v; sync(); save(); onChange && onChange();
    });
    sync();
  }
  seg('unitSeg', 'unit', () => { syncUnits(); if (lastResult) renderResults(); });
  seg('modeSeg', 'mode');
  seg('goalSeg', 'goal');
  function syncUnits() { $('minLoopUnit').textContent = S.unit; }
  $('distance').value = S.distance; $('minLoop').value = S.minLoop;
  $('repeats').checked = S.repeats; $('outback').checked = S.outback;
  const syncRepeat = () => $('repeatOpts').classList.toggle('off', !$('repeats').checked);
  syncRepeat(); syncUnits();
  $('distance').onchange = () => { S.distance = +$('distance').value || defaults.distance; save(); };
  $('minLoop').onchange = () => { S.minLoop = +$('minLoop').value || defaults.minLoop; save(); };
  $('repeats').onchange = () => { S.repeats = $('repeats').checked; syncRepeat(); save(); };
  $('outback').onchange = () => { S.outback = $('outback').checked; save(); };
  $('editBtn').onclick = () => showControls(true);

  function showControls(on) {
    $('controls').hidden = !on;
    $('sheet').classList.toggle('res', !on);
    $('summaryBar').hidden = on || !lastResult;
  }

  // ------------------------------------------------------------ worker
  let worker = null, reqId = 0, busy = false, lastResult = null, selected = 0;
  function getWorker() {
    if (!worker) {
      worker = new Worker('js/worker.js');
      worker.onmessage = onWorkerMessage;
      worker.onerror = (e) => { finish(); toast('Something went wrong: ' + (e.message || 'worker error')); };
    }
    return worker;
  }
  function onWorkerMessage(ev) {
    const m = ev.data;
    if (m.id !== reqId) return;
    if (m.type === 'progress') {
      $('statusMsg').textContent = m.msg;
      const f = $('barFill');
      if (m.frac == null) { f.classList.add('indef'); f.style.width = ''; }
      else { f.classList.remove('indef'); f.style.width = Math.round(m.frac * 100) + '%'; }
    } else if (m.type === 'result') {
      finish();
      lastResult = m.result; lastResult.params = lastParams; selected = 0;
      renderResults(true);
    } else if (m.type === 'error') {
      finish();
      showControls(true);
      toast(m.message, 7000);
    }
  }
  let lastParams = null;
  $('goBtn').onclick = () => {
    if (!S.start) { toast('Set a start point first: tap the map or use ◎'); return; }
    S.distance = +$('distance').value || defaults.distance;
    S.minLoop = +$('minLoop').value || defaults.minLoop;
    save();
    const u = S.unit === 'mi' ? MI : 1000;
    const distance = S.distance * u;
    if (distance < 800 || distance > 250000) { toast('Pick a distance between 0.5 mi (0.8 km) and 150 mi (250 km).'); return; }
    lastParams = {
      lat: S.start[0], lon: S.start[1], distance, mode: S.mode, objective: S.goal,
      allowRepeats: S.repeats, minLoop: Math.max(0.1, S.minLoop) * u, allowOutBack: S.repeats && S.outback,
      seed: Math.floor(Math.random() * 1e9),
    };
    busy = true; reqId++;
    $('goBtn').disabled = true;
    $('controls').hidden = true; $('summaryBar').hidden = true; $('results').hidden = true; $('status').hidden = false;
    $('statusMsg').textContent = 'Starting…'; $('barFill').classList.add('indef');
    clearRoutes();
    getWorker().postMessage({ id: reqId, params: lastParams });
  };
  $('cancelBtn').onclick = () => {
    if (worker) { worker.terminate(); worker = null; }
    reqId++; finish(); showControls(true);
  };
  function finish() { busy = false; $('goBtn').disabled = false; $('status').hidden = true; }

  // ------------------------------------------------------------ rendering
  let routeLayers = [], extraLayers = [], scrubMarker = null;
  function clearRoutes() {
    routeLayers.forEach((l) => map.removeLayer(l)); routeLayers = [];
    extraLayers.forEach((l) => map.removeLayer(l)); extraLayers = [];
    if (scrubMarker) { map.removeLayer(scrubMarker); scrubMarker = null; }
  }
  const fmtD = (m) => S.unit === 'mi' ? (m / MI).toFixed(m < 16 * MI ? 2 : 1) + ' mi' : (m / 1000).toFixed(m < 25000 ? 2 : 1) + ' km';
  const fmtDShort = (m) => S.unit === 'mi' ? (m / MI).toFixed(1) + ' mi' : (m / 1000).toFixed(1) + ' km';
  const fmtE = (m) => S.unit === 'mi' ? Math.round(m * FT).toLocaleString() + ' ft' : Math.round(m).toLocaleString() + ' m';
  const fmtRate = (m, len) => S.unit === 'mi' ? Math.round((m * FT) / (len / MI)) + ' ft/mi' : Math.round(m / (len / 1000)) + ' m/km';

  function describe(r) {
    const p = r.parts;
    const loopPart = p.find((x) => x.type === 'loop' || x.type === 'outback');
    const to = p.find((x) => x.type === 'to'), back = p.find((x) => x.type === 'back');
    if (r.kind === 'loop') return { badge: 'Loop', text: 'One big loop from the start' };
    const what = loopPart.type === 'outback' ? 'out-and-back' : 'loop';
    const rep = loopPart.times > 1 ? `${loopPart.times} × ${fmtDShort(loopPart.len)} ${what}` : `${fmtDShort(loopPart.len)} ${what}`;
    const pieces = [];
    if (to) pieces.push(`${fmtDShort(to.len)} there`);
    pieces.push(rep);
    if (back) pieces.push(`${fmtDShort(back.len)} back`);
    const badge = r.kind === 'lollipop' ? 'Lollipop' : r.kind === 'outback' ? (lastResult.params.objective === 'max' ? 'Hill repeats' : 'Out &amp; back') : 'Repeats';
    return { badge, text: pieces.join(' · ') };
  }

  function renderResults(fit) {
    const res = lastResult;
    clearRoutes();
    $('results').hidden = false;
    const p = res.params;
    $('summaryText').textContent = `${fmtDShort(p.distance)} · ${{ run: 'Run', road: 'Road bike', gravel: 'Gravel' }[p.mode]} · ${p.objective === 'max' ? 'Most climbing' : 'Flattest'}`;
    showControls(false);
    const list = $('routeList');
    list.innerHTML = '';
    if (!res.routes.length) {
      list.innerHTML = '<p class="empty">No routes found near that distance. Try a different start point, a shorter distance, or allowing repeated loops.</p>';
      return;
    }
    // draw non-selected first, selected last (on top)
    res.routes.forEach((r, i) => { if (i !== selected) drawRoute(r, i, false); });
    drawRoute(res.routes[selected], selected, true);
    res.routes.forEach((r, i) => {
      const d = describe(r);
      const card = document.createElement('div');
      card.className = 'card' + (i === selected ? ' sel' : '');
      card.style.setProperty('--c', COLORS[i % COLORS.length]);
      const st = r.stats;
      card.innerHTML =
        `<div class="top"><span class="big">${fmtD(st.len)}</span><span class="climb">↑ ${fmtE(st.up)}</span>` +
        `<span class="rate">${fmtRate(st.up, st.len)}</span><span class="badge">${d.badge}</span></div>` +
        `<div class="desc">${d.text}</div>` +
        (r.names.length ? `<div class="via">via ${r.names.slice(0, 3).map(esc).join(', ')}</div>` : '');
      card.onclick = (e) => {
        if (e.target.closest('.detail')) return;
        if (selected === i) return;
        selected = i; renderResults(false);
      };
      if (i === selected) card.appendChild(detail(r, i));
      list.appendChild(card);
    });
    fitRoute(res.routes[selected]);
    if (!fit && list.children[selected]) list.children[selected].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function fitRoute(r) {
    const sheetH = $('sheet').getBoundingClientRect().height;
    const wide = window.innerWidth >= 760;
    map.fitBounds(L.latLngBounds(r.coords), {
      paddingTopLeft: [wide ? 430 : 20, 70], paddingBottomRight: [20, wide ? 20 : sheetH + 10], maxZoom: 16,
    });
  }

  function drawRoute(r, i, sel) {
    const c = COLORS[i % COLORS.length];
    if (sel) {
      routeLayers.push(L.polyline(r.coords, { color: '#fff', weight: 9, opacity: 0.9, interactive: false }).addTo(map));
      routeLayers.push(L.polyline(r.coords, { color: c, weight: 5, opacity: 1 }).addTo(map));
      // distance markers every mile / km
      const step = S.unit === 'mi' ? MI : 1000;
      let next = step, n = 1;
      const every = r.stats.len / step > 25 ? 5 : 1;
      for (let k = 0; k < r.dists.length; k++) {
        if (r.dists[k] >= next) {
          if (n % every === 0) {
            const icon = L.divIcon({ className: '', html: `<div class="mile">${n}</div>`, iconSize: [18, 18], iconAnchor: [9, 9] });
            extraLayers.push(L.marker(r.coords[k], { icon, interactive: false, keyboard: false }).addTo(map));
          }
          n++; next += step;
        }
      }
    } else {
      const pl = L.polyline(r.coords, { color: c, weight: 4, opacity: 0.45 }).addTo(map);
      pl.on('click', (e) => { L.DomEvent.stopPropagation(e); selected = i; renderResults(false); });
      routeLayers.push(pl);
    }
  }

  function detail(r, i) {
    const box = document.createElement('div');
    box.className = 'detail';
    const st = r.stats;
    box.innerHTML =
      `<div class="profile"></div>` +
      `<div class="stats"><div><b>${fmtE(st.up)}</b>climb</div><div><b>${fmtE(st.dn)}</b>descent</div>` +
      `<div><b>${Math.round(st.maxGrade * 100)}%</b>max grade</div><div><b>${fmtE(st.maxZ - st.minZ)}</b>range</div></div>` +
      `<div class="actions"><button type="button" data-a="gpx">Export GPX</button><button type="button" data-a="fit">Zoom to route</button></div>`;
    drawProfile(box.querySelector('.profile'), r, COLORS[i % COLORS.length]);
    box.querySelector('[data-a=gpx]').onclick = () => exportGPX(r, i);
    box.querySelector('[data-a=fit]').onclick = () => fitRoute(r);
    return box;
  }

  function drawProfile(el, r, color) {
    const W = 600, H = 110;
    const d = r.dists, z = r.elev, L0 = d[d.length - 1] || 1;
    let zmin = Infinity, zmax = -Infinity;
    for (const v of z) { if (v < zmin) zmin = v; if (v > zmax) zmax = v; }
    const pad = Math.max(5, (zmax - zmin) * 0.12);
    const lo = zmin - pad, hi = zmax + pad;
    const X = (v) => (v / L0) * W, Y = (v) => H - ((v - lo) / (hi - lo)) * H;
    const stride = Math.max(1, Math.floor(d.length / 600));
    let path = `M0,${H}`;
    for (let k = 0; k < d.length; k += stride) path += `L${X(d[k]).toFixed(1)},${Y(z[k]).toFixed(1)}`;
    path += `L${X(d[d.length - 1]).toFixed(1)},${Y(z[z.length - 1]).toFixed(1)}L${W},${H}Z`;
    // part boundaries (approach / each lap / return)
    let marks = '', acc = 0;
    for (const p of r.parts) {
      const times = p.times || 1;
      for (let t = 0; t < times; t++) { acc += p.len; if (acc < L0 * 0.995) marks += `<line x1="${X(acc)}" x2="${X(acc)}" y1="0" y2="${H}" stroke="#9aa69e" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>`; }
    }
    el.innerHTML =
      `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">` +
      `<path d="${path}" fill="${color}" fill-opacity=".25" stroke="${color}" stroke-width="2" vector-effect="non-scaling-stroke"/>${marks}` +
      `<line class="cursor" x1="-10" x2="-10" y1="0" y2="${H}" stroke="#18221c" stroke-width="1" vector-effect="non-scaling-stroke"/></svg>` +
      `<span class="ylab" style="top:0">${fmtE(zmax)}</span><span class="ylab" style="bottom:0">${fmtE(zmin)}</span>` +
      `<span class="readout" hidden></span>`;
    const cursor = el.querySelector('.cursor'), readout = el.querySelector('.readout');
    const move = (ev) => {
      const rect = el.getBoundingClientRect();
      const fx = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
      const target = fx * L0;
      let lo2 = 0, hi2 = d.length - 1;
      while (lo2 < hi2) { const mid = (lo2 + hi2) >> 1; if (d[mid] < target) lo2 = mid + 1; else hi2 = mid; }
      const k = lo2;
      cursor.setAttribute('x1', X(d[k])); cursor.setAttribute('x2', X(d[k]));
      readout.hidden = false;
      readout.textContent = `${fmtDShort(d[k])} · ${fmtE(z[k])}`;
      const ll = r.coords[k];
      if (!scrubMarker) scrubMarker = L.marker(ll, { icon: L.divIcon({ className: '', html: '<div class="scrub-dot"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }), interactive: false }).addTo(map);
      else scrubMarker.setLatLng(ll);
    };
    el.addEventListener('pointerdown', (e) => { el.setPointerCapture(e.pointerId); move(e); });
    el.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse' || el.hasPointerCapture(e.pointerId)) move(e); });
  }

  function exportGPX(r, i) {
    const p = lastResult.params;
    const name = `${p.objective === 'max' ? 'Hilly' : 'Flat'} ${fmtDShort(r.stats.len)} ${{ run: 'run', road: 'ride', gravel: 'ride' }[p.mode]} (${i + 1})`;
    let pts = '';
    for (let k = 0; k < r.coords.length; k++) {
      pts += `<trkpt lat="${r.coords[k][0].toFixed(6)}" lon="${r.coords[k][1].toFixed(6)}"><ele>${r.elev[k].toFixed(1)}</ele></trkpt>\n`;
    }
    const gpx = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Elevation Maximizer" xmlns="http://www.topografix.com/GPX/1/1">\n<metadata><name>${esc(name)}</name></metadata>\n<trk><name>${esc(name)}</name><type>${p.mode === 'run' ? 'running' : 'cycling'}</type><trkseg>\n${pts}</trkseg></trk>\n</gpx>\n`;
    const fname = name.replace(/[^\w.-]+/g, '_') + '.gpx';
    const file = new File([gpx], fname, { type: 'application/gpx+xml' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], title: name }).catch(() => {});
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file); a.download = fname;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }
  }

  // ------------------------------------------------------------ misc
  function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  let toastTimer = null;
  function toast(msg, ms) {
    const t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms || 3500);
  }

  // tap the grabber to collapse/expand the sheet
  $('grabber').onclick = () => { const s = $('sheet'); s.style.maxHeight = s.style.maxHeight ? '' : '96px'; };

  // install hint on iOS Safari (not standalone)
  const standalone = window.navigator.standalone || window.matchMedia('(display-mode: standalone)').matches;
  if (/iP(hone|ad|od)/.test(navigator.userAgent) && !standalone && !localStorage.getItem('elevmax-hinted')) {
    setTimeout(() => toast('Tip: tap Share → “Add to Home Screen” to use this like an app.', 6000), 1500);
    try { localStorage.setItem('elevmax-hinted', '1'); } catch (e) {}
  }

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
