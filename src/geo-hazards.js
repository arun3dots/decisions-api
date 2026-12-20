import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { renderGeoHazardProofCard, saveProofCrop } from './proof-cropper.js';

const DEFAULT_OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

const DEFAULT_OVERPASS_CACHE_DIR = path.resolve(process.cwd(), '.cache', 'overpass');

export function makeFactId(projectId, entityId, factKey) {
  return createHash('sha1')
    .update(`${projectId}::${entityId}::${factKey}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Extracts `{ lat, lng, sitePolygonCoords }` from a Gruha project detail payload.
 * `sitePolygonCoords` is normalized to an outer ring of `[lng, lat]` pairs if available.
 */
export function extractProjectGeoContext(projectDetail = {}) {
  const rawLat = Number(
    projectDetail.latitude ??
      projectDetail.lat ??
      projectDetail.location?.latitude ??
      projectDetail.location?.lat ??
      projectDetail.coordinates?.lat,
  );
  const rawLng = Number(
    projectDetail.longitude ??
      projectDetail.lng ??
      projectDetail.lon ??
      projectDetail.location?.longitude ??
      projectDetail.location?.lng ??
      projectDetail.coordinates?.lng,
  );

  let rawPoly =
    projectDetail.site_boundary_geojson ??
    projectDetail.boundary_geojson ??
    projectDetail.site_boundary_polygon ??
    projectDetail.boundary_polygon ??
    projectDetail.project_polygon ??
    projectDetail.polygon ??
    projectDetail.geojson ??
    null;

  if (typeof rawPoly === 'string' && rawPoly.trim().startsWith('{')) {
    try {
      rawPoly = JSON.parse(rawPoly);
    } catch {
      rawPoly = null;
    }
  }

  let ring = null;
  if (rawPoly && typeof rawPoly === 'object') {
    if (rawPoly.type === 'Feature' && rawPoly.geometry) {
      rawPoly = rawPoly.geometry;
    }
    if (rawPoly.type === 'Polygon' && Array.isArray(rawPoly.coordinates?.[0])) {
      ring = rawPoly.coordinates[0];
    } else if (rawPoly.type === 'MultiPolygon' && Array.isArray(rawPoly.coordinates?.[0]?.[0])) {
      ring = rawPoly.coordinates[0][0];
    } else if (Array.isArray(rawPoly) && Array.isArray(rawPoly[0])) {
      ring = rawPoly;
    }
  }

  const sitePolygonCoords = Array.isArray(ring)
    ? ring
        .map((pt) => {
          if (Array.isArray(pt) && pt.length >= 2) {
            const a = Number(pt[0]);
            const b = Number(pt[1]);
            if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
            // GeoJSON is [lng, lat]; in India lng ~ 68..97, lat ~ 8..37.
            if (Math.abs(a) > 45 && Math.abs(b) < 45) return [a, b];
            if (Math.abs(b) > 45 && Math.abs(a) < 45) return [b, a];
            return [a, b];
          }
          if (pt && typeof pt === 'object') {
            const lng = Number(pt.lng ?? pt.lon ?? pt.longitude);
            const lat = Number(pt.lat ?? pt.latitude);
            return Number.isFinite(lng) && Number.isFinite(lat) ? [lng, lat] : null;
          }
          return null;
        })
        .filter(Boolean)
    : null;

  let lat = Number.isFinite(rawLat) && Math.abs(rawLat) > 0.01 ? rawLat : null;
  let lng = Number.isFinite(rawLng) && Math.abs(rawLng) > 0.01 ? rawLng : null;

  if ((!lat || !lng) && sitePolygonCoords && sitePolygonCoords.length >= 3) {
    const sum = sitePolygonCoords.reduce(
      (acc, [pLng, pLat]) => ({ lng: acc.lng + pLng, lat: acc.lat + pLat }),
      { lng: 0, lat: 0 },
    );
    lng = sum.lng / sitePolygonCoords.length;
    lat = sum.lat / sitePolygonCoords.length;
  }

  return {
    lat,
    lng,
    sitePolygonCoords: sitePolygonCoords && sitePolygonCoords.length >= 3 ? sitePolygonCoords : null,
  };
}

function createPlanarProjector(lat0, lng0) {
  const mPerLat = 111320;
  const mPerLng = 111320 * Math.cos((lat0 * Math.PI) / 180);
  return {
    toXY(lat, lng) {
      return [(lng - lng0) * mPerLng, (lat - lat0) * mPerLat];
    },
    toLatLng(x, y) {
      return { lat: lat0 + y / mPerLat, lng: lng0 + x / mPerLng };
    },
  };
}

function closestPointOnSegmentXY(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-9) {
    return { x: ax, y: ay, dist: Math.hypot(px - ax, py - ay) };
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return { x: cx, y: cy, dist: Math.hypot(px - cx, py - cy) };
}

function pointInPolygonXY(px, py, polyXY) {
  let inside = false;
  for (let i = 0, j = polyXY.length - 1; i < polyXY.length; j = i++) {
    const [xi, yi] = polyXY[i];
    const [xj, yj] = polyXY[j];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function segmentsIntersectXY(a1, a2, b1, b2) {
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const d1 = cross(b1, b2, a1);
  const d2 = cross(b1, b2, a2);
  const d3 = cross(a1, a2, b1);
  const d4 = cross(a1, a2, b2);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function compassDirectionFromXY(x, y) {
  if (Math.hypot(x, y) < 3) return 'on-site';
  const angleDeg = ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return dirs[Math.round(angleDeg / 45) % 8];
}

/**
 * Measures minimum distance in meters from an OSM geometry (point or polyline)
 * to the project's site polygon boundary (or site center if no polygon exists).
 */
function measureFeatureDistance({ featurePointsLatLng, lat0, lng0, sitePolygonCoords }) {
  const proj = createPlanarProjector(lat0, lng0);
  const featXY = featurePointsLatLng.map((pt) => proj.toXY(pt.lat, pt.lng));
  if (featXY.length === 0) return null;

  const polyXY =
    sitePolygonCoords && sitePolygonCoords.length >= 3
      ? sitePolygonCoords.map(([pLng, pLat]) => proj.toXY(pLat, pLng))
      : null;

  let bestDist = Infinity;
  let bestFeatureXY = featXY[0];

  // Check if any vertex is inside the parcel polygon.
  if (polyXY) {
    for (const pt of featXY) {
      if (pointInPolygonXY(pt[0], pt[1], polyXY)) {
        return {
          distanceM: 0,
          crossesParcel: true,
          closestPoint: proj.toLatLng(pt[0], pt[1]),
          direction: 'on-site',
        };
      }
    }
  }

  // Segment-to-parcel or segment-to-center distance.
  for (let i = 0; i < featXY.length; i++) {
    const a = featXY[i];
    const b = i + 1 < featXY.length ? featXY[i + 1] : a;

    if (!polyXY) {
      const hit = closestPointOnSegmentXY(0, 0, a[0], a[1], b[0], b[1]);
      if (hit.dist < bestDist) {
        bestDist = hit.dist;
        bestFeatureXY = [hit.x, hit.y];
      }
      continue;
    }

    for (let p = 0; p < polyXY.length; p++) {
      const p1 = polyXY[p];
      const p2 = polyXY[(p + 1) % polyXY.length];
      if (i + 1 < featXY.length && segmentsIntersectXY(a, b, p1, p2)) {
        const midX = (a[0] + b[0]) / 2;
        const midY = (a[1] + b[1]) / 2;
        return {
          distanceM: 0,
          crossesParcel: true,
          closestPoint: proj.toLatLng(midX, midY),
          direction: 'on-site',
        };
      }
      const hit1 = closestPointOnSegmentXY(p1[0], p1[1], a[0], a[1], b[0], b[1]);
      if (hit1.dist < bestDist) {
        bestDist = hit1.dist;
        bestFeatureXY = [hit1.x, hit1.y];
      }
      const hit2 = closestPointOnSegmentXY(a[0], a[1], p1[0], p1[1], p2[0], p2[1]);
      if (hit2.dist < bestDist) {
        bestDist = hit2.dist;
        bestFeatureXY = [a[0], a[1]];
      }
    }
  }

  return {
    distanceM: Math.round(bestDist),
    crossesParcel: bestDist < 1,
    closestPoint: proj.toLatLng(bestFeatureXY[0], bestFeatureXY[1]),
    direction: compassDirectionFromXY(bestFeatureXY[0], bestFeatureXY[1]),
  };
}

function buildOverpassQuery(lat, lng, radiusM = 500) {
  const r = Math.round(radiusM);
  const coord = `${lat.toFixed(6)},${lng.toFixed(6)}`;
  return `[out:json][timeout:18];
(
  nwr["power"~"^(line|minor_line|cable|tower|substation|plant)$"](around:${r},${coord});
  nwr["waterway"~"^(drain|canal|stream|river|ditch)$"](around:${r},${coord});
  nwr["natural"="water"](around:${r},${coord});
  nwr["railway"~"^(rail|light_rail|subway|station)$"](around:${r},${coord});
  way["highway"~"^(motorway|trunk|primary|secondary|tertiary|residential|unclassified|service)$"](around:${r},${coord});
  nwr["landuse"~"^(industrial|quarry|landfill|cemetery)$"](around:${r},${coord});
  nwr["man_made"~"^(wastewater_plant|works)$"](around:${r},${coord});
  nwr["amenity"~"^(crematorium|grave_yard|waste_transfer_station)$"](around:${r},${coord});
);
out tags geom;`;
}

export async function fetchOverpassElements({
  projectId,
  lat,
  lng,
  radiusM = 500,
  cacheDir = DEFAULT_OVERPASS_CACHE_DIR,
  fetchImpl = fetch,
  endpoints = DEFAULT_OVERPASS_ENDPOINTS,
} = {}) {
  const cacheKey = sanitizeCacheName(`${projectId || 'site'}_${lat.toFixed(4)}_${lng.toFixed(4)}_${radiusM}`);
  const cacheFile = cacheDir ? path.join(cacheDir, `${cacheKey}.json`) : null;

  if (cacheFile && existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
      if (Array.isArray(cached.elements)) {
        return { elements: cached.elements, cached: true };
      }
    } catch {
      // Ignore corrupt cache file and re-fetch.
    }
  }

  const query = buildOverpassQuery(lat, lng, radiusM);
  let lastError = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 2000));
    for (const endpoint of endpoints) {
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'user-agent': 'gruha-decisions-api-poc/1.0',
          accept: 'application/json',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) {
        lastError = new Error(`Overpass HTTP ${response.status} from ${endpoint}`);
        continue;
      }
      const payload = await response.json();
      if (!Array.isArray(payload?.elements) || payload.remark) {
        throw new Error(`Overpass returned an incomplete response from ${endpoint}`);
      }
      const elements = payload.elements;
      if (cacheFile) {
        await mkdir(path.dirname(cacheFile), { recursive: true });
        await writeFile(cacheFile, JSON.stringify({ fetchedAt: new Date().toISOString(), elements }, null, 2));
      }
      return { elements, cached: false };
    } catch (err) {
      lastError = err;
    }
  }
  }

  throw lastError || new Error('All Overpass endpoints failed');
}

function sanitizeCacheName(raw) {
  return String(raw).replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function parseVoltageKv(rawVoltage) {
  if (!rawVoltage) return null;
  const nums = String(rawVoltage)
    .split(/[;,/]/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (nums.length === 0) return null;
  const maxV = Math.max(...nums);
  return maxV >= 1000 ? Math.round((maxV / 1000) * 10) / 10 : maxV;
}

function classifyOsmElements(elements, { lat, lng, sitePolygonCoords }) {
  const electric = [];
  const water = [];
  const railRoad = [];
  const nuisance = [];
  const accessRoads = [];

  for (const el of elements) {
    const tags = el?.tags || {};
    let pts = [];
    if (Array.isArray(el.geometry) && el.geometry.length > 0) {
      pts = el.geometry
        .map((g) => ({ lat: Number(g.lat), lng: Number(g.lon ?? g.lng) }))
        .filter((g) => Number.isFinite(g.lat) && Number.isFinite(g.lng));
    } else if (Number.isFinite(Number(el.lat)) && Number.isFinite(Number(el.lon))) {
      pts = [{ lat: Number(el.lat), lng: Number(el.lon) }];
    } else if (el.bounds) {
      const cLat = (Number(el.bounds.minlat) + Number(el.bounds.maxlat)) / 2;
      const cLng = (Number(el.bounds.minlon) + Number(el.bounds.maxlon)) / 2;
      if (Number.isFinite(cLat) && Number.isFinite(cLng)) {
        pts = [{ lat: cLat, lng: cLng }];
      }
    }
    if (pts.length === 0) continue;

    const distInfo = measureFeatureDistance({
      featurePointsLatLng: pts,
      lat0: lat,
      lng0: lng,
      sitePolygonCoords,
    });
    if (!distInfo) continue;

    const base = {
      osmId: `${el.type || 'el'}/${el.id}`,
      tags,
      geometry: pts.map((p) => ({ lat: p.lat, lon: p.lng })),
      ...distInfo,
    };

    if (tags.power) {
      const voltageKv = parseVoltageKv(tags.voltage);
      const kind =
        tags.power === 'line'
          ? 'High-Tension Overhead Power Line'
          : tags.power === 'minor_line'
            ? 'Distribution Overhead Power Line'
            : tags.power === 'substation'
              ? 'Electrical Substation'
              : tags.power === 'tower'
                ? 'HV Transmission Tower'
                : `Power ${tags.power}`;
      electric.push({
        ...base,
        category: 'electric',
        powerType: tags.power,
        voltageKv,
        cables: tags.cables || null,
        operator: tags.operator || null,
        label: voltageKv ? `${voltageKv}kV ${kind}` : kind,
        detail: [tags.operator, tags.cables ? `${tags.cables} cables` : ''].filter(Boolean).join(', '),
      });
    }

    if (tags.waterway || tags.natural === 'water') {
      const isLake = tags.natural === 'water';
      const wType = isLake ? tags.water || 'lake/waterbody' : tags.waterway;
      const name = tags.name || (isLake ? 'Waterbody / Lake' : `Open ${wType}`);
      water.push({
        ...base,
        category: 'water',
        isLake,
        waterType: wType,
        name: tags.name || null,
        intermittent: tags.intermittent === 'yes',
        label: isLake ? `${name} (Waterbody)` : `${name} (${wType})`,
        detail: isLake ? 'NGT lake buffer check' : 'Stormwater / Rajakaluve drain check',
      });
    }

    if (tags.railway || ['motorway', 'trunk', 'primary'].includes(tags.highway)) {
      const isMetro = tags.railway === 'subway' || tags.railway === 'light_rail' || /metro/i.test(tags.name || '');
      const isHeavyRail = tags.railway === 'rail';
      const isStation = tags.railway === 'station';
      const label = tags.railway
        ? `${tags.name || (isMetro ? 'Metro Line' : 'Railway Line')}${isStation ? ' Station' : ''}`
        : `${tags.name || 'Arterial Highway'} (${tags.highway})`;
      railRoad.push({
        ...base,
        category: 'rail_road',
        isMetro,
        isHeavyRail,
        isStation,
        highwayClass: tags.highway || null,
        label,
        detail: isHeavyRail ? 'Heavy rail corridor' : isMetro ? 'Metro corridor' : `${tags.lanes ? `${tags.lanes}-lane ` : ''}${tags.highway} road`,
      });
    }

    if (tags.landuse || tags.man_made || tags.amenity) {
      const kind = tags.man_made || tags.amenity || tags.landuse;
      if (
        ['industrial', 'quarry', 'landfill', 'cemetery', 'wastewater_plant', 'works', 'crematorium', 'grave_yard', 'waste_transfer_station'].includes(
          kind,
        )
      ) {
        nuisance.push({
          ...base,
          category: 'nuisance',
          nuisanceKind: kind,
          label: `${tags.name || kind.replace(/_/g, ' ')} (${kind})`,
          detail: 'Odor / noise / industrial adjacency check',
        });
      }
    }

    if (tags.highway) {
      accessRoads.push({
        ...base,
        category: 'access_road',
        highwayClass: tags.highway,
        roadName: tags.name || null,
        lanes: tags.lanes ? Number(tags.lanes) || tags.lanes : null,
        widthM: tags.width ? parseFloat(tags.width) || null : null,
        surface: tags.surface || null,
        label: `${tags.name || 'Unnamed road'} (${tags.highway})`,
        detail: [tags.width ? `width ${tags.width}` : '', tags.lanes ? `${tags.lanes} lanes` : '', tags.surface || '']
          .filter(Boolean)
          .join(', '),
      });
    }
  }

  const byDist = (a, b) => a.distanceM - b.distanceM;
  return {
    electric: electric.sort(byDist),
    water: water.sort(byDist),
    railRoad: railRoad.sort(byDist),
    nuisance: nuisance.sort(byDist),
    accessRoads: accessRoads.sort(byDist),
  };
}

/**
 * Runs the 500m spatial geo-hazard analysis for a Gruha project and emits
 * atomic 26-column insight rows for Specialist Karthik (`agent_id = 'karthik'`),
 * saving visual vector radar map PNG proofs when hazards/buffers are worth showing.
 */
export async function analyzeProjectGeoHazards({
  project,
  projectDetail,
  outputDir = path.resolve(process.cwd(), 'reports'),
  cacheDir = DEFAULT_OVERPASS_CACHE_DIR,
  fetchImpl = fetch,
  radiusM = 500,
} = {}) {
  const projectId = project?.id || projectDetail?.id;
  const projectName = project?.name || projectDetail?.project_name || projectDetail?.name || projectId;
  const tier = String(project?.tier || projectDetail?.project_tier || '').toLowerCase();

  const { lat, lng, sitePolygonCoords } = extractProjectGeoContext(projectDetail || project || {});
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return [
      {
        fact_id: makeFactId(projectId, 'geo_site', 'geo.coordinates_missing'),
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'geo_surroundings',
        entity_id: 'geo_site',
        entity_label: 'Project Geo Coordinates',
        agent_id: 'karthik',
        domain: 'geo_hazard',
        fact_key: 'geo.coordinates_missing',
        question_intents: 'location|electric line|drain|lake|surroundings|hazard',
        verdict: 'MISSING',
        severity: 2,
        confidence: 1.0,
        structured_json: JSON.stringify({ has_coordinates: false }),
        hud_headline: 'Parcel GPS coordinates missing in listing',
        spoken_answer: `Parcel GPS coordinates are not populated for ${projectName} yet, so automated 500-meter power-line and Rajakaluve buffer checks could not be verified.`,
        buyer_verify_q: 'Ask the developer for the sanctioned village survey map showing HT lines and storm-water drains.',
        proof_worth_showing: false,
        source_type: 'geo_map',
        source_doc_id: 'osm_overpass_500m',
        source_page: 1,
        crop_bbox_norm: '',
        proof_excerpt: '',
        proof_caption: '',
        proof_image_ref: '',
      },
    ];
  }

  const { elements } = await fetchOverpassElements({
    projectId,
    lat,
    lng,
    radiusM,
    cacheDir,
    fetchImpl,
  });

  const grouped = classifyOsmElements(elements, { lat, lng, sitePolygonCoords });
  const rows = [];

  const maybeRenderGeoProof = async ({ factId, verdict, headline, primaryFeatures }) => {
    const contextFeatures = [
      ...primaryFeatures.slice(0, 4),
      ...grouped.electric.slice(0, 2),
      ...grouped.water.slice(0, 2),
      ...grouped.railRoad.slice(0, 1),
      ...grouped.accessRoads.slice(0, 1),
    ];
    const seen = new Set();
    const deduped = contextFeatures.filter((f) => {
      if (!f || seen.has(f.osmId)) return false;
      seen.add(f.osmId);
      return true;
    });
    const rendered = renderGeoHazardProofCard({
      projectName,
      lat,
      lng,
      radiusM,
      sitePolygonCoords,
      features: deduped,
      verdict,
      headline,
    });
    if (!rendered) return null;
    return saveProofCrop({ outputDir, projectId, factId, cropResult: rendered });
  };

  // 1. High-Tension / Overhead Electric Line & Substation Hazard
  {
    const factKey = 'geo.electric_line_hazard';
    const factId = makeFactId(projectId, 'geo_site', factKey);
    const closestPower = grouped.electric[0] || null;
    let verdict = 'GOOD';
    let severity = 1;
    let hudHeadline = 'No HV power lines mapped within 500m';
    let spokenAnswer = `No high-tension overhead transmission lines, towers, or electrical substations are mapped within 500 meters of ${projectName} on OpenStreetMap.`;
    let verifyQ = '';
    let proofWorth = false;

    if (closestPower) {
      const dist = closestPower.distanceM;
      const kvText = closestPower.voltageKv ? `${closestPower.voltageKv} kV ` : '';
      const isMajorHv =
        closestPower.powerType === 'line' ||
        closestPower.powerType === 'tower' ||
        closestPower.powerType === 'substation' ||
        (closestPower.voltageKv && closestPower.voltageKv >= 33);

      if (closestPower.crossesParcel || dist <= (isMajorHv ? 55 : 25)) {
        verdict = 'RISK';
        severity = 3;
        proofWorth = true;
        hudHeadline = closestPower.crossesParcel
          ? `${kvText}Power line crosses/touches parcel`.slice(0, 48)
          : `${kvText}Power line ${dist}m from boundary`.slice(0, 48);
        spokenAnswer = `Heads up: an OpenStreetMap-mapped ${closestPower.label} runs ${closestPower.crossesParcel ? 'directly across or along the site boundary' : `just ${dist} meters ${closestPower.direction} of the parcel`}. High-tension corridors require strict BESCOM/KPTCL right-of-way setback buffers where towers and habitable balconies cannot encroach.`;
        verifyQ = `Ask the builder to show the sanctioned Master Plan HT-line corridor buffer and BESCOM clearance for the ${kvText}line on the ${closestPower.direction} side.`;
      } else if (dist <= 165) {
        verdict = 'WATCH';
        severity = 2;
        proofWorth = true;
        hudHeadline = `${kvText}Power infrastructure ${dist}m ${closestPower.direction}`.slice(0, 48);
        spokenAnswer = `A mapped ${closestPower.label} lies ${dist} meters ${closestPower.direction} of ${projectName}. While outside immediate right-of-way setback, units facing ${closestPower.direction} on upper floors may see transmission pylons or wires.`;
        verifyQ = `Check from the ${closestPower.direction}-facing tower balconies whether the ${closestPower.label} affects view or setback.`;
      } else {
        verdict = 'GOOD';
        severity = 1;
        hudHeadline = `Nearest power line is ${dist}m away`.slice(0, 48);
        spokenAnswer = `The nearest mapped power infrastructure (${closestPower.label}) is ${dist} meters ${closestPower.direction} of ${projectName}, well clear of residential high-tension setback zones.`;
      }
    }

    let savedProof = null;
    if (proofWorth) {
      savedProof = await maybeRenderGeoProof({
        factId,
        verdict,
        headline: hudHeadline,
        primaryFeatures: grouped.electric,
      });
    }

    rows.push({
      fact_id: factId,
      project_id: projectId,
      project_name: projectName,
      tier,
      entity_type: 'geo_surroundings',
      entity_id: 'geo_site',
      entity_label: '500m Parcel Surroundings (Power)',
      agent_id: 'karthik',
      domain: 'geo_hazard',
      fact_key: factKey,
      question_intents: 'electric line|high tension|ht line|power tower|substation|radiation|hazard|wire',
      verdict,
      severity,
      confidence: 0.88,
      structured_json: JSON.stringify({
        power_features_within_500m: grouped.electric.length,
        nearest_distance_m: closestPower?.distanceM ?? null,
        nearest_label: closestPower?.label ?? null,
        voltage_kv: closestPower?.voltageKv ?? null,
        direction: closestPower?.direction ?? null,
        crosses_parcel: closestPower?.crossesParcel ?? false,
      }),
      hud_headline: hudHeadline,
      spoken_answer: spokenAnswer,
      buyer_verify_q: verifyQ,
      proof_worth_showing: Boolean(savedProof),
      source_type: 'geo_map',
      source_doc_id: closestPower?.osmId || 'osm_overpass_500m',
      source_page: 1,
      crop_bbox_norm: savedProof ? '0,0,1000,1000' : '',
      proof_excerpt: closestPower ? `${closestPower.label} at ${closestPower.distanceM}m (${closestPower.direction})` : '0 HV lines in 500m',
      proof_caption: savedProof
        ? `500m Spatial Radar Proof: ${closestPower.label} mapped ${closestPower.distanceM}m ${closestPower.direction} of parcel`
        : '',
      proof_image_ref: savedProof?.relPath || '',
    });
  }

  // 2. Open Drain (Rajakaluve) & Lake NGT Buffer Check
  {
    const factKey = 'geo.waterbody_drain_buffer';
    const factId = makeFactId(projectId, 'geo_site', factKey);
    const closestWater = grouped.water[0] || null;
    let verdict = 'GOOD';
    let severity = 1;
    let hudHeadline = 'Clear of mapped drains & lake buffers';
    let spokenAnswer = `No open storm-water drains (Rajakaluve), canals, or lake buffer zones are mapped within immediate setback range of ${projectName} on OpenStreetMap.`;
    let verifyQ = '';
    let proofWorth = false;

    if (closestWater) {
      const dist = closestWater.distanceM;
      const riskThreshold = closestWater.isLake ? 50 : 25;
      const watchThreshold = closestWater.isLake ? 95 : 65;

      if (closestWater.crossesParcel || dist <= riskThreshold) {
        verdict = 'RISK';
        severity = 3;
        proofWorth = true;
        hudHeadline = `${closestWater.isLake ? 'Lake' : 'Drain'} within ${dist}m NGT buffer`.slice(0, 48);
        spokenAnswer = `Important buffer alert: ${closestWater.label} is mapped ${closestWater.crossesParcel ? 'touching/crossing the site' : `${dist} meters ${closestWater.direction} of the boundary`}. In Bengaluru/Karnataka, lakes and primary/secondary Rajakaluve drains carry strict NGT/BBMP no-construction buffer zones (15m to 75m) and monsoon waterlogging exposure.`;
        verifyQ = `Verify the Village Survey Map and sanctioned Development Plan to confirm the mandatory Rajakaluve/lake buffer setback on the ${closestWater.direction} boundary.`;
      } else if (dist <= watchThreshold) {
        verdict = 'WATCH';
        severity = 2;
        proofWorth = true;
        hudHeadline = `${closestWater.isLake ? 'Waterbody' : 'Waterway'} ${dist}m ${closestWater.direction}`.slice(0, 48);
        spokenAnswer = `${closestWater.label} lies ${dist} meters ${closestWater.direction} of ${projectName}. That sits near statutory wetland/drain buffer edges, so checking basement flood-proofing and odor control on the ${closestWater.direction} edge is worthwhile.`;
        verifyQ = `Check basement ramp elevation relative to ${closestWater.label} (${dist}m ${closestWater.direction}) and confirm storm-water outflow clearance.`;
      } else {
        verdict = 'GOOD';
        severity = 1;
        hudHeadline = `Nearest waterbody/drain is ${dist}m away`.slice(0, 48);
        spokenAnswer = `The nearest mapped water feature (${closestWater.label}) is ${dist} meters ${closestWater.direction}, comfortably outside NGT/municipal drain and lake buffer thresholds.`;
      }
    }

    let savedProof = null;
    if (proofWorth) {
      savedProof = await maybeRenderGeoProof({
        factId,
        verdict,
        headline: hudHeadline,
        primaryFeatures: grouped.water,
      });
    }

    rows.push({
      fact_id: factId,
      project_id: projectId,
      project_name: projectName,
      tier,
      entity_type: 'geo_surroundings',
      entity_id: 'geo_site',
      entity_label: '500m Parcel Surroundings (Water & Drains)',
      agent_id: 'karthik',
      domain: 'geo_hazard',
      fact_key: factKey,
      question_intents: 'drain|nala|rajakaluve|lake|flooding|waterlogging|buffer zone|ngt|storm water',
      verdict,
      severity,
      confidence: 0.86,
      structured_json: JSON.stringify({
        water_features_within_500m: grouped.water.length,
        nearest_distance_m: closestWater?.distanceM ?? null,
        nearest_label: closestWater?.label ?? null,
        is_lake: closestWater?.isLake ?? false,
        direction: closestWater?.direction ?? null,
      }),
      hud_headline: hudHeadline,
      spoken_answer: spokenAnswer,
      buyer_verify_q: verifyQ,
      proof_worth_showing: Boolean(savedProof),
      source_type: 'geo_map',
      source_doc_id: closestWater?.osmId || 'osm_overpass_500m',
      source_page: 1,
      crop_bbox_norm: savedProof ? '0,0,1000,1000' : '',
      proof_excerpt: closestWater ? `${closestWater.label} at ${closestWater.distanceM}m (${closestWater.direction})` : 'No drain/lake in buffer',
      proof_caption: savedProof
        ? `500m Spatial Radar Proof: ${closestWater.label} mapped ${closestWater.distanceM}m ${closestWater.direction} of parcel`
        : '',
      proof_image_ref: savedProof?.relPath || '',
    });
  }

  // 3. Railway / Arterial Highway Noise vs Transit Access
  if (grouped.railRoad.length > 0) {
    const factKey = 'geo.rail_highway_noise';
    const factId = makeFactId(projectId, 'geo_site', factKey);
    const heavyRail = grouped.railRoad.find((r) => r.isHeavyRail);
    const metro = grouped.railRoad.find((r) => r.isMetro);
    const primary = heavyRail && heavyRail.distanceM <= 180 ? heavyRail : grouped.railRoad[0];

    let verdict = 'INFO';
    let severity = 1;
    let hudHeadline = `${primary.label} at ${primary.distanceM}m`.slice(0, 48);
    let spokenAnswer = `${primary.label} is ${primary.distanceM} meters ${primary.direction} of ${projectName}.`;
    let verifyQ = '';
    let proofWorth = false;

    if (heavyRail && heavyRail.distanceM <= 140) {
      verdict = heavyRail.distanceM <= 65 ? 'RISK' : 'WATCH';
      severity = heavyRail.distanceM <= 65 ? 3 : 2;
      proofWorth = true;
      hudHeadline = `Heavy rail track ${heavyRail.distanceM}m ${heavyRail.direction}`.slice(0, 48);
      spokenAnswer = `An active railway track (${heavyRail.label}) runs ${heavyRail.distanceM} meters ${heavyRail.direction} of ${projectName}. Expect train horn and vibration exposure on ${heavyRail.direction}-facing towers unless acoustic UPVC glazing is installed.`;
      verifyQ = `Ask whether ${heavyRail.direction}-facing windows use double-glazed acoustic glass to block railway noise.`;
    } else if (primary.highwayClass && primary.distanceM <= 70) {
      verdict = 'WATCH';
      severity = 2;
      proofWorth = true;
      hudHeadline = `High-traffic ${primary.highwayClass} road ${primary.distanceM}m ${primary.direction}`.slice(0, 48);
      spokenAnswer = `${projectName} sits ${primary.distanceM} meters ${primary.direction === 'on-site' ? 'along' : `from`} ${primary.label}, giving fast arterial access but higher traffic noise and dust for road-facing lower floors.`;
      verifyQ = `Compare road-facing vs internal courtyard stack pricing and check window acoustic spec along ${primary.label}.`;
    } else if (metro && metro.distanceM <= 500) {
      verdict = 'GOOD';
      severity = 2;
      hudHeadline = `Metro corridor within ${metro.distanceM}m (${metro.direction})`.slice(0, 48);
      spokenAnswer = `Strong transit advantage: ${metro.label} lies ${metro.distanceM} meters ${metro.direction} of ${projectName}, within walkable last-mile range without direct track-side vibration.`;
    }

    let savedProof = null;
    if (proofWorth) {
      savedProof = await maybeRenderGeoProof({
        factId,
        verdict,
        headline: hudHeadline,
        primaryFeatures: [primary, ...grouped.railRoad.slice(0, 2)],
      });
    }

    rows.push({
      fact_id: factId,
      project_id: projectId,
      project_name: projectName,
      tier,
      entity_type: 'geo_surroundings',
      entity_id: 'geo_site',
      entity_label: '500m Parcel Surroundings (Transit & Noise)',
      agent_id: 'karthik',
      domain: 'geo_hazard',
      fact_key: factKey,
      question_intents: 'noise|railway|train track|metro|highway|traffic|dust|connectivity',
      verdict,
      severity,
      confidence: 0.87,
      structured_json: JSON.stringify({
        nearest_label: primary.label,
        nearest_distance_m: primary.distanceM,
        direction: primary.direction,
        is_heavy_rail: Boolean(heavyRail && heavyRail.distanceM <= 180),
        is_metro_nearby: Boolean(metro),
      }),
      hud_headline: hudHeadline,
      spoken_answer: spokenAnswer,
      buyer_verify_q: verifyQ,
      proof_worth_showing: Boolean(savedProof),
      source_type: 'geo_map',
      source_doc_id: primary.osmId,
      source_page: 1,
      crop_bbox_norm: savedProof ? '0,0,1000,1000' : '',
      proof_excerpt: `${primary.label} at ${primary.distanceM}m (${primary.direction})`,
      proof_caption: savedProof
        ? `500m Spatial Radar Proof: ${primary.label} at ${primary.distanceM}m ${primary.direction}`
        : '',
      proof_image_ref: savedProof?.relPath || '',
    });
  }

  // 4. Nuisance / Industrial / Cemetery / Waste Plant Proximity (emit when detected)
  if (grouped.nuisance.length > 0) {
    const nearest = grouped.nuisance[0];
    if (nearest.distanceM <= 450) {
      const factKey = 'geo.nuisance_proximity';
      const factId = makeFactId(projectId, 'geo_site', factKey);
      const verdict = nearest.distanceM <= 180 ? 'RISK' : 'WATCH';
      const severity = nearest.distanceM <= 180 ? 3 : 2;
      const hudHeadline = `${nearest.label.slice(0, 30)} ${nearest.distanceM}m ${nearest.direction}`.slice(0, 48);
      const savedProof = await maybeRenderGeoProof({
        factId,
        verdict,
        headline: hudHeadline,
        primaryFeatures: grouped.nuisance,
      });

      rows.push({
        fact_id: factId,
        project_id: projectId,
        project_name: projectName,
        tier,
        entity_type: 'geo_surroundings',
        entity_id: 'geo_site',
        entity_label: '500m Parcel Surroundings (Landuse)',
        agent_id: 'karthik',
        domain: 'geo_hazard',
        fact_key: factKey,
        question_intents: 'industrial|factory|landfill|garbage|smell|cemetery|graveyard|stp|quarry|surroundings',
        verdict,
        severity,
        confidence: 0.85,
        structured_json: JSON.stringify({
          nuisance_kind: nearest.nuisanceKind,
          label: nearest.label,
          distance_m: nearest.distanceM,
          direction: nearest.direction,
        }),
        hud_headline: hudHeadline,
        spoken_answer: `OpenStreetMap flags ${nearest.label} approximately ${nearest.distanceM} meters ${nearest.direction} of ${projectName}. Buyers considering ${nearest.direction}-facing units should check on-site wind direction, odor, or truck activity.`,
        buyer_verify_q: `Visit the ${nearest.direction} boundary in person to check sightlines and any odor/activity from ${nearest.label}.`,
        proof_worth_showing: Boolean(savedProof),
        source_type: 'geo_map',
        source_doc_id: nearest.osmId,
        source_page: 1,
        crop_bbox_norm: savedProof ? '0,0,1000,1000' : '',
        proof_excerpt: `${nearest.label} at ${nearest.distanceM}m (${nearest.direction})`,
        proof_caption: savedProof
          ? `500m Spatial Radar Proof: ${nearest.label} mapped ${nearest.distanceM}m ${nearest.direction}`
          : '',
        proof_image_ref: savedProof?.relPath || '',
      });
    }
  }

  // 5. Connecting Approach Road Check
  if (grouped.accessRoads.length > 0) {
    const road = grouped.accessRoads[0];
    const factKey = 'geo.approach_road_access';
    const factId = makeFactId(projectId, 'geo_site', factKey);
    const isNarrowClass = ['service', 'unclassified'].includes(road.highwayClass) || (road.widthM && road.widthM < 9);
    const isStrongClass = ['primary', 'secondary', 'tertiary'].includes(road.highwayClass) || (road.widthM && road.widthM >= 15);
    const verdict = isNarrowClass ? 'WATCH' : isStrongClass ? 'GOOD' : 'INFO';
    const severity = isNarrowClass || isStrongClass ? 2 : 1;

    rows.push({
      fact_id: factId,
      project_id: projectId,
      project_name: projectName,
      tier,
      entity_type: 'geo_surroundings',
      entity_id: 'geo_site',
      entity_label: 'Approach Road Access',
      agent_id: 'karthik',
      domain: 'geo_hazard',
      fact_key: factKey,
      question_intents: 'approach road|road width|connecting road|bottleneck|entry road|traffic',
      verdict,
      severity,
      confidence: 0.82,
      structured_json: JSON.stringify({
        road_name: road.roadName,
        highway_class: road.highwayClass,
        width_m: road.widthM,
        lanes: road.lanes,
        surface: road.surface,
        distance_m: road.distanceM,
      }),
      hud_headline: `${road.roadName || road.highwayClass} (${road.widthM ? `${road.widthM}m` : road.highwayClass}) access`.slice(0, 48),
      spoken_answer: isNarrowClass
        ? `The closest mapped approach road to ${projectName} is classified as a ${road.highwayClass} road${road.roadName ? ` (${road.roadName})` : ''}${road.widthM ? ` at ${road.widthM}m width` : ''}, which can bottleneck during peak school/office hours or fire-tender access if not widened.`
        : `${projectName} connects directly via ${road.roadName || `a ${road.highwayClass} road`}${road.lanes ? ` (${road.lanes} lanes)` : ''}${road.widthM ? ` (${road.widthM}m wide)` : ''}, supporting smoother two-way entry and exit.`,
      buyer_verify_q: isNarrowClass
        ? 'Confirm the sanctioned CDP approach road width on the Plan Sanction drawing and whether road-widening relinquishment applies.'
        : '',
      proof_worth_showing: false,
      source_type: 'geo_map',
      source_doc_id: road.osmId,
      source_page: 1,
      crop_bbox_norm: '',
      proof_excerpt: `${road.label} ${road.detail}`.trim(),
      proof_caption: '',
      proof_image_ref: '',
    });
  }

  return rows;
}
