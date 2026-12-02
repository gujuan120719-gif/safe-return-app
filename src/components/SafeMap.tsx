import React, { useEffect, useRef } from 'react';
import 'ol/ol.css';
import Map from 'ol/Map';
import View from 'ol/View';
import TileLayer from 'ol/layer/Tile';
import XYZ from 'ol/source/XYZ';
import OSM from 'ol/source/OSM';
import { fromLonLat, toLonLat } from 'ol/proj';
import Feature from 'ol/Feature';
import Point from 'ol/geom/Point';
import LineString from 'ol/geom/LineString';
import VectorSource from 'ol/source/Vector';
import VectorLayer from 'ol/layer/Vector';
import { Style, Circle as CircleStyle, Fill, Stroke, Text } from 'ol/style';
import { LocationCoords, SafetyFacility, MapFilterState, RouteType, DestinationPoint } from '../types';
import { DualRouteResult } from '../services/pedestrianRouting';
import { LocateFixed, Plus, Minus } from 'lucide-react';

interface SafeMapProps {
  currentCoords: LocationCoords;
  hasRealGps: boolean;
  facilities: SafetyFacility[];
  filters: MapFilterState;
  showRoutes: boolean;
  selectedRouteType: RouteType;
  destination: DestinationPoint | null;
  candidatePoint: { latitude: number; longitude: number } | null;
  hasSelectedFacility: boolean;
  routeData: DualRouteResult | null;
  isLoadingRoute: boolean;
  isNavigating?: boolean;
  onFacilityClick?: (facility: SafetyFacility) => void;
  onCloseFacility?: () => void;
  onSelectCandidatePoint?: (coords: { latitude: number; longitude: number }) => void;
}

export const SafeMap: React.FC<SafeMapProps> = ({
  currentCoords,
  hasRealGps,
  facilities,
  filters,
  showRoutes,
  selectedRouteType,
  destination,
  candidatePoint,
  hasSelectedFacility,
  routeData,
  isLoadingRoute,
  isNavigating = false,
  onFacilityClick,
  onCloseFacility,
  onSelectCandidatePoint,
}) => {
  const mapElement = useRef<HTMLDivElement>(null);
  const mapRef = useRef<Map | null>(null);

  const userSourceRef = useRef<VectorSource>(new VectorSource());
  const facilitySourceRef = useRef<VectorSource>(new VectorSource());
  const routeSourceRef = useRef<VectorSource>(new VectorSource());
  const candidateSourceRef = useRef<VectorSource>(new VectorSource());
  const isFirstGpsCenteredRef = useRef(false);
  const lastFittedRouteRef = useRef<DualRouteResult | null>(null);

  // 지도 이벤트 핸들러에서 항상 최신 상태/콜백을 참조하기 위한 Ref
  const isNavigatingRef = useRef(isNavigating);
  const hasDestinationRef = useRef(Boolean(destination));
  const hasSelectedFacilityRef = useRef(hasSelectedFacility);
  const onFacilityClickRef = useRef(onFacilityClick);
  const onCloseFacilityRef = useRef(onCloseFacility);
  const onSelectCandidatePointRef = useRef(onSelectCandidatePoint);

  isNavigatingRef.current = isNavigating;
  hasDestinationRef.current = Boolean(destination);
  hasSelectedFacilityRef.current = hasSelectedFacility;
  onFacilityClickRef.current = onFacilityClick;
  onCloseFacilityRef.current = onCloseFacility;
  onSelectCandidatePointRef.current = onSelectCandidatePoint;

  // 브이월드 키 자동 인식 (언더바 여부 상관없이 모두 지원)
  const vworldKey = import.meta.env.VITE_VWORLD_API_KEY || (import.meta.env as any).VITEVWORLDAPIKEY;

  // 1. 지도 인스턴스 초기화
  useEffect(() => {
    if (!mapElement.current) return;

    const hasVworldKey = Boolean(vworldKey && vworldKey !== 'YOUR_VWORLD_API_KEY_HERE');
    const vworldSource = hasVworldKey
      ? new XYZ({
          url: `https://api.vworld.kr/req/wmts/1.0.0/${vworldKey}/Base/{z}/{y}/{x}.png`,
          maxZoom: 18, // 19레벨 이상 확대 시 깨진 타일 요청 대신 18레벨 타일을 부드럽게 확대 표시
        })
      : null;

    const baseLayer = new TileLayer({ source: vworldSource || new OSM() });

    // 브이월드 타일 연속 오류(도메인 미등록/서버 장애) 발생 시 즉시 OSM 지도로 자동 전환
    let tileErrorCount = 0;
    let switchedToOsm = false;
    if (vworldSource) {
      vworldSource.on('tileloaderror', () => {
        tileErrorCount++;
        if (tileErrorCount >= 4 && !switchedToOsm) {
          switchedToOsm = true;
          console.warn('브이월드 타일 오류 감지로 OpenStreetMap 기본 지도로 자동 전환합니다.');
          baseLayer.setSource(new OSM());
        }
      });
    }

    const routeLayer = new VectorLayer({
      source: routeSourceRef.current,
      zIndex: 5,
    });

    const facilityLayer = new VectorLayer({
      source: facilitySourceRef.current,
      zIndex: 10,
    });

    const candidateLayer = new VectorLayer({
      source: candidateSourceRef.current,
      zIndex: 15,
    });

    const userLayer = new VectorLayer({
      source: userSourceRef.current,
      zIndex: 20,
    });

    const initialCenter = fromLonLat([currentCoords.longitude, currentCoords.latitude]);

    const map = new Map({
      target: mapElement.current,
      layers: [baseLayer, routeLayer, facilityLayer, candidateLayer, userLayer],
      view: new View({
        center: initialCenter,
        zoom: 16,
        maxZoom: 19,
        minZoom: 10,
      }),
      controls: [],
    });

    // 길게 누르기(롱프레스) 감지 및 오작동 방지용 터치 제어
    let longPressTimer: ReturnType<typeof setTimeout> | null = null;
    let longPressTriggered = false;
    let pressStartPixel: [number, number] | null = null;

    const clearLongPress = () => {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
      pressStartPixel = null;
    };

    map.on('pointerdown', (evt) => {
      if (evt.originalEvent instanceof MouseEvent && evt.originalEvent.button !== 0) return;
      clearLongPress();
      longPressTriggered = false;
      pressStartPixel = [evt.pixel[0], evt.pixel[1]];
      const downCoordinate = evt.coordinate;

      longPressTimer = setTimeout(() => {
        longPressTriggered = true;
        if (isNavigatingRef.current) return;

        const lonLat = toLonLat(downCoordinate);
        onSelectCandidatePointRef.current?.({
          longitude: lonLat[0],
          latitude: lonLat[1],
        });
      }, 450);
    });

    map.on('pointermove', (evt) => {
      if (!pressStartPixel || !longPressTimer) return;
      const dx = evt.pixel[0] - pressStartPixel[0];
      const dy = evt.pixel[1] - pressStartPixel[1];
      if (Math.hypot(dx, dy) > 8) {
        clearLongPress();
      }
    });

    map.on('pointerup', () => {
      clearLongPress();
      if (longPressTriggered) {
        setTimeout(() => {
          longPressTriggered = false;
        }, 350);
      }
    });

    map.on('movestart', clearLongPress);

    const viewport = map.getViewport();
    viewport.addEventListener('pointercancel', clearLongPress);

    // 노트북 트랙패드 핀치줌(Ctrl + 휠) 시 브라우저 전체 화면이 확대되어 망가지는 현상 차단
    // 대신 지도 자체만 부드럽게 확대/축소되도록 변환
    const handleWheelIntercept = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const view = map.getView();
        const currentZoom = view.getZoom() ?? 16;
        const step = e.deltaY < 0 ? 0.5 : -0.5;
        const nextZoom = Math.min(19, Math.max(10, currentZoom + step));
        view.setZoom(nextZoom);
      }
    };
    const mapDiv = mapElement.current;
    mapDiv.addEventListener('wheel', handleWheelIntercept, { passive: false });

    // 지도 단타 터치 처리:
    // - 시설물 마커 터치 시 팝업 표시
    // - 이미 목적지가 설정되었거나 내비 주행 중일 때는 실수 터치를 원천 차단!
    // - 목적지가 없을 때만 '임시 선택 핀'을 띄워 확인 버튼을 누르게 유도
    map.on('singleclick', (evt) => {
      if (longPressTriggered) {
        longPressTriggered = false;
        return;
      }

      let clickedFacility = false;
      map.forEachFeatureAtPixel(evt.pixel, (feature) => {
        if (clickedFacility) return;
        const facilityData = feature.get('facilityData') as SafetyFacility;
        if (facilityData && onFacilityClickRef.current) {
          onFacilityClickRef.current(facilityData);
          clickedFacility = true;
        }
      });

      if (clickedFacility) return;
      if (isNavigatingRef.current) return;

      // 시설물 팝업이 열려 있었다면 빈 곳 터치 시 팝업만 닫음
      if (hasSelectedFacilityRef.current) {
        onCloseFacilityRef.current?.();
        return;
      }

      // 이미 원하는 목적지가 지정된 상태에서는 실수로 한 번 터치해도 절대 덮어쓰지 않음!
      // (새 위치로 바꾸고 싶을 때는 지도 길게 누르기 0.5초 사용)
      if (hasDestinationRef.current) {
        return;
      }

      const lonLat = toLonLat(evt.coordinate);
      onSelectCandidatePointRef.current?.({
        longitude: lonLat[0],
        latitude: lonLat[1],
      });
    });

    mapRef.current = map;

    return () => {
      clearLongPress();
      viewport.removeEventListener('pointercancel', clearLongPress);
      mapDiv.removeEventListener('wheel', handleWheelIntercept);
      map.setTarget(undefined);
    };
  }, [vworldKey]);

  // 2. 실제 GPS 위치 획득 시: 서울에 멈춰있지 않고 사용자의 실제 위치로 즉시 자동 카메라 이동!
  useEffect(() => {
    if (!mapRef.current) return;

    const userCoord = fromLonLat([currentCoords.longitude, currentCoords.latitude]);
    userSourceRef.current.clear();

    const pulseFeature = new Feature(new Point(userCoord));
    pulseFeature.setStyle(
      new Style({
        image: new CircleStyle({
          radius: 16,
          fill: new Fill({ color: 'rgba(37, 99, 235, 0.18)' }),
          stroke: new Stroke({ color: 'rgba(37, 99, 235, 0.5)', width: 1.5 }),
        }),
      })
    );

    const centerDot = new Feature(new Point(userCoord));
    centerDot.setStyle(
      new Style({
        image: new CircleStyle({
          radius: 8,
          fill: new Fill({ color: '#2563EB' }),
          stroke: new Stroke({ color: '#FFFFFF', width: 2.5 }),
        }),
      })
    );

    userSourceRef.current.addFeatures([pulseFeature, centerDot]);

    // 내비게이션 주행 중일 때는 17레벨로 줌인하여 사용자 위치를 계속 추적
    if (isNavigating && mapRef.current) {
      mapRef.current.getView().animate({
        center: userCoord,
        zoom: 17,
        duration: 400,
      });
    } else if (hasRealGps && !isFirstGpsCenteredRef.current) {
      // 첫 실제 GPS 감지 시 또는 사용자가 다른 지역에 있을 때 지도를 해당 지역으로 자동 이동!
      isFirstGpsCenteredRef.current = true;
      mapRef.current.getView().animate({
        center: userCoord,
        zoom: 16,
        duration: 800,
      });
    }
  }, [currentCoords, hasRealGps, isNavigating]);

  // 3. 방범 시설물 마커 렌더링 (CCTV / 가로등 / 비상벨)
  useEffect(() => {
    facilitySourceRef.current.clear();

    facilities.forEach((item) => {
      if (item.type === 'CCTV' && !filters.cctv) return;
      if (item.type === 'STREETLIGHT' && !filters.streetlight) return;
      if (item.type === 'BELL' && !filters.bell) return;

      const coord = fromLonLat([item.longitude, item.latitude]);
      const feature = new Feature({
        geometry: new Point(coord),
        facilityData: item,
      });

      let bgColor = '#3B82F6';
      let symbol = '📷';

      if (item.type === 'STREETLIGHT') {
        bgColor = '#F59E0B';
        symbol = '💡';
      } else if (item.type === 'BELL') {
        bgColor = '#EF4444';
        symbol = '🚨';
      }

      feature.setStyle(
        new Style({
          image: new CircleStyle({
            radius: 11,
            fill: new Fill({ color: bgColor }),
            stroke: new Stroke({ color: '#FFFFFF', width: 2 }),
          }),
          text: new Text({
            text: symbol,
            font: '10px sans-serif',
            offsetY: 1,
          }),
        })
      );

      facilitySourceRef.current.addFeature(feature);
    });
  }, [facilities, filters]);

  // 4. 보행자 전용 도로망 궤적 렌더링 (차도/고속도로 배제)
  useEffect(() => {
    routeSourceRef.current.clear();

    if (!destination || !showRoutes || !currentCoords) return;

    const destCoord = fromLonLat([destination.longitude, destination.latitude]);

    // 목적지 핀 마커
    const destFeature = new Feature({
      geometry: new Point(destCoord),
    });
    destFeature.setStyle(
      new Style({
        image: new CircleStyle({
          radius: 10,
          fill: new Fill({ color: '#E11D48' }),
          stroke: new Stroke({ color: '#FFFFFF', width: 2.5 }),
        }),
        text: new Text({
          text: destination.name,
          font: 'bold 12px Pretendard, sans-serif',
          offsetY: -18,
          fill: new Fill({ color: '#0F172A' }),
          stroke: new Stroke({ color: '#FFFFFF', width: 3 }),
        }),
      })
    );

    if (routeData) {
      const isSafeSelected = selectedRouteType === 'safe';

      // 1) 최단 지름길 (보행자 골목길)
      const shortestCoords = routeData.shortestRoute.coordinates.map((c) => fromLonLat(c));
      const shortestRouteFeature = new Feature({
        geometry: new LineString(shortestCoords),
      });
      shortestRouteFeature.setStyle(
        new Style({
          stroke: new Stroke({
            color: !isSafeSelected ? '#E11D48' : 'rgba(225, 29, 72, 0.35)',
            width: !isSafeSelected ? 6 : 3,
            lineDash: [8, 6],
            lineCap: 'round',
          }),
        })
      );

      // 2) 안심 우회로 (가로등/CCTV 밀집 보행로)
      const safeCoords = routeData.safeRoute.coordinates.map((c) => fromLonLat(c));
      const safeRouteFeature = new Feature({
        geometry: new LineString(safeCoords),
      });
      safeRouteFeature.setStyle(
        new Style({
          stroke: new Stroke({
            color: isSafeSelected ? '#059669' : 'rgba(5, 150, 105, 0.35)',
            width: isSafeSelected ? 7 : 4,
            lineCap: 'round',
          }),
        })
      );

      // 출발/도착 핀과 실제 도로 시작/끝점이 건물 내부 등으로 떨어져 있을 경우 점선으로 자연스럽게 연결
      const activeCoords = isSafeSelected ? safeCoords : shortestCoords;
      const connectorFeatures: Feature<LineString>[] = [];
      if (activeCoords.length > 0) {
        const userMerc = fromLonLat([currentCoords.longitude, currentCoords.latitude]);
        const startSnap = activeCoords[0];
        const endSnap = activeCoords[activeCoords.length - 1];

        const connectorStyle = new Style({
          stroke: new Stroke({
            color: isSafeSelected ? 'rgba(5, 150, 105, 0.55)' : 'rgba(225, 29, 72, 0.55)',
            width: 3,
            lineDash: [4, 6],
            lineCap: 'round',
          }),
        });

        const startConn = new Feature({ geometry: new LineString([userMerc, startSnap]) });
        startConn.setStyle(connectorStyle);
        const endConn = new Feature({ geometry: new LineString([endSnap, destCoord]) });
        endConn.setStyle(connectorStyle);
        connectorFeatures.push(startConn, endConn);
      }

      if (isSafeSelected) {
        routeSourceRef.current.addFeatures([...connectorFeatures, shortestRouteFeature, safeRouteFeature, destFeature]);
      } else {
        routeSourceRef.current.addFeatures([...connectorFeatures, safeRouteFeature, shortestRouteFeature, destFeature]);
      }

      // 새 경로가 계산되었을 때만 화면에 출발지와 목적지 전체가 들어오도록 자동 줌 (내비 주행 중 제외)
      if (mapRef.current && !isNavigating && routeData !== lastFittedRouteRef.current) {
        lastFittedRouteRef.current = routeData;
        const extent = routeSourceRef.current.getExtent();
        if (extent && isFinite(extent[0])) {
          mapRef.current.getView().fit(extent, {
            padding: [90, 40, 220, 40],
            duration: 500,
            maxZoom: 17,
          });
        }
      }
    } else {
      lastFittedRouteRef.current = null;
      routeSourceRef.current.addFeature(destFeature);
    }
  }, [destination, routeData, showRoutes, selectedRouteType, currentCoords, isNavigating]);

  // 5. 목적지 확정 전 임시 선택 핀 렌더링 (실수 터치 방지용)
  useEffect(() => {
    candidateSourceRef.current.clear();
    if (!candidatePoint) return;

    const coord = fromLonLat([candidatePoint.longitude, candidatePoint.latitude]);

    const outerRing = new Feature({
      geometry: new Point(coord),
    });
    outerRing.setStyle(
      new Style({
        image: new CircleStyle({
          radius: 16,
          fill: new Fill({ color: 'rgba(245, 158, 11, 0.22)' }),
          stroke: new Stroke({ color: '#F59E0B', width: 2, lineDash: [4, 4] }),
        }),
      })
    );

    const pinDot = new Feature({
      geometry: new Point(coord),
    });
    pinDot.setStyle(
      new Style({
        image: new CircleStyle({
          radius: 8,
          fill: new Fill({ color: '#F59E0B' }),
          stroke: new Stroke({ color: '#FFFFFF', width: 2.5 }),
        }),
        text: new Text({
          text: '선택 위치 (확인 필요)',
          font: 'bold 12px Pretendard, sans-serif',
          offsetY: -22,
          fill: new Fill({ color: '#B45309' }),
          stroke: new Stroke({ color: '#FFFFFF', width: 3 }),
        }),
      })
    );

    candidateSourceRef.current.addFeatures([outerRing, pinDot]);
  }, [candidatePoint]);

  // 플로팅 내 위치 바로가기
  const handleRecenter = () => {
    if (!mapRef.current) return;
    mapRef.current.getView().animate({
      center: fromLonLat([currentCoords.longitude, currentCoords.latitude]),
      zoom: 16,
      duration: 500,
    });
  };

  const handleZoom = (delta: number) => {
    if (!mapRef.current) return;
    const view = mapRef.current.getView();
    view.cancelAnimations();
    const currentZoom = view.getZoom() ?? 16;
    const targetZoom = Math.min(19, Math.max(10, Math.round(currentZoom + delta)));
    view.animate({
      zoom: targetZoom,
      duration: 200,
    });
  };

  return (
    <div className="map-wrapper">
      <div ref={mapElement} className="ol-map-container" />

      {/* 우측 플로팅 컨트롤 */}
      <div className="original-map-controls">
        <button className="original-ctrl-btn" onClick={handleRecenter} title="내 위치로 이동">
          <LocateFixed size={18} color="#0F172A" />
        </button>
        <div className="zoom-btn-group">
          <button className="original-ctrl-btn zoom-top" onClick={() => handleZoom(1)} title="확대">
            <Plus size={16} color="#0F172A" />
          </button>
          <button className="original-ctrl-btn zoom-bottom" onClick={() => handleZoom(-1)} title="축소">
            <Minus size={16} color="#0F172A" />
          </button>
        </div>
      </div>
    </div>
  );
};
