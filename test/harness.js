// Node test harness: node harness.js lat lon miles mode objective minLoopMi repeats outback
const fs = require('fs');
const path = require('path');
const E = require(path.join(__dirname, '..', 'js', 'engine.js'));
(async () => {
  const [lat, lon, mi, mode, obj, minLoopMi, rep, ob] = process.argv.slice(2);
  const T = +mi * 1609.34;
  const R = E.dataRadius(T, mode);
  const tag = `${(+lat).toFixed(3)}_${(+lon).toFixed(3)}_${mode}_${Math.round(R)}`;
  const f = path.join(process.env.CACHE_DIR || __dirname, `osm_${tag}.json`);
  let t = Date.now();
  let osm;
  if (fs.existsSync(f)) osm = JSON.parse(fs.readFileSync(f));
  else { osm = (await E.getOSM(+lat, +lon, R, mode, (m) => console.log(m))).osm; fs.writeFileSync(f, JSON.stringify(osm)); }
  console.log('osm elements', osm.elements.length, 'ms', Date.now() - t);
  t = Date.now();
  const terrain = await E.getTerrain(+lat, +lon, R, null);
  console.log('terrain z', terrain.z, 'tiles', terrain.tiles.size, 'failed', terrain.failed, 'ms', Date.now() - t);
  t = Date.now();
  const elev = E.makeElevation(terrain);
  console.log('elev at start', elev(+lat, +lon).toFixed(1));
  const g = E.buildGraph(osm, elev, mode);
  console.log('graph V', g.V, 'E', g.E, 'ms', Date.now() - t);
  const res = E.plan(g, { lat: +lat, lon: +lon, distance: T, objective: obj, minLoop: +minLoopMi * 1609.34, allowRepeats: rep === '1', allowOutBack: ob === '1', dataRadius: R, mode }, null);
  console.log('considered', res.considered, 'plan ms', res.ms);
  for (const r of res.routes) {
    const s = r.stats;
    console.log(`${r.kind.padEnd(9)} ${(s.len / 1609.34).toFixed(2)} mi  up ${(s.up * 3.281).toFixed(0)} ft  dn ${(s.dn * 3.281).toFixed(0)} ft  ft/mi ${((s.up + s.dn) * 3.281 / (s.len / 1609.34)).toFixed(0)}  maxgr ${(s.maxGrade * 100).toFixed(1)}%  ` +
      r.parts.map((p) => `${p.type}${p.times > 1 ? '×' + p.times : ''}:${(p.len / 1609.34).toFixed(2)}`).join(' ') + '  | ' + r.names.join(', '));
  }
})().catch((e) => { console.error(e); process.exit(1); });
