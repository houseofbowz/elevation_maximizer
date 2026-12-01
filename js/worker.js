/* Background worker: downloads data, builds the network graph and plans routes. */
importScripts('engine.js');

let cached = null; // { g, mode, center:[lat,lon], radius }

self.onmessage = async (ev) => {
  const { id, params } = ev.data;
  const progress = (msg, frac) => self.postMessage({ id, type: 'progress', msg, frac: frac == null ? null : frac });
  try {
    const R = Engine.dataRadius(params.distance, params.mode);
    let g = null;
    if (cached && cached.mode === params.mode &&
        Engine.dist(params.lat, params.lon, cached.center[0], cached.center[1]) + R <= cached.radius * 1.001) {
      g = cached.g;
    } else {
      cached = null;
      const osm = await Engine.getOSM(params.lat, params.lon, R, params.mode, progress);
      const terrain = await Engine.getTerrain(osm.center[0], osm.center[1], osm.radius, progress);
      progress('Building the path network…');
      g = Engine.buildGraph(osm.osm, Engine.makeElevation(terrain), params.mode);
      cached = { g, mode: params.mode, center: osm.center, radius: osm.radius };
    }
    const reach = cached.radius - Engine.dist(params.lat, params.lon, cached.center[0], cached.center[1]);
    const result = Engine.plan(g, Object.assign({}, params, { dataRadius: reach }), progress);
    self.postMessage({ id, type: 'result', result });
  } catch (e) {
    self.postMessage({ id, type: 'error', message: (e && e.message) || String(e) });
  }
};
