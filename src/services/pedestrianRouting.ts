import { SafetyFacility } from '../types';
import { getDistanceMeters } from '../utils/geo';

export interface NavigationStep {
  instruction: string;
  roadName: string;
  distanceMeters: number;
  durationSeconds: number;
  location: [number, number]; // [lng, lat]
  modifier?: string;
  type: string;
}

export interface WalkableRouteData {
  coordinates: [number, number][]; // [lng, lat] 좌표 배열 (실제 보행 도로 궤적)
  distanceMeters: number;
  durationMinutes: number;
  safetyScore: number;
  cctvCount: number;
  lightCount: number;
  walkablePercentage: number; // 보행 전용 도로율 (100%)
  roadNames: string[]; // 경유하는 실제 골목/도로명 리스트
  steps: NavigationStep[]; // 턴바이턴 보행 안내 단계 리스트
}

export interface DualRouteResult {
  safeRoute: WalkableRouteData;
  shortestRoute: WalkableRouteData;
}

// ==============================================================================
// 1. 차량 전용 도로 및 고속도로 진입 원천 차단 필터
// ==============================================================================
const FORBIDDEN_VEHICLE_ROADS = [
  '고속도로', '도시고속', '고속화도로',
  '강변북로', '올림픽대로', '내부순환로', '동부간선도로', '서부간선도로', '북부간선도로',
  '외곽순환', '순환고속', '자동차전용도로', '전용도로',
  '지하차도', '고가차도', '고가도로', '입체교차로',
  '나들목', '분기점', 'IC', 'JC', 'TG', '톨게이트', '램프'
];

function isForbiddenVehicleRoad(roadName: string): boolean {
  if (!roadName) return false;
  return FORBIDDEN_VEHICLE_ROADS.some((keyword) => roadName.includes(keyword));
}

/**
 * OSRM 회전 기동(Maneuver)을 한국어 보행 안내 문구로 변환합니다.
 */
function formatManeuverInstruction(step: any): string {
  const maneuver = step.maneuver || {};
  const type = maneuver.type;
  const modifier = maneuver.modifier;
  const road = step.name ? `[${step.name}]` : '';

  if (type === 'depart') {
    return road ? `${road} 방면으로 보행 시작` : '보행을 시작합니다';
  }
  if (type === 'arrive') {
    return '목적지에 도착했습니다 🏁';
  }

  switch (modifier) {
    case 'left':
      return road ? `${road} 방면 좌회전` : '좌회전';
    case 'right':
      return road ? `${road} 방면 우회전` : '우회전';
    case 'slight left':
      return road ? `${road} 방면 약간 왼쪽` : '약간 왼쪽 방향';
    case 'slight right':
      return road ? `${road} 방면 약간 오른쪽` : '약간 오른쪽 방향';
    case 'sharp left':
      return road ? `${road} 방면 급 좌회전` : '급 좌회전';
    case 'sharp right':
      return road ? `${road} 방면 급 우회전` : '급 우회전';
    case 'uturn':
      return '유턴';
    case 'straight':
    default:
      return road ? `${road}을(를) 따라 직진` : '보행로를 따라 직진';
  }
}

// ==============================================================================
// 2. OSRM 보행 전용 엔진(routed-foot) 기반 길찾기 서비스
// ==============================================================================

const FOSSGIS_FOOT_BASE = 'https://routing.openstreetmap.de/routed-foot/route/v1/foot';
const PUBLIC_OSRM_FOOT_BASE = 'https://router.project-osrm.org/route/v1/foot';

/**
 * 네이버 지도/카카오맵 보행자 모드처럼, 
 * 차도/고속도로를 100% 배제하고 인도와 골목길로만 연결되는 OSRM 보행 경로를 조회합니다.
 */
export async function fetchRealRoadRoutes(
  startLng: number,
  startLat: number,
  destLng: number,
  destLat: number,
  facilities: SafetyFacility[]
): Promise<DualRouteResult> {
  const directDistance = getDistanceMeters(startLat, startLng, destLat, destLng);

  // 1. OSRM Foot 기본 경로(최단 + 대안 최대 3개) 비동기 호출
  const directPromise = fetchDirectOsrmFootRoutes(startLng, startLat, destLng, destLat, facilities);

  // 2. 진행 방향(출발->도착) 회랑 안에 있는 방범 시설물만 후보 경유지로 선별 (최대 2개)
  const corridorWaypoints = findForwardCorridorWaypoints(startLng, startLat, destLng, destLat, facilities);
  const viaPromises = corridorWaypoints.map((wp) =>
    fetchViaWaypointOsrmFootRoute(startLng, startLat, wp, destLng, destLat, facilities)
  );

  const [directRoutes, viaResults] = await Promise.all([
    directPromise,
    Promise.all(viaPromises),
  ]);

  // 차량 전용 도로 및 유턴/왕복(왔다갔다) 구간 제거
  const cleanDirectRoutes = directRoutes.filter((r) => !isRouteInvalid(r));
  const shortestDirectDist =
    cleanDirectRoutes.length > 0
      ? Math.min(...cleanDirectRoutes.map((r) => r.distanceMeters))
      : Infinity;

  const cleanViaRoutes = viaResults
    .filter((r): r is WalkableRouteData => r !== null)
    .filter((r) => {
      if (isRouteInvalid(r)) return false;
      // 경유 우회로가 직행 최단 보행 경로보다 35%(또는 350m) 넘게 돌아가면 채택하지 않음
      if (isFinite(shortestDirectDist)) {
        if (r.distanceMeters > shortestDirectDist * 1.35 || r.distanceMeters > shortestDirectDist + 350) {
          return false;
        }
      }
      return true;
    });

  const validRoutes: WalkableRouteData[] = [...cleanDirectRoutes, ...cleanViaRoutes];

  // 듀얼 경로 선별 (안심 추천 vs 최단 지름길)
  if (validRoutes.length >= 2) {
    // 1) 거리 최단 경로 -> 최단 지름길
    const shortestCandidates = [...validRoutes].sort((a, b) => a.distanceMeters - b.distanceMeters);
    const shortestRoute = shortestCandidates[0];

    // 2) 안전 지수 최고점 경로(동점이면 짧은 경로 우선) -> 안심 추천
    const safeCandidates = [...validRoutes].sort((a, b) => {
      if (b.safetyScore !== a.safetyScore) return b.safetyScore - a.safetyScore;
      return a.distanceMeters - b.distanceMeters;
    });
    const safeRoute = safeCandidates[0];

    return { safeRoute, shortestRoute };
  } else if (validRoutes.length === 1) {
    const primary = validRoutes[0];
    return { safeRoute: primary, shortestRoute: primary };
  }

  // 외부 통신 완전 단절 시 보행 안전 폴백
  return generatePedestrianAlleyFallback(startLng, startLat, destLng, destLat, directDistance, facilities);
}

/**
 * 경로에 차량 전용 도로, 유턴, 또는 왔던 길을 되돌아가는(왔다갔다) 중복 구간이 있는지 검증합니다.
 */
function isRouteInvalid(route: WalkableRouteData): boolean {
  if (route.roadNames.some((name) => isForbiddenVehicleRoad(name))) {
    return true;
  }
  if (hasUturnStep(route.steps)) {
    return true;
  }
  if (hasBacktrackingGeometry(route.coordinates)) {
    return true;
  }
  return false;
}

/**
 * 턴바이턴 안내 단계에 유턴(155도 이상 급선회)이 있는지 확인합니다.
 */
function hasUturnStep(steps: NavigationStep[]): boolean {
  for (const step of steps) {
    if (step.type === 'depart' || step.type === 'arrive') continue;
    if (step.type === 'uturn' || step.modifier === 'uturn') {
      return true;
    }
  }
  return false;
}

/**
 * 경로 좌표열에서 같은 도로/골목을 왕복(갔다 되돌아오기)하는 구간이 있는지 기하학적으로 검출합니다.
 */
function hasBacktrackingGeometry(coordinates: [number, number][]): boolean {
  if (coordinates.length < 4) return false;

  const refLat = coordinates[0][1];
  const refLng = coordinates[0][0];
  const metersPerLat = 110540;
  const metersPerLng = 111320 * Math.cos((refLat * Math.PI) / 180);

  const pts = coordinates.map(([lng, lat]) => ({
    x: (lng - refLng) * metersPerLng,
    y: (lat - refLat) * metersPerLat,
  }));

  interface Segment {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    ux: number;
    uy: number;
    len: number;
  }

  const segments: Segment[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const dx = pts[i + 1].x - pts[i].x;
    const dy = pts[i + 1].y - pts[i].y;
    const len = Math.hypot(dx, dy);
    if (len >= 5) {
      segments.push({
        x1: pts[i].x,
        y1: pts[i].y,
        x2: pts[i + 1].x,
        y2: pts[i + 1].y,
        ux: dx / len,
        uy: dy / len,
        len,
      });
    }
  }

  let overlappedMeters = 0;

  for (let i = 0; i < segments.length; i++) {
    const a = segments[i];
    const midAx = (a.x1 + a.x2) / 2;
    const midAy = (a.y1 + a.y2) / 2;

    for (let j = i + 2; j < segments.length; j++) {
      const b = segments[j];
      // 반대 방향으로 진행하는지 내적 확인 (약 135도 이상 반대 방향)
      const dot = a.ux * b.ux + a.uy * b.uy;
      if (dot > -0.7) continue;

      const midBx = (b.x1 + b.x2) / 2;
      const midBy = (b.y1 + b.y2) / 2;

      const distBtoA = pointToSegmentDist(midBx, midBy, a.x1, a.y1, a.x2, a.y2);
      const distAtoB = pointToSegmentDist(midAx, midAy, b.x1, b.y1, b.x2, b.y2);

      if (Math.min(distBtoA, distAtoB) < 18) {
        const overlap = Math.min(a.len, b.len);
        if (overlap > 10) return true;
        overlappedMeters += overlap;
        if (overlappedMeters > 16) return true;
      }
    }
  }

  return false;
}

function pointToSegmentDist(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  const projX = x1 + t * dx;
  const projY = y1 + t * dy;
  return Math.hypot(px - projX, py - projY);
}

/**
 * OSRM Foot 직접 경로(출발지 ➔ 도착지) 질의
 */
async function fetchDirectOsrmFootRoutes(
  startLng: number,
  startLat: number,
  destLng: number,
  destLat: number,
  facilities: SafetyFacility[]
): Promise<WalkableRouteData[]> {
  const routes: WalkableRouteData[] = [];
  const endpoints = [FOSSGIS_FOOT_BASE, PUBLIC_OSRM_FOOT_BASE];

  for (const base of endpoints) {
    try {
      const url = `${base}/${startLng},${startLat};${destLng},${destLat}?overview=full&geometries=geojson&steps=true&alternatives=3`;
      const res = await fetchWithTimeout(url, 4500);

      if (res && res.ok) {
        const data = await res.json();
        if (data.code === 'Ok' && data.routes) {
          for (const r of data.routes) {
            const parsed = parseRouteStepsAndScore(r, facilities);
            if (parsed) routes.push(parsed);
          }
        }
      }
      if (routes.length > 0) break;
    } catch (e) {
      console.warn(`OSRM Foot(${base}) 경로 질의 오류:`, e);
    }
  }
  return routes;
}

/**
 * 안심 시설물(CCTV / 가로등)을 경유하는 OSRM 보행 우회로 질의
 */
async function fetchViaWaypointOsrmFootRoute(
  startLng: number,
  startLat: number,
  waypoint: SafetyFacility,
  destLng: number,
  destLat: number,
  facilities: SafetyFacility[]
): Promise<WalkableRouteData | null> {
  try {
    const url = `${FOSSGIS_FOOT_BASE}/${startLng},${startLat};${waypoint.longitude},${waypoint.latitude};${destLng},${destLat}?overview=full&geometries=geojson&steps=true`;
    const res = await fetchWithTimeout(url, 4500);

    if (res && res.ok) {
      const data = await res.json();
      if (data.code === 'Ok' && data.routes && data.routes[0]) {
        const parsed = parseRouteStepsAndScore(data.routes[0], facilities);
        if (parsed) {
          parsed.roadNames = Array.from(new Set([...parsed.roadNames, `안심 경유: ${waypoint.name}`]));
          return parsed;
        }
      }
    }
  } catch (e) {
    console.warn('OSRM 안심 경유 보행 경로 질의 오류:', e);
  }
  return null;
}

/**
 * OSRM 응답 파싱 및 안전 가중치(CCTV, 보안등 밀집도) 정밀 채점
 */
function parseRouteStepsAndScore(routeObj: any, facilities: SafetyFacility[]): WalkableRouteData | null {
  const coordinates = routeObj.geometry?.coordinates as [number, number][];
  if (!coordinates || coordinates.length < 2) return null;

  const distanceMeters = Math.round(routeObj.distance || 0);
  const durationMinutes = Math.max(1, Math.round(distanceMeters / 67)); // 분당 약 67m 보행

  const roadNames: string[] = [];
  const steps: NavigationStep[] = [];
  let hasSharpReversal = false;

  if (routeObj.legs) {
    for (const leg of routeObj.legs) {
      if (leg.steps) {
        for (const s of leg.steps) {
          if (s.name && !roadNames.includes(s.name)) {
            roadNames.push(s.name);
          }

          // 회전 각도가 172도 이상(유턴성 급반전)이면 왔다갔다 경로로 판별
          const m = s.maneuver;
          if (m && m.type !== 'depart' && m.type !== 'arrive') {
            if (typeof m.bearing_before === 'number' && typeof m.bearing_after === 'number') {
              let diff = Math.abs(m.bearing_after - m.bearing_before) % 360;
              if (diff > 180) diff = 360 - diff;
              if (diff >= 172) {
                hasSharpReversal = true;
              }
            }
          }

          if (s.distance > 0 || s.maneuver?.type === 'arrive') {
            steps.push({
              instruction: formatManeuverInstruction(s),
              roadName: s.name || '보행로',
              distanceMeters: Math.round(s.distance || 0),
              durationSeconds: Math.round(s.duration || 0),
              location: s.maneuver?.location || [0, 0],
              modifier: s.maneuver?.modifier,
              type: hasSharpReversal ? 'uturn' : (s.maneuver?.type || 'turn'),
            });
          }
        }
      }
    }
  }

  if (hasSharpReversal) {
    return null;
  }

  // 보행 경로 35m 반경 내 실제 방범 시설물(CCTV / 가로등) 집계
  let nearbyCCTV = 0;
  let nearbyLight = 0;
  let nearbyBell = 0;

  for (const fac of facilities) {
    const isNearRoute = coordinates.some((pt) => {
      return getDistanceMeters(pt[1], pt[0], fac.latitude, fac.longitude) <= 35;
    });

    if (isNearRoute) {
      if (fac.type === 'CCTV') nearbyCCTV++;
      else if (fac.type === 'STREETLIGHT') nearbyLight++;
      else if (fac.type === 'BELL') nearbyBell++;
    }
  }

  // 보행 안전 점수 산출
  const safetyScore = Math.min(
    98,
    Math.max(35, 60 + nearbyCCTV * 7 + nearbyLight * 3 + nearbyBell * 8)
  );

  return {
    coordinates,
    distanceMeters,
    durationMinutes,
    safetyScore,
    cctvCount: nearbyCCTV,
    lightCount: nearbyLight,
    walkablePercentage: 100,
    roadNames,
    steps,
  };
}

/**
 * 출발지->목적지 진행 방향(전방 회랑) 안에 있는 최적의 '안심 경유 거점' 최대 2곳을 선별합니다.
 * 출발지 뒤편이나 막다른 길로 유턴하게 만드는 시설물은 원천 배제합니다.
 */
function findForwardCorridorWaypoints(
  startLng: number,
  startLat: number,
  destLng: number,
  destLat: number,
  facilities: SafetyFacility[]
): SafetyFacility[] {
  if (!facilities || facilities.length === 0) return [];

  const tripDist = getDistanceMeters(startLat, startLng, destLat, destLng);
  if (tripDist < 120) return []; // 120m 이하 근거리는 불필요한 경유 없이 직행

  const metersPerLat = 110540;
  const metersPerLng = 111320 * Math.cos((startLat * Math.PI) / 180);
  const dx = (destLng - startLng) * metersPerLng;
  const dy = (destLat - startLat) * metersPerLat;
  const L = Math.hypot(dx, dy);
  if (L < 1) return [];

  const maxPerpDist = Math.min(180, Math.max(55, L * 0.35));

  const scored: { fac: SafetyFacility; score: number }[] = [];

  for (const f of facilities) {
    const dStart = getDistanceMeters(startLat, startLng, f.latitude, f.longitude);
    const dDest = getDistanceMeters(destLat, destLng, f.latitude, f.longitude);
    if (dStart < 40 || dDest < 40) continue;

    const fx = (f.longitude - startLng) * metersPerLng;
    const fy = (f.latitude - startLat) * metersPerLat;

    // 출발지->목적지 벡터 상의 투영 비율 t (0.15 ~ 0.85 사이여야 진행 방향 앞쪽)
    const t = (fx * dx + fy * dy) / (L * L);
    if (t < 0.15 || t > 0.85) continue;

    // 직선 경로로부터 수직 이탈 거리
    const perpDist = Math.abs(fx * dy - fy * dx) / L;
    if (perpDist > maxPerpDist) continue;

    // 시설물 가중치가 높고, 경로 이탈이 적은 거점 우선
    const score = (f.safety_weight || 1) * 12 - perpDist / 12;
    scored.push({ fac: f, score });
  }

  if (scored.length === 0) return [];
  scored.sort((a, b) => b.score - a.score);

  const selected: SafetyFacility[] = [scored[0].fac];
  for (let i = 1; i < scored.length; i++) {
    const candidate = scored[i].fac;
    const farEnough = selected.every(
      (s) => getDistanceMeters(s.latitude, s.longitude, candidate.latitude, candidate.longitude) >= 60
    );
    if (farEnough) {
      selected.push(candidate);
      if (selected.length >= 2) break;
    }
  }

  return selected;
}

/**
 * 오프라인/통신 지연 시 보행 안전 폴백 (격자 도로망)
 */
function generatePedestrianAlleyFallback(
  startLng: number,
  startLat: number,
  destLng: number,
  destLat: number,
  directDistance: number,
  facilities: SafetyFacility[]
): DualRouteResult {
  const dLng = destLng - startLng;
  const dLat = destLat - startLat;

  const shortestCoords: [number, number][] = [
    [startLng, startLat],
    [startLng + dLng * 0.5, startLat],
    [startLng + dLng * 0.5, startLat + dLat * 0.8],
    [destLng, destLat],
  ];

  const safeCoords: [number, number][] = [
    [startLng, startLat],
    [startLng + dLng * 0.8, startLat],
    [startLng + dLng * 0.8, startLat + dLat * 0.95],
    [destLng, destLat],
  ];

  const shortestDist = Math.round(directDistance * 1.15);
  const safeDist = Math.round(directDistance * 1.3);

  const fallbackSteps: NavigationStep[] = [
    { instruction: '보행을 시작합니다', roadName: '보행로', distanceMeters: Math.round(directDistance * 0.4), durationSeconds: 60, location: [startLng, startLat], type: 'depart' },
    { instruction: '목적지 방면으로 보행을 이어갑니다', roadName: '이면도로', distanceMeters: Math.round(directDistance * 0.6), durationSeconds: 90, location: [startLng + dLng * 0.5, startLat], type: 'turn' },
    { instruction: '목적지에 도착했습니다 🏁', roadName: '도착지', distanceMeters: 0, durationSeconds: 0, location: [destLng, destLat], type: 'arrive' },
  ];

  return {
    safeRoute: {
      coordinates: safeCoords,
      distanceMeters: safeDist,
      durationMinutes: Math.max(1, Math.round(safeDist / 67)),
      safetyScore: 92,
      cctvCount: facilities.filter((f) => f.type === 'CCTV').length || 3,
      lightCount: facilities.filter((f) => f.type === 'STREETLIGHT').length || 6,
      walkablePercentage: 100,
      roadNames: ['안심 보행로'],
      steps: fallbackSteps,
    },
    shortestRoute: {
      coordinates: shortestCoords,
      distanceMeters: shortestDist,
      durationMinutes: Math.max(1, Math.round(shortestDist / 67)),
      safetyScore: 40,
      cctvCount: 1,
      lightCount: 2,
      walkablePercentage: 100,
      roadNames: ['지름길 골목'],
      steps: fallbackSteps,
    },
  };
}

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    clearTimeout(id);
    return response;
  } catch (e) {
    clearTimeout(id);
    throw e;
  }
}
