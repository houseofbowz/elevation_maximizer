# Elevation Maximizer

A small web app for planning runs and rides that **maximize** (or **minimize**) elevation change. Give it a start point and a target distance; it suggests a handful of routes close to that distance, ranked by total climbing. It's a static site with no build step and no API keys, so it can be hosted free on GitHub Pages and pinned to an iPhone home screen like an app.

## Features

- **Start point:** use GPS, search for an address, or tap/drag on the map.
- **Distance:** in miles or kilometres.
- **Activity:** Run/walk, Road bike or Gravel/MTB. Each one changes which paths and roads are allowed and preferred (see below).
- **Goal:** *Most climbing* or *Flattest*.
- **Repeated loops:** optionally lets a route ride out to a hilly (or flat) area, do several laps of a loop there, and come home. You set the **shortest loop allowed to repeat**, so you never get a ½-mile loop done 20 times.
- **Out-and-back hill repeats:** optional; also respects the minimum loop length.
- **Output for each route:** distance, climb, descent, ft/mi, max grade, an elevation profile you can scrub (a dot follows along on the map), mile/km markers, and **GPX export** for Strava, Garmin Connect, RideWithGPS, etc.

## How it works

Everything runs in your browser, in a background Web Worker:

1. **Paths and roads** come from OpenStreetMap through the public Overpass API, fetched for a circle around the start that's sized to the distance you want. The app tries several Overpass mirrors in turn and caches each download on the device for 30 days, so later searches in the same area are fast.
2. **Elevation** comes from [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/), the Terrarium PNG encoding of a mix of public DEMs (USGS 3DEP at ~10 m in the US). Each edge is sampled every 20 m. Bridges and tunnels are interpolated between their ends rather than following the ground underneath.
3. **Routing graph:** each edge stores its length, climb and descent. Route search uses A*/Dijkstra with an objective-weighted cost: steep edges are made cheaper when maximizing and more expensive when minimizing.
4. **Candidate routes:**
   - single loops from the start, built through 2–3 waypoints in different directions and shapes, with the size adjusted until the length matches the target;
   - "lollipops" to the hilliest (or flattest) nearby areas, i.e. out to a hub, around a loop once, then home;
   - repeated loops at a hub (`k` laps, each at least your minimum loop length);
   - out-and-back hill repeats (if enabled).
5. **Ranking:** routes within ~7% of the target distance are ranked by elevation change, normalized to the target distance. Near-duplicates (>60% shared roads) are dropped. At least one plain loop with no repeats is always included when one exists.

### Activity rules (from OSM tags)

| | Allowed | Penalised (still allowed) |
|---|---|---|
| Run/walk | roads (not motorways or trunks), footways, paths, tracks, cycleways, park service roads; excludes `foot=no`, private access and sidewalk/crossing duplicates | primary/secondary roads |
| Road bike | paved roads, cycleways, paths with `bicycle=yes/designated` or a paved surface; respects one-way streets; excludes unpaved surfaces | primary/secondary roads |
| Gravel/MTB | everything above plus tracks, paths and bridleways (unless `bicycle=no`) | primary/secondary roads |

## Deploying on GitHub Pages

1. Create a new GitHub repository, e.g. `elevation-maximizer`.
2. Push the contents of this folder to the `main` branch:
   ```bash
   cd elevation_maximizer
   git init -b main
   git add .
   git commit -m "Elevation Maximizer"
   git remote add origin https://github.com/<you>/elevation-maximizer.git
   git push -u origin main
   ```
3. On GitHub, go to **Settings → Pages → Build and deployment**, choose **Deploy from a branch**, then branch `main` and folder `/ (root)`, and save.
4. After a minute the site is live at `https://<you>.github.io/elevation-maximizer/`.

### Put it on your iPhone home screen

Open the URL in **Safari**, tap **Share → Add to Home Screen**. It then opens full-screen like an app. Allow location access the first time you tap ◎.

### Updating

Push changes to `main`. The service worker fetches the app files from the network first, so the next launch picks up the new version. If you edit `sw.js` itself, bump `VERSION` there.

## Running locally

Any static file server works, for example:

```bash
python3 -m http.server 8000
# open http://localhost:8000
```

(Geolocation needs HTTPS or localhost.)

A Node test harness runs the engine without the UI:

```bash
node test/harness.js <lat> <lon> <miles> <run|road|gravel> <max|min> <minLoopMiles> <repeats 0|1> <outback 0|1>
node test/harness.js 35.7847 -78.6821 6 run max 1 1 0
```

## Limits and notes

- The Overpass servers are free and sometimes busy; if a download fails, wait a minute and try again. Long bike rides (>40 mi) download a lot of map data, roughly 5–10 MB compressed.
- Elevation is from a ~10–30 m terrain model, so short steep features (stairs, overpasses) are smoothed. Climb totals are close to what a barometric GPS reports, but they won't match exactly.
- The app can't see closures, construction or traffic. OpenStreetMap access and surface tags can also be wrong. Look over a route before you go.
- Data: © OpenStreetMap contributors (ODbL); terrain tiles from Mapzen/AWS Open Data (USGS 3DEP, SRTM, and others); topo basemap © OpenTopoMap (CC-BY-SA). Search by Nominatim.
