/*
 * Elevation Maximizer — routing engine.
 *
 * Runs in a Web Worker (and in Node for testing). No UI code here.
 *  1. Fetch the walk/bike network around the start point from OpenStreetMap (Overpass API).
 *  2. Fetch terrain tiles (AWS Terrain Tiles, Terrarium encoding) and decode them to elevations.
 *  3. Build a routable graph whose edges carry length, climb and descent.
 *  4. Generate many candidate routes (single loops, lollipops, repeated loops, out-and-back
 *     repeats), then rank them by total elevation change and closeness to the target distance.
 */
(function (root) {
  'use strict';

  const R_EARTH = 6371008.8;
  const DEG = Math.PI / 180;
  const SAMPLE_STEP = 20; // metres between elevation samples along edges

  // ---------------------------------------------------------------- geometry
  function dist(lat1, lon1, lat2, lon2) {
    const x = (lon2 - lon1) * DEG * Math.cos(((lat1 + lat2) / 2) * DEG);
    const y = (lat2 - lat1) * DEG;
    return Math.sqrt(x * x + y * y) * R_EARTH;
  }
  function destPoint(lat, lon, bearingDeg, d) {
    const b = bearingDeg * DEG;
    const dLat = (d * Math.cos(b)) / R_EARTH;
    const dLon = (d * Math.sin(b)) / (R_EARTH * Math.cos(lat * DEG));
    return [lat + dLat / DEG, lon + dLon / DEG];
  }

  // ------------------------------------------------------------ random (seeded)
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ------------------------------------------------------------ activity rules
  const PAVED = /^(asphalt|paved|concrete|concrete:plates|concrete:lanes|paving_stones|chipseal|metal|wood|sett)$/;
  const UNPAVED = /^(unpaved|gravel|fine_gravel|compacted|dirt|earth|ground|grass|sand|mud|pebblestone|rock|woodchips|grass_paver|stone)$/;
  const YES = /^(yes|designated|permissive|destination)$/;

  const HIGHWAYS = {
    run: 'primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|service|pedestrian|footway|path|track|cycleway|bridleway',
    road: 'primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|service|cycleway|path|footway|track|pedestrian',
    gravel: 'primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|service|cycleway|path|footway|track|bridleway|pedestrian',
  };

  // Returns null if the way can't be used, else {mult, oneway}
  function wayRule(t, mode) {
    const hw = t.highway;
    if (!hw) return null;
    if (t.area === 'yes') return null;
    const base = hw.replace('_link', '');
    if (/^(driveway|parking_aisle|drive-through)$/.test(t.service || '')) return null;
    const surf = t.surface || '';

    if (mode === 'run') {
      if (t.foot === 'no' || t.foot === 'private') return null;
      if (/^(private|no)$/.test(t.access || '') && !YES.test(t.foot || '')) return null;
      const m = { primary: 1.5, secondary: 1.25, tertiary: 1.1, service: 1.1, bridleway: 1.1,
        pedestrian: 0.95, footway: 0.95, path: 0.95, cycleway: 0.95 }[base] || 1.0;
      return { mult: m, oneway: 0 };
    }

    // cycling
    if (t.bicycle === 'no' || t.bicycle === 'private' || t.bicycle === 'use_sidepath') return null;
    if (/^(private|no)$/.test(t.access || '') && !YES.test(t.bicycle || '')) return null;
    const bikeOk = YES.test(t.bicycle || '');
    let mult;
    if (mode === 'road') {
      if (UNPAVED.test(surf)) return null;
      if (base === 'footway' || base === 'pedestrian') { if (!bikeOk) return null; mult = 1.15; }
      else if (base === 'path') { if (!bikeOk && !PAVED.test(surf)) return null; mult = 1.0; }
      else if (base === 'track') { if (!PAVED.test(surf)) return null; mult = 1.05; }
      else if (base === 'service') return null;
      else mult = { primary: 1.4, secondary: 1.15, living_street: 1.1, cycleway: 0.9 }[base] || 1.0;
    } else { // gravel / MTB
      if (base === 'footway' || base === 'pedestrian') { if (!bikeOk) return null; mult = 1.1; }
      else if (base === 'service') return null;
      else mult = { primary: 1.6, secondary: 1.3, tertiary: 1.1, service: 1.15, track: 0.9, path: 0.95, bridleway: 1.1, cycleway: 0.95 }[base] || 1.0;
    }
    let oneway = 0;
    const ow = t.oneway || '';
    if (ow === 'yes' || ow === '1' || ow === 'true' || t.junction === 'roundabout') oneway = 1;
    else if (ow === '-1' || ow === 'reverse') oneway = -1;
    if (t['oneway:bicycle'] === 'no' || /opposite/.test(t.cycleway || '')) oneway = 0;
    return { mult, oneway };
  }

  // ------------------------------------------------------------- data fetching
  const OVERPASS = [
    'https://overpass-api.de/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
  ];

  function overpassQuery(lat, lon, radius, mode) {
    const around = `(around:${Math.round(radius)},${lat.toFixed(6)},${lon.toFixed(6)})`;
    const a = '.a'; // filter the single spatial selection below instead of repeating the radius search
    const noArea = '["area"!="yes"]';
    const noSvc = '["service"!~"^(driveway|parking_aisle|drive-through)$"]';
    let parts;
    if (mode === 'run') {
      parts = [`way${a}${noArea}${noSvc}["foot"!~"^(no|private)$"]["footway"!~"^(sidewalk|crossing)$"];`];
    } else {
      const roads = 'primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|cycleway';
      const bk = '["bicycle"!~"^(no|private|use_sidepath)$"]';
      parts = [
        `way${a}["highway"~"^(${roads})$"]${noArea}${bk};`,
        `way${a}["highway"~"^(path|footway|track|pedestrian|bridleway)$"]${noArea}["bicycle"~"^(yes|designated|permissive)$"];`,
      ];
      if (mode === 'road') parts.push(`way${a}["highway"~"^(path|track)$"]${noArea}${bk}["surface"~"^(asphalt|paved|concrete)$"];`);
      else parts.push(`way${a}["highway"~"^(path|track|bridleway)$"]${noArea}${bk};`);
    }
    const hw = HIGHWAYS[mode];
    return `[out:json][timeout:150][maxsize:1073741824];way["highway"~"^(${hw})$"]${around}->.a;(${parts.join('')});out body qt;>;out skel qt;`;
  }

  async function fetchWithTimeout(url, opts, ms) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    try { return await fetch(url, Object.assign({}, opts, { signal: ctl.signal })); }
    finally { clearTimeout(timer); }
  }

  async function fetchOSM(lat, lon, radius, mode, progress) {
    const q = overpassQuery(lat, lon, radius, mode);
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      for (let i = 0; i < OVERPASS.length; i++) {
        const url = OVERPASS[i];
        const host = url.split('/')[2];
        progress && progress(`Downloading map data from ${host}…`);
        try {
          const res = await fetchWithTimeout(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: 'data=' + encodeURIComponent(q),
          }, 60000);
          if (!res.ok) { lastErr = new Error(`${host}: HTTP ${res.status}`); continue; }
          const text = await res.text();
          if (text[0] !== '{') { lastErr = new Error(`${host}: unexpected response`); continue; }
          const json = JSON.parse(text);
          if (json.remark && /runtime error|out of memory/i.test(json.remark)) { lastErr = new Error(json.remark); continue; }
          return json;
        } catch (e) { lastErr = e; }
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error('Could not download map data (' + (lastErr ? lastErr.message : 'unknown') + '). The free OpenStreetMap servers may be busy; try again in a minute.');
  }

  // Cached OSM download (Cache Storage, when available). Reuses a cached area that covers the request.
  async function getOSM(lat, lon, radius, mode, progress) {
    const hasCache = typeof caches !== 'undefined';
    const idxKey = 'https://elevmax.local/osm-index';
    let index = [];
    let cache = null;
    if (hasCache) {
      try {
        cache = await caches.open('elevmax-osm-v1');
        const r = await cache.match(idxKey);
        if (r) index = await r.json();
      } catch (e) { cache = null; }
    }
    const now = Date.now();
    const MAX_AGE = 30 * 864e5;
    index = index.filter((e) => now - e.time < MAX_AGE);
    if (cache) {
      const hit = index.find((e) => e.mode === mode && dist(lat, lon, e.lat, e.lon) + radius <= e.radius);
      if (hit) {
        const r = await cache.match(hit.key);
        if (r) { progress && progress('Using cached map data…'); return { osm: await r.json(), key: hit.key, center: [hit.lat, hit.lon], radius: hit.radius }; }
      }
    }
    const osm = await fetchOSM(lat, lon, radius, mode, progress);
    const key = `https://elevmax.local/osm/${mode}/${lat.toFixed(5)}/${lon.toFixed(5)}/${Math.round(radius)}`;
    if (cache) {
      try {
        await cache.put(key, new Response(JSON.stringify(osm), { headers: { 'Content-Type': 'application/json' } }));
        index = index.filter((e) => e.key !== key);
        index.push({ key, lat, lon, radius, mode, time: now });
        // keep the cache small
        while (index.length > 12) { const old = index.shift(); await cache.delete(old.key); }
        await cache.put(idxKey, new Response(JSON.stringify(index)));
      } catch (e) { /* storage full: ignore */ }
    }
    return { osm, key, center: [lat, lon], radius };
  }

  // ---- terrain tiles (Terrarium PNG: elev = R*256 + G + B/256 - 32768)
  const TERRAIN_URL = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;

  async function inflate(bytes) {
    if (typeof DecompressionStream !== 'undefined') {
      const ds = new DecompressionStream('deflate');
      const stream = new Blob([bytes]).stream().pipeThrough(ds);
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    if (typeof require === 'function') return new Uint8Array(require('zlib').inflateSync(bytes));
    throw new Error('This browser cannot decode elevation tiles (needs DecompressionStream; update iOS).');
  }

  // Minimal PNG decoder (8-bit RGB/RGBA/palette, non-interlaced) — avoids canvas colour management.
  async function decodeTerrarium(buf) {
    const d = new Uint8Array(buf);
    const dv = new DataView(buf);
    let p = 8, w = 0, h = 0, ct = 0, depth = 0, interlace = 0, plte = null;
    const idat = [];
    while (p < d.length) {
      const len = dv.getUint32(p); const type = String.fromCharCode(d[p + 4], d[p + 5], d[p + 6], d[p + 7]);
      const s = p + 8;
      if (type === 'IHDR') { w = dv.getUint32(s); h = dv.getUint32(s + 4); depth = d[s + 8]; ct = d[s + 9]; interlace = d[s + 12]; }
      else if (type === 'PLTE') plte = d.subarray(s, s + len);
      else if (type === 'IDAT') idat.push(d.subarray(s, s + len));
      else if (type === 'IEND') break;
      p = s + len + 4;
    }
    if (depth !== 8 || interlace) throw new Error('unsupported PNG');
    const bpp = ct === 2 ? 3 : ct === 6 ? 4 : ct === 3 ? 1 : 0;
    if (!bpp) throw new Error('unsupported PNG colour type ' + ct);
    let total = 0; idat.forEach((c) => (total += c.length));
    const comp = new Uint8Array(total); let o = 0; idat.forEach((c) => { comp.set(c, o); o += c.length; });
    const raw = await inflate(comp);
    const stride = w * bpp;
    const out = new Uint8Array(w * h * bpp);
    for (let y = 0; y < h; y++) {
      const ft = raw[y * (stride + 1)];
      const src = y * (stride + 1) + 1, dst = y * stride, prev = dst - stride;
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? out[dst + x - bpp] : 0;
        const b = y > 0 ? out[prev + x] : 0;
        const c = x >= bpp && y > 0 ? out[prev + x - bpp] : 0;
        let v = raw[src + x];
        if (ft === 1) v += a; else if (ft === 2) v += b; else if (ft === 3) v += (a + b) >> 1;
        else if (ft === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
        out[dst + x] = v & 255;
      }
    }
    const elev = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) {
      let r, g, b;
      if (ct === 3) { const k = out[i] * 3; r = plte[k]; g = plte[k + 1]; b = plte[k + 2]; }
      else { r = out[i * bpp]; g = out[i * bpp + 1]; b = out[i * bpp + 2]; }
      elev[i] = r * 256 + g + b / 256 - 32768;
    }
    return elev;
  }

  function lonToX(lon, n) { return ((lon + 180) / 360) * n; }
  function latToY(lat, n) { const s = Math.sin(lat * DEG); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n; }

  function chooseZoom(lat, radius) {
    for (let z = 14; z >= 10; z--) {
      const tileM = (40075016 * Math.cos(lat * DEG)) / (1 << z);
      const nt = Math.ceil((2 * radius) / tileM) + 1;
      if (nt * nt <= 64) return z;
    }
    return 10;
  }

  async function getTerrain(lat, lon, radius, progress) {
    const z = chooseZoom(lat, radius);
    const n = 1 << z;
    const [la1] = destPoint(lat, lon, 0, radius * 1.05), [la2] = destPoint(lat, lon, 180, radius * 1.05);
    const [, lo1] = destPoint(lat, lon, 270, radius * 1.05), [, lo2] = destPoint(lat, lon, 90, radius * 1.05);
    const x0 = Math.floor(lonToX(lo1, n)), x1 = Math.floor(lonToX(lo2, n));
    const y0 = Math.floor(latToY(la1, n)), y1 = Math.floor(latToY(la2, n));
    const jobs = [];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) jobs.push([x, y]);
    const tiles = new Map();
    let done = 0, failed = 0;
    async function worker() {
      while (jobs.length) {
        const [x, y] = jobs.shift();
        for (let tries = 0; tries < 3; tries++) {
          try {
            const res = await fetchWithTimeout(TERRAIN_URL(z, x, y), {}, 30000);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            tiles.set(x * 100000 + y, await decodeTerrarium(await res.arrayBuffer()));
            break;
          } catch (e) { if (tries === 2) failed++; }
        }
        done++;
        progress && progress(`Downloading elevation tiles (${done}/${done + jobs.length})…`);
      }
    }
    await Promise.all(Array.from({ length: 8 }, worker));
    if (tiles.size === 0) throw new Error('Could not download elevation data.');
    return { z, tiles, failed };
  }

  function makeElevation(terrain) {
    const { z, tiles } = terrain;
    const n = 256 * (1 << z);
    let lastKey = -1, lastTile = null;
    function px(ix, iy) {
      const key = (ix >> 8) * 100000 + (iy >> 8);
      if (key !== lastKey) { lastKey = key; lastTile = tiles.get(key) || null; }
      return lastTile ? lastTile[(iy & 255) * 256 + (ix & 255)] : NaN;
    }
    return function (lat, lon) {
      const x = lonToX(lon, n) - 0.5, y = latToY(lat, n) - 0.5;
      const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
      const a = px(ix, iy), b = px(ix + 1, iy), c = px(ix, iy + 1), d = px(ix + 1, iy + 1);
      if (a === a && b === b && c === c && d === d) return a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy;
      const v = [a, b, c, d].filter((q) => q === q);
      return v.length ? v.reduce((s, q) => s + q, 0) / v.length : NaN;
    };
  }

  // ------------------------------------------------------------------ graph
  function buildGraph(osm, elev, mode) {
    const nodeIndex = new Map();
    const nLat = [], nLon = [];
    const ways = [];
    for (const el of osm.elements) {
      if (el.type === 'node') { nodeIndex.set(el.id, nLat.length); nLat.push(el.lat); nLon.push(el.lon); }
    }
    for (const el of osm.elements) {
      if (el.type !== 'way' || !el.tags || !el.nodes) continue;
      const rule = wayRule(el.tags, mode);
      if (!rule) continue;
      const refs = [];
      for (const id of el.nodes) { const i = nodeIndex.get(id); if (i !== undefined) refs.push(i); }
      if (refs.length < 2) continue;
      const flat = (el.tags.bridge && el.tags.bridge !== 'no') || (el.tags.tunnel && el.tags.tunnel !== 'no');
      ways.push({ refs, rule, flat, name: el.tags.name || el.tags.ref || '' });
    }
    const use = new Int32Array(nLat.length);
    for (const w of ways) {
      for (const r of w.refs) use[r]++;
      use[w.refs[0]] += 2; use[w.refs[w.refs.length - 1]] += 2;
    }
    const vid = new Int32Array(nLat.length).fill(-1);
    const vLat = [], vLon = [];
    for (let i = 0; i < use.length; i++) if (use[i] >= 2) { vid[i] = vLat.length; vLat.push(nLat[i]); vLon.push(nLon[i]); }

    const eA = [], eB = [], eLen = [], eUp = [], eDn = [], eMult = [], eDirs = [], eS0 = [], eS1 = [], eName = [];
    const sLat = [], sLon = [], sZ = [];

    function addEdge(nodes, w) {
      // densify
      const s0 = sLat.length;
      let len = 0;
      const cum = [0];
      sLat.push(nLat[nodes[0]]); sLon.push(nLon[nodes[0]]);
      for (let k = 1; k < nodes.length; k++) {
        const la1 = nLat[nodes[k - 1]], lo1 = nLon[nodes[k - 1]], la2 = nLat[nodes[k]], lo2 = nLon[nodes[k]];
        const d = dist(la1, lo1, la2, lo2);
        const steps = Math.max(1, Math.ceil(d / SAMPLE_STEP));
        for (let s = 1; s <= steps; s++) {
          const f = s / steps;
          sLat.push(la1 + (la2 - la1) * f); sLon.push(lo1 + (lo2 - lo1) * f);
          cum.push(len + d * f);
        }
        len += d;
      }
      const s1 = sLat.length;
      if (len < 0.5) { sLat.length = s0; sLon.length = s0; return; }
      const zs = new Array(s1 - s0);
      for (let i = s0; i < s1; i++) zs[i - s0] = elev(sLat[i], sLon[i]);
      // fill gaps
      let lastGood = NaN;
      for (let i = 0; i < zs.length; i++) { if (zs[i] === zs[i]) lastGood = zs[i]; else zs[i] = lastGood; }
      for (let i = zs.length - 1; i >= 0; i--) { if (zs[i] === zs[i]) lastGood = zs[i]; else zs[i] = lastGood === lastGood ? lastGood : 0; }
      if (w.flat) { // bridges/tunnels: interpolate between ends instead of following the ground
        const za = zs[0], zb = zs[zs.length - 1];
        for (let i = 0; i < zs.length; i++) zs[i] = za + (zb - za) * (cum[i] / len);
      }
      let up = 0, dn = 0;
      for (let i = 1; i < zs.length; i++) { const dz = zs[i] - zs[i - 1]; if (dz > 0) up += dz; else dn -= dz; }
      for (const z of zs) sZ.push(z);
      eA.push(vid[nodes[0]]); eB.push(vid[nodes[nodes.length - 1]]);
      eLen.push(len); eUp.push(up); eDn.push(dn); eMult.push(w.rule.mult);
      eDirs.push(w.rule.oneway === 1 ? 1 : w.rule.oneway === -1 ? 2 : 3);
      eS0.push(s0); eS1.push(s1); eName.push(w.name);
    }

    for (const w of ways) {
      let seg = [w.refs[0]];
      for (let k = 1; k < w.refs.length; k++) {
        const r = w.refs[k];
        seg.push(r);
        if (vid[r] >= 0) { if (seg.length >= 2) addEdge(seg, w); seg = [r]; }
      }
    }

    const V = vLat.length, E = eA.length;
    const g = {
      mode, V, E,
      vLat: Float64Array.from(vLat), vLon: Float64Array.from(vLon), vZ: new Float32Array(V),
      eA: Int32Array.from(eA), eB: Int32Array.from(eB), eLen: Float64Array.from(eLen),
      eUp: Float32Array.from(eUp), eDn: Float32Array.from(eDn), eMult: Float32Array.from(eMult),
      eDirs: Uint8Array.from(eDirs), eS0: Int32Array.from(eS0), eS1: Int32Array.from(eS1), eName,
      sLat: Float64Array.from(sLat), sLon: Float64Array.from(sLon), sZ: Float32Array.from(sZ),
    };
    for (let e = 0; e < E; e++) { g.vZ[g.eA[e]] = g.sZ[g.eS0[e]]; g.vZ[g.eB[e]] = g.sZ[g.eS1[e] - 1]; }

    // adjacency (CSR): outgoing (edge, dir) where dir 0 = A->B, 1 = B->A
    const deg = new Int32Array(V + 1), udeg = new Int32Array(V);
    for (let e = 0; e < E; e++) {
      if (g.eDirs[e] & 1) deg[g.eA[e]]++;
      if (g.eDirs[e] & 2) deg[g.eB[e]]++;
      udeg[g.eA[e]]++; udeg[g.eB[e]]++;
    }
    const off = new Int32Array(V + 1);
    for (let v = 0; v < V; v++) off[v + 1] = off[v] + deg[v];
    const adjE = new Int32Array(off[V]), adjD = new Uint8Array(off[V]);
    const fill = off.slice(0, V);
    for (let e = 0; e < E; e++) {
      if (g.eDirs[e] & 1) { adjE[fill[g.eA[e]]] = e; adjD[fill[g.eA[e]]++] = 0; }
      if (g.eDirs[e] & 2) { adjE[fill[g.eB[e]]] = e; adjD[fill[g.eB[e]]++] = 1; }
    }
    g.off = off; g.adjE = adjE; g.adjD = adjD; g.udeg = udeg;

    // undirected connected components
    const uoff = new Int32Array(V + 1);
    for (let v = 0; v < V; v++) uoff[v + 1] = uoff[v] + udeg[v];
    const uadj = new Int32Array(uoff[V]); const uf = uoff.slice(0, V);
    for (let e = 0; e < E; e++) { uadj[uf[g.eA[e]]++] = g.eB[e]; uadj[uf[g.eB[e]]++] = g.eA[e]; }
    const comp = new Int32Array(V).fill(-1); const compSize = [];
    const stack = new Int32Array(V);
    for (let v = 0; v < V; v++) {
      if (comp[v] >= 0) continue;
      const c = compSize.length; let sp = 0, size = 0; stack[sp++] = v; comp[v] = c;
      while (sp) { const u = stack[--sp]; size++; for (let k = uoff[u]; k < uoff[u + 1]; k++) { const w = uadj[k]; if (comp[w] < 0) { comp[w] = c; stack[sp++] = w; } } }
      compSize.push(size);
    }
    g.comp = comp; g.compSize = compSize;

    // spatial grid of vertices
    const CELL = 150;
    const lat0 = vLat.length ? vLat[0] : 0;
    g.grid = { cell: CELL, mLat: (R_EARTH * DEG), mLon: R_EARTH * DEG * Math.cos(lat0 * DEG), map: new Map() };
    for (let v = 0; v < V; v++) {
      const k = gridKey(g, g.vLat[v], g.vLon[v]);
      let arr = g.grid.map.get(k); if (!arr) g.grid.map.set(k, (arr = [])); arr.push(v);
    }
    return g;
  }

  function gridCoords(g, lat, lon) { return [Math.floor((lat * g.grid.mLat) / g.grid.cell), Math.floor((lon * g.grid.mLon) / g.grid.cell)]; }
  function gridKey(g, lat, lon) { const [i, j] = gridCoords(g, lat, lon); return i * 1e6 + j; }
  function verticesNear(g, lat, lon, radius) {
    const [ci, cj] = gridCoords(g, lat, lon);
    const r = Math.ceil(radius / g.grid.cell);
    const out = [];
    for (let i = ci - r; i <= ci + r; i++) for (let j = cj - r; j <= cj + r; j++) {
      const arr = g.grid.map.get(i * 1e6 + j);
      if (arr) for (const v of arr) if (dist(lat, lon, g.vLat[v], g.vLon[v]) <= radius) out.push(v);
    }
    return out;
  }

  function snapStart(g, lat, lon) {
    const biggest = Math.max.apply(null, g.compSize);
    for (let r = 100; r <= 3200; r *= 2) {
      let best = -1, bd = Infinity;
      for (const v of verticesNear(g, lat, lon, r)) {
        if (g.compSize[g.comp[v]] < Math.min(500, biggest * 0.2)) continue;
        if (g.udeg[v] < 1) continue;
        const d = dist(lat, lon, g.vLat[v], g.vLon[v]);
        if (d < bd) { bd = d; best = v; }
      }
      if (best >= 0) return best;
    }
    return -1;
  }

  // ------------------------------------------------------------------ costs
  function edgeGrade(g, e) { return Math.min(25, ((g.eUp[e] + g.eDn[e]) / Math.max(g.eLen[e], 1)) * 100); }

  function makeCost(g, objective, strength) {
    const c = new Float64Array(g.E);
    let minRatio = Infinity;
    for (let e = 0; e < g.E; e++) {
      const gr = edgeGrade(g, e);
      const base = g.eLen[e] * g.eMult[e];
      let w;
      if (objective === 'max') w = base / (1 + strength * gr);
      else w = base * Math.pow(1 + strength * gr, 2);
      c[e] = Math.max(w, 0.01);
      const ratio = c[e] / Math.max(g.eLen[e], 0.5);
      if (ratio < minRatio) minRatio = ratio;
    }
    return { c, hf: Math.min(minRatio, 1) * 0.98, objective, strength };
  }

  // -------------------------------------------------------- shortest paths
  function Searcher(g) {
    const V = g.V;
    this.g = g;
    this.dist = new Float64Array(V);
    this.prevE = new Int32Array(V);
    this.prevD = new Uint8Array(V);
    this.stamp = new Int32Array(V);
    this.closed = new Int32Array(V);
    this.gen = 0;
    this.heapK = new Float64Array(1024); this.heapV = new Int32Array(1024); this.hn = 0;
    this.pen = new Float32Array(g.E).fill(1);
    this.lenTo = new Float64Array(V);
    this.gainTo = new Float64Array(V);
  }
  Searcher.prototype.push = function (k, v) {
    if (this.hn >= this.heapK.length) {
      const nk = new Float64Array(this.heapK.length * 2); nk.set(this.heapK); this.heapK = nk;
      const nv = new Int32Array(this.heapV.length * 2); nv.set(this.heapV); this.heapV = nv;
    }
    const K = this.heapK, Vv = this.heapV;
    let i = this.hn++;
    while (i > 0) { const p = (i - 1) >> 1; if (K[p] <= k) break; K[i] = K[p]; Vv[i] = Vv[p]; i = p; }
    K[i] = k; Vv[i] = v;
  };
  Searcher.prototype.pop = function () {
    const K = this.heapK, Vv = this.heapV;
    const top = Vv[0];
    const n = --this.hn;
    if (n > 0) {
      const k = K[n], v = Vv[n];
      let i = 0;
      for (;;) {
        let c = 2 * i + 1; if (c >= n) break;
        if (c + 1 < n && K[c + 1] < K[c]) c++;
        if (K[c] >= k) break;
        K[i] = K[c]; Vv[i] = Vv[c]; i = c;
      }
      K[i] = k; Vv[i] = v;
    }
    return top;
  };

  // A* from src to dst. Returns {steps:[[e,d],...], len} or null.
  Searcher.prototype.path = function (cost, src, dst, maxCost) {
    const g = this.g, C = cost.c, pen = this.pen, hf = cost.hf;
    if (src === dst) return { steps: [], len: 0 };
    const gen = ++this.gen;
    const tLat = g.vLat[dst], tLon = g.vLon[dst];
    this.hn = 0;
    this.dist[src] = 0; this.stamp[src] = gen; this.prevE[src] = -1;
    this.push(dist(g.vLat[src], g.vLon[src], tLat, tLon) * hf, src);
    let found = false, pops = 0;
    while (this.hn) {
      const u = this.pop();
      if (this.closed[u] === gen) continue;
      this.closed[u] = gen;
      if (u === dst) { found = true; break; }
      if (++pops > 400000) break;
      const du = this.dist[u];
      if (maxCost && du > maxCost) break;
      for (let k = g.off[u]; k < g.off[u + 1]; k++) {
        const e = g.adjE[k], d = g.adjD[k];
        const w = d === 0 ? g.eB[e] : g.eA[e];
        const nd = du + C[e] * pen[e];
        if (this.stamp[w] !== gen || nd < this.dist[w]) {
          this.stamp[w] = gen; this.dist[w] = nd; this.prevE[w] = e; this.prevD[w] = d;
          this.push(nd + dist(g.vLat[w], g.vLon[w], tLat, tLon) * hf, w);
        }
      }
    }
    if (!found) return null;
    const steps = []; let len = 0; let v = dst;
    while (v !== src) { const e = this.prevE[v], d = this.prevD[v]; steps.push([e, d]); len += g.eLen[e]; v = d === 0 ? g.eA[e] : g.eB[e]; }
    steps.reverse();
    return { steps, len };
  };

  // Dijkstra tree from src limited by actual length. Fills lenTo / gainTo. Returns list of reached vertices.
  Searcher.prototype.tree = function (cost, src, maxLen) {
    const g = this.g, C = cost.c;
    const gen = ++this.gen;
    this.hn = 0;
    this.dist[src] = 0; this.stamp[src] = gen; this.prevE[src] = -1; this.lenTo[src] = 0; this.gainTo[src] = 0;
    this.push(0, src);
    const reached = [];
    while (this.hn) {
      const u = this.pop();
      if (this.closed[u] === gen) continue;
      this.closed[u] = gen; reached.push(u);
      for (let k = g.off[u]; k < g.off[u + 1]; k++) {
        const e = g.adjE[k], d = g.adjD[k];
        // out-and-back must be traversable both ways
        if (g.eDirs[e] !== 3) continue;
        const w = d === 0 ? g.eB[e] : g.eA[e];
        const nl = this.lenTo[u] + g.eLen[e];
        if (nl > maxLen) continue;
        const nd = this.dist[u] + C[e];
        if (this.stamp[w] !== gen || nd < this.dist[w]) {
          this.stamp[w] = gen; this.dist[w] = nd; this.prevE[w] = e; this.prevD[w] = d;
          this.lenTo[w] = nl; this.gainTo[w] = this.gainTo[u] + g.eUp[e] + g.eDn[e];
          this.push(nd, w);
        }
      }
    }
    return reached;
  };
  Searcher.prototype.treePath = function (src, dst) {
    const g = this.g; const steps = []; let v = dst;
    while (v !== src) { const e = this.prevE[v], d = this.prevD[v]; steps.push([e, d]); v = d === 0 ? g.eA[e] : g.eB[e]; }
    return steps.reverse();
  };

  // ------------------------------------------------------- route utilities
  function stepsLen(g, steps) { let L = 0; for (const s of steps) L += g.eLen[s[0]]; return L; }
  function stepsChange(g, steps) { let c = 0; for (const s of steps) c += g.eUp[s[0]] + g.eDn[s[0]]; return c; }
  function reverseSteps(steps) { return steps.slice().reverse().map((s) => [s[0], 1 - s[1]]); }

  // Remove immediate U-turns (go along an edge and straight back).
  function removeUTurns(steps) {
    const out = [];
    for (const s of steps) {
      const t = out[out.length - 1];
      if (t && t[0] === s[0] && t[1] !== s[1]) out.pop(); else out.push(s);
    }
    return out;
  }

  // Waypoint vertex near (lat, lon): prefer intersections in hilly (max) or flat (min) terrain.
  function pickWaypoint(g, ctx, lat, lon, radius, comp, rng) {
    let cands = verticesNear(g, lat, lon, radius);
    cands = cands.filter((v) => g.comp[v] === comp && g.udeg[v] >= 2);
    if (!cands.length) {
      const wider = verticesNear(g, lat, lon, radius * 2.5).filter((v) => g.comp[v] === comp && g.udeg[v] >= 2);
      if (!wider.length) return -1;
      cands = wider;
    }
    if (cands.length > 300) { const s = []; for (let i = 0; i < 300; i++) s.push(cands[Math.floor(rng() * cands.length)]); cands = s; }
    let best = -1, bs = -Infinity;
    for (const v of cands) {
      const h = ctx.vHill[v];
      let s = ctx.objective === 'max' ? h : -h;
      s += (g.udeg[v] >= 3 ? 1.0 : 0) + rng() * 1.0;
      s -= dist(lat, lon, g.vLat[v], g.vLon[v]) / radius; // stay close to the intended shape
      if (s > bs) { bs = s; best = v; }
    }
    return best;
  }

  const SHAPES = {
    tri: { perim: 3, pts: (b, r) => [[b - 30, r], [b + 30, r]] },
    quad: { perim: 4, pts: (b, r) => [[b - 45, r], [b, r * Math.SQRT2], [b + 45, r]] },
    tall: { perim: 2.8, pts: (b, r) => [[b - 18, r * 1.1], [b + 18, r * 1.1]] },
  };

  // Generate a loop from hub of roughly length T, heading out on bearing b.
  function roundTrip(ctx, hub, T, bearing, shapeName, cost, opts) {
    const { g, S, rng } = ctx;
    const shape = SHAPES[shapeName];
    const comp = g.comp[hub];
    let r = T / (shape.perim * 1.25);
    let best = null;
    const prePen = (opts && opts.avoid) || [];
    for (let it = 0; it < 4; it++) {
      const pts = shape.pts(bearing, r).map(([b, d]) => destPoint(g.vLat[hub], g.vLon[hub], b, d));
      const wps = [];
      for (const [la, lo] of pts) {
        const v = pickWaypoint(g, ctx, la, lo, Math.max(80, r * 0.3), comp, rng);
        if (v >= 0 && v !== hub && v !== wps[wps.length - 1]) wps.push(v);
      }
      if (!wps.length) break;
      const seq = [hub].concat(wps, [hub]);
      let steps = [], ok = true;
      const touched = [];
      for (const e of prePen) { S.pen[e] = 3; touched.push(e); }
      for (let i = 0; i + 1 < seq.length; i++) {
        const res = S.path(cost, seq[i], seq[i + 1], 0);
        if (!res) { ok = false; break; }
        for (const [e] of res.steps) { S.pen[e] = 5; touched.push(e); }
        steps = steps.concat(res.steps);
      }
      for (const e of touched) S.pen[e] = 1;
      if (!ok) { r *= 0.8; continue; }
      steps = removeUTurns(steps);
      const L = stepsLen(g, steps);
      if (L < 1) { r *= 1.5; continue; }
      const err = Math.abs(L - T) / T;
      if (!best || err < best.err) best = { steps, len: L, err };
      if (err < 0.03) break;
      r *= Math.pow(Math.min(2, Math.max(0.5, T / L)), 0.9);
    }
    return best;
  }

  // ---------------------------------------------------------- route metrics
  function routeProfile(g, steps) {
    const lat = [], lon = [], z = [], d = [];
    let D = 0;
    for (const [e, dir] of steps) {
      const s0 = g.eS0[e], s1 = g.eS1[e];
      const n = s1 - s0;
      for (let k = 0; k < n; k++) {
        const i = dir === 0 ? s0 + k : s1 - 1 - k;
        if (k === 0 && lat.length) continue; // shared vertex
        if (lat.length) D += dist(lat[lat.length - 1], lon[lon.length - 1], g.sLat[i], g.sLon[i]);
        lat.push(g.sLat[i]); lon.push(g.sLon[i]); z.push(g.sZ[i]); d.push(D);
      }
    }
    return { lat, lon, z, d };
  }

  function routeStats(prof) {
    const { z, d } = prof;
    const TH = 2; // metres of hysteresis
    let up = 0, dn = 0, ref = z[0];
    for (let i = 1; i < z.length; i++) {
      if (z[i] - ref > TH) { up += z[i] - ref; ref = z[i]; }
      else if (ref - z[i] > TH) { dn += ref - z[i]; ref = z[i]; }
    }
    let maxGrade = 0, minZ = Infinity, maxZ = -Infinity;
    let j = 0;
    for (let i = 0; i < z.length; i++) {
      if (z[i] < minZ) minZ = z[i]; if (z[i] > maxZ) maxZ = z[i];
      while (j < z.length - 1 && d[j] - d[i] < 100) j++;
      if (d[j] - d[i] >= 80) { const gr = Math.abs(z[j] - z[i]) / (d[j] - d[i]); if (gr > maxGrade) maxGrade = gr; }
    }
    return { len: d[d.length - 1] || 0, up, dn, maxGrade, minZ, maxZ };
  }

  // ------------------------------------------------------------- hub selection
  function computeHilliness(g, cellSize) {
    const cells = new Map();
    const mLat = R_EARTH * DEG, mLon = g.grid.mLon;
    const key = (lat, lon) => Math.floor((lat * mLat) / cellSize) * 1e6 + Math.floor((lon * mLon) / cellSize);
    for (let e = 0; e < g.E; e++) {
      const mid = (g.eS0[e] + g.eS1[e]) >> 1;
      const k = key(g.sLat[mid], g.sLon[mid]);
      let c = cells.get(k); if (!c) cells.set(k, (c = { len: 0, ch: 0, k }));
      c.len += g.eLen[e]; c.ch += g.eUp[e] + g.eDn[e];
    }
    const vHill = new Float32Array(g.V);
    const vLenSum = new Float32Array(g.V);
    for (let e = 0; e < g.E; e++) {
      const gr = edgeGrade(g, e);
      vHill[g.eA[e]] += gr * g.eLen[e]; vLenSum[g.eA[e]] += g.eLen[e];
      vHill[g.eB[e]] += gr * g.eLen[e]; vLenSum[g.eB[e]] += g.eLen[e];
    }
    for (let v = 0; v < g.V; v++) {
      const local = vLenSum[v] ? vHill[v] / vLenSum[v] : 0;
      const c = cells.get(key(g.vLat[v], g.vLon[v]));
      const area = c && c.len > 0 ? (c.ch / c.len) * 100 : local;
      vHill[v] = 0.5 * local + 0.5 * area; // percent grade
    }
    return { cells, vHill, key, cellSize };
  }

  function pickHubs(ctx, startV, maxDist, count, minSep) {
    const { g, objective } = ctx;
    const comp = g.comp[startV];
    const sLat = g.vLat[startV], sLon = g.vLon[startV];
    const scored = [];
    // candidate vertices: intersections, sampled per cell
    const perCell = new Map();
    for (let v = 0; v < g.V; v++) {
      if (g.comp[v] !== comp || g.udeg[v] < 3) continue;
      const d = dist(sLat, sLon, g.vLat[v], g.vLon[v]);
      if (d > maxDist || d < 150) continue;
      const k = ctx.hill.key(g.vLat[v], g.vLon[v]);
      const cell = ctx.hill.cells.get(k);
      if (!cell || cell.len < 800) continue;
      const cellGrade = (cell.ch / cell.len) * 100;
      const prev = perCell.get(k);
      if (!prev || g.udeg[v] > g.udeg[prev.v]) perCell.set(k, { v, d, cellGrade });
    }
    for (const c of perCell.values()) {
      const s = objective === 'max' ? c.cellGrade * (1 - 0.45 * (c.d / maxDist)) : -c.cellGrade - 2.5 * (c.d / maxDist);
      scored.push({ v: c.v, s, d: c.d });
    }
    scored.sort((a, b) => b.s - a.s);
    const hubs = [];
    for (const c of scored) {
      if (hubs.length >= count) break;
      if (hubs.every((h) => dist(g.vLat[h], g.vLon[h], g.vLat[c.v], g.vLon[c.v]) > minSep)) hubs.push(c.v);
    }
    return hubs;
  }

  // ---------------------------------------------------------------- planning
  function overlap(a, b, g) {
    const sa = new Set(a.steps.map((s) => s[0]));
    let shared = 0, lb = 0;
    const seen = new Set();
    for (const [e] of b.steps) { if (seen.has(e)) continue; seen.add(e); lb += g.eLen[e]; if (sa.has(e)) shared += g.eLen[e]; }
    let la = 0; for (const e of sa) la += g.eLen[e];
    return shared / Math.max(1, Math.min(la, lb));
  }

  function plan(g, params, progress) {
    const t0 = Date.now();
    const T = params.distance; // metres
    const objective = params.objective; // 'max' | 'min'
    const minLoop = Math.max(200, params.minLoop || 0);
    const allowRepeats = !!params.allowRepeats;
    const allowOutBack = !!params.allowOutBack;
    const tol = params.tolerance || 0.07;

    const startV = snapStart(g, params.lat, params.lon);
    if (startV < 0) throw new Error('No usable paths or roads found near the start point.');
    const S = new Searcher(g);
    const rng = mulberry32(params.seed || 12345);
    const hill = computeHilliness(g, Math.min(800, Math.max(250, minLoop / 3)));
    const ctx = { g, S, rng, objective, vHill: hill.vHill, hill };

    const strengths = objective === 'max' ? [0.25, 0.7] : [0.15, 0.45];
    const costs = strengths.map((s) => makeCost(g, objective, s));
    const cands = [];
    const add = (steps, kind, parts) => { if (steps && steps.length) cands.push({ steps, kind, parts }); };

    // 1) Single loops from the start
    const nLoops = params.loopCandidates || 24;
    const off = rng() * 360;
    for (let i = 0; i < nLoops; i++) {
      progress && progress(`Exploring loops (${i + 1}/${nLoops})…`, 0.05 + 0.4 * (i / nLoops));
      const bearing = off + (360 * i) / nLoops;
      const shape = ['tri', 'quad', 'tall'][i % 3];
      const cost = costs[Math.floor(i / 3) % 2];
      const r = roundTrip(ctx, startV, T, bearing, shape, cost);
      if (r) add(r.steps, 'loop', [{ type: 'loop', len: r.len, times: 1 }]);
    }

    // 2) Hubs: lollipops, repeated loops, out-and-back repeats
    const maxHubDist = Math.min(T * 0.3, (params.dataRadius || T) * 0.75);
    const hubs = pickHubs(ctx, startV, maxHubDist, params.hubCount || 8, Math.max(600, T * 0.06));
    const hubList = (allowRepeats ? [startV] : []).concat(hubs);
    const cost = costs[1];
    hubList.forEach((hub, hi) => {
      progress && progress(`Exploring ${objective === 'max' ? 'hilly' : 'flat'} areas (${hi + 1}/${hubList.length})…`, 0.45 + 0.5 * (hi / hubList.length));
      let out = { steps: [], len: 0 }, back = { steps: [], len: 0 };
      if (hub !== startV) {
        out = S.path(costs[0], startV, hub, 0);
        if (!out) return;
        const touched = out.steps.map((s) => s[0]);
        for (const e of touched) S.pen[e] = 2.5;
        back = S.path(costs[0], hub, startV, 0);
        for (const e of touched) S.pen[e] = 1;
        if (!back) return;
      }
      const approach = out.len + back.len;
      const rem = T - approach;
      if (rem < Math.max(minLoop, 400)) return;
      const ks = [];
      if (hub !== startV) ks.push(1);
      if (allowRepeats) {
        const kmax = Math.min(30, Math.floor(rem / minLoop));
        const opts = [2, 3, Math.round((2 + kmax) / 2), kmax].filter((k) => k >= 2 && k <= kmax);
        for (const k of opts) if (!ks.includes(k)) ks.push(k);
      }
      const avoid = out.steps.concat(back.steps).map((s) => s[0]);
      for (const k of ks) {
        const loopT = rem / k;
        if (k >= 2 && loopT < minLoop) continue;
        let bestLoop = null, bestScore = -Infinity;
        for (let b = 0; b < 4; b++) {
          const bearing = rng() * 360;
          const r = roundTrip(ctx, hub, loopT, bearing, ['tri', 'quad', 'tall', 'tri'][b], b === 3 ? costs[0] : cost, { avoid });
          if (!r) continue;
          if (k >= 2 && r.len < minLoop * 0.97) continue;
          if (Math.abs(r.len - loopT) / loopT > 0.12) continue;
          const perKm = stepsChange(g, r.steps) / r.len;
          const sc = objective === 'max' ? perKm : -perKm;
          if (sc > bestScore) { bestScore = sc; bestLoop = r; }
        }
        if (bestLoop) {
          let steps = out.steps.slice();
          for (let i = 0; i < k; i++) steps = steps.concat(bestLoop.steps);
          steps = steps.concat(back.steps);
          const parts = [];
          if (out.len) parts.push({ type: 'to', len: out.len });
          parts.push({ type: 'loop', len: bestLoop.len, times: k });
          if (back.len) parts.push({ type: 'back', len: back.len });
          add(steps, k === 1 ? 'lollipop' : 'repeat', parts);
        }
      }
      if (allowRepeats && allowOutBack) {
        const kmaxOB = Math.min(30, Math.floor(rem / minLoop));
        const maxHalf = rem / 2;
        S.tree(cost, hub, maxHalf * 1.05);
        const reached = [];
        // copy needed arrays since tree state is reused
        const gen = S.gen;
        for (let v = 0; v < g.V; v++) if (S.closed[v] === gen && v !== hub) reached.push(v);
        const kOpts = [1, 2, 3, 4, 6, 8, 12, kmaxOB].filter((k, i, a) => k >= 1 && k <= kmaxOB && a.indexOf(k) === i);
        for (const k of kOpts) {
          const half = rem / (2 * k);
          let bv = -1, bs = -Infinity;
          for (const v of reached) {
            const L = S.lenTo[v];
            if (Math.abs(L - half) / half > 0.06) continue;
            const perKm = S.gainTo[v] / L;
            const s = objective === 'max' ? perKm : -perKm;
            if (s > bs) { bs = s; bv = v; }
          }
          if (bv < 0) continue;
          const leg = S.treePath(hub, bv);
          const rep = leg.concat(reverseSteps(leg));
          const repLen = 2 * S.lenTo[bv];
          let steps = out.steps.slice();
          for (let i = 0; i < k; i++) steps = steps.concat(rep);
          steps = steps.concat(back.steps);
          const parts = [];
          if (out.len) parts.push({ type: 'to', len: out.len });
          parts.push({ type: 'outback', len: repLen, times: k });
          if (back.len) parts.push({ type: 'back', len: back.len });
          add(steps, 'outback', parts);
        }
      }
    });

    // 3) Score & choose a diverse set
    progress && progress('Ranking routes…', 0.96);
    for (const c of cands) {
      c.prof = routeProfile(g, c.steps);
      c.stats = routeStats(c.prof);
      c.err = Math.abs(c.stats.len - T) / T;
      c.change = c.stats.up + c.stats.dn;
      c.norm = (c.change / Math.max(c.stats.len, 1)) * T; // elevation change scaled to the target distance
    }
    let pool = cands.filter((c) => c.err <= tol);
    if (pool.length < 3) pool = cands.filter((c) => c.err <= Math.max(tol * 2, 0.15));
    if (pool.length < 1) pool = cands.slice().sort((a, b) => a.err - b.err).slice(0, 3);
    // score: elevation change scaled to target distance, lightly penalising distance error
    for (const c of pool) c.score = objective === 'max' ? c.norm * (1 - 1.5 * c.err) : -(c.norm * (1 + 1.5 * c.err) + 3 * c.err);
    pool.sort((a, b) => b.score - a.score);
    const maxN = params.maxResults || 5;
    const chosen = [];
    for (const c of pool) {
      if (chosen.length >= maxN) break;
      if (chosen.every((o) => overlap(o, c, g) < 0.6)) chosen.push(c);
    }
    // always offer at least one plain loop (no repeats) when one exists
    if (!chosen.some((c) => c.kind === 'loop')) {
      const loop = pool.find((c) => c.kind === 'loop' && chosen.every((o) => overlap(o, c, g) < 0.6));
      if (loop) { if (chosen.length >= maxN) chosen.pop(); chosen.push(loop); }
    }

    const routes = chosen.map((c) => ({
      kind: c.kind,
      parts: c.parts,
      stats: c.stats,
      coords: c.prof.lat.map((la, i) => [la, c.prof.lon[i]]),
      elev: c.prof.z.map((z) => Math.round(z * 10) / 10),
      dists: c.prof.d.map((d) => Math.round(d)),
      names: summarizeNames(g, c.steps),
    }));
    return {
      routes,
      start: [g.vLat[startV], g.vLon[startV]],
      considered: cands.length,
      ms: Date.now() - t0,
      graph: { V: g.V, E: g.E },
    };
  }

  function summarizeNames(g, steps) {
    const byName = new Map();
    for (const [e] of steps) { const n = g.eName[e]; if (n) byName.set(n, (byName.get(n) || 0) + g.eLen[e]); }
    return Array.from(byName.entries()).sort((a, b) => b[1] - a[1]).slice(0, 4).map((x) => x[0]);
  }

  function dataRadius(T, mode) {
    const cap = mode === 'run' ? 12000 : 22000;
    return Math.min(cap, Math.max(1500, T * (mode === 'run' ? 0.38 : 0.33)));
  }

  const Engine = { getOSM, getTerrain, makeElevation, buildGraph, plan, dataRadius, dist, decodeTerrarium, overpassQuery };
  if (typeof module !== 'undefined' && module.exports) module.exports = Engine;
  else root.Engine = Engine;
})(typeof self !== 'undefined' ? self : this);
