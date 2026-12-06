const SUBWAY_CODE_TO_LINE = {
  1: { name: '1호선', badge: 'line-1', color: '#0052A4', key: 'line1', id: '1001' },
  2: { name: '2호선', badge: 'line-2', color: '#00A84D', key: 'line2', id: '1002' },
  3: { name: '3호선', badge: 'line-3', color: '#EF7C1C', key: 'line3', id: '1003' },
  4: { name: '4호선', badge: 'line-4', color: '#00A5DE', key: 'line4', id: '1004' },
  5: { name: '5호선', badge: 'line-5', color: '#996CAC', key: 'line5', id: '1005' },
  6: { name: '6호선', badge: 'line-6', color: '#CD7C2F', key: 'line6', id: '1006' },
  7: { name: '7호선', badge: 'line-7', color: '#747F00', key: 'line7', id: '1007' },
  8: { name: '8호선', badge: 'line-5', color: '#E6186C', key: 'line5', id: '1008' },
  9: { name: '9호선', badge: 'line-9', color: '#BDB092', key: 'line9', id: '1009' },
  109: { name: '신분당선', badge: 'line-sb', color: '#D4003B', key: 'lineSB', id: '1077' },
  116: { name: '수인분당', badge: 'line-bd', color: '#FABE00', key: 'lineBD', id: '1075' }
};

function convertOdsayPaths(paths, sx, sy, ex, ey) {
  const subwayQueries = new Map(); // "station|updn" -> { station, wantUpdn }
  const seoulArsSet = new Set();
  const gbisStopSet = new Set();

  const odsayRoutes = paths.slice(0, 6).map((p, idx) => {
    const info = p.info || {};
    const subPaths = p.subPath || [];
    const segments = [];
    let transitCount = 0;

    subPaths.forEach((sp, sIdx) => {
      const type = sp.trafficType; // 1=지하철, 2=버스, 3=도보
      const sec = Math.max(30, Number(sp.sectionTime || 1) * 60);
      const dist = Number(sp.distance || 0);

      if (type === 3) {
        if (dist <= 0 && sec <= 30) return;
        const nextSp = subPaths[sIdx + 1];
        const prevSp = subPaths[sIdx - 1];
        if (nextSp && (nextSp.trafficType === 1 || nextSp.trafficType === 2)) {
          // Transfer or Boarding walk -> attach Domino Transfer node!
          const lane = (nextSp.lane && nextSp.lane[0]) || {};
          const stops = nextSp.passStopList?.stations || [];
          const firstStop = stops[0] || {};
          const isImmediate = transitCount === 0;
          let slotKey = '';
          let targetLineKey = 'bus';
          let label = '';

          if (nextSp.trafficType === 1) {
            const meta = SUBWAY_CODE_TO_LINE[lane.subwayCode] || { name: lane.name || '지하철', key: 'line1' };
            const stName = String(nextSp.startName || firstStop.stationName || '').replace(/역$/, '');
            const wantUpdn = nextSp.wayCode === 1 ? '상행' : '하행';
            slotKey = `${stName}_${meta.name}`;
            targetLineKey = meta.key;
            label = `${stName}역 (${meta.name} ${wantUpdn} 승차)`;
            if (stName) subwayQueries.set(`${stName}|${wantUpdn}`, { station: stName, wantUpdn });
          } else {
            const busNo = String(lane.busNo || '버스');
            const ars = String(firstStop.arsID || '').replace(/-/g, '');
            const localId = String(firstStop.localStationID || '');
            const stName = String(nextSp.startName || firstStop.stationName || '정류장');
            slotKey = `bus_${ars || localId || stName}_${busNo}`;
            label = `${stName} (${busNo} 승차)`;
            if (ars && ars !== '0' && ars.length === 5) seoulArsSet.add(ars);
            else if (localId && localId !== '0') gbisStopSet.add(localId);
          }

          segments.push({
            kind: 'transfer',
            isImmediateLive: isImmediate,
            station: label,
            stationName: String(nextSp.startName || '환승역'),
            coords: firstStop.y && firstStop.x ? [Number(firstStop.y), Number(firstStop.x)] : [sy, sx],
            distanceM: Math.max(40, dist),
            baseWalkSec: Math.max(35, Math.round(Math.max(40, dist) / 1.2)),
            targetLineKey,
            arrivalSlotKey: slotKey,
            fastCar: 5,
            fastDoor: nextSp.door ? `${nextSp.door} 출입문` : '빠른환승',
            fastTip: nextSp.door ? `${nextSp.startName}역 빠른 환승 문: ${nextSp.door}` : `${nextSp.startName} 방면 도보 ${dist}m 이동`
          });
        } else {
          // Final walk to destination
          const lastCoords = prevSp?.endY && prevSp?.endX ? [Number(prevSp.endY), Number(prevSp.endX)] : [sy, sx];
          segments.push({
            kind: 'walk',
            phase: prevSp ? 'last' : 'first',
            from: prevSp?.endName || '출발지',
            to: '목적지',
            distanceM: Math.max(30, dist),
            baseWalkSec: Math.max(30, Math.round(Math.max(30, dist) / 1.2)),
            fromCoords: lastCoords,
            toCoords: [ey, ex],
            note: `도보 이동 (${dist}m)`
          });
        }
      } else if (type === 1 || type === 2) {
        transitCount += 1;
        const lane = (sp.lane && sp.lane[0]) || {};
        const stops = sp.passStopList?.stations || [];
        const coords = stops.filter((st) => st.y && st.x).map((st) => [Number(st.y), Number(st.x)]);
        if (type === 1) {
          const meta = SUBWAY_CODE_TO_LINE[lane.subwayCode] || { name: lane.name || '지하철', badge: 'line-1', color: '#0052A4', key: 'line1' };
          segments.push({
            kind: 'ride',
            line: meta.name,
            lineKey: meta.key,
            color: meta.color,
            badgeClass: meta.badge,
            badgeText: meta.name,
            from: `${sp.startName}역`,
            to: `${sp.endName}역`,
            customCoords: coords.length >= 2 ? coords : [[Number(sp.startY || sy), Number(sp.startX || sx)], [Number(sp.endY || ey), Number(sp.endX || ex)]],
            stops: Number(sp.stationCount || 1),
            rideSec: sec,
            note: `${meta.name} (${sp.way || ''} 방면 · ${sp.stationCount || 1}정거장)`
          });
        } else {
          const busNo = String(lane.busNo || '버스');
          segments.push({
            kind: 'ride',
            line: busNo,
            lineKey: 'bus',
            color: idx === 0 ? '#059669' : '#2563eb',
            badgeClass: 'bus-blue',
            badgeText: `${busNo}번`,
            from: String(sp.startName || '승차정류장'),
            to: String(sp.endName || '하차정류장'),
            customCoords: coords.length >= 2 ? coords : [[Number(sp.startY || sy), Number(sp.startX || sx)], [Number(sp.endY || ey), Number(sp.endX || ex)]],
            stops: Number(sp.stationCount || 1),
            rideSec: sec,
            note: `${busNo}번 버스 (${sp.stationCount || 1}정거장)`
          });
        }
      }
    });

    const rides = segments.filter((x) => x.kind === 'ride');
    const pathTypeLabel = p.pathType === 1 ? '지하철 전용' : p.pathType === 2 ? '버스 전용' : '지하철+버스 복합';
    const firstRide = rides[0];
    return {
      id: `odsay_${idx}`,
      shortName: pathTypeLabel,
      accessLabel: firstRide ? `${firstRide.badgeText} 시작` : '도보',
      title: rides.map((r, i) => (i === 0 ? `${r.badgeText}` : `${r.from.replace('역', '')}(${r.badgeText})`)).join(' → ') || '도보 경로',
      transferCount: Math.max(0, rides.length - 1),
      recommendedCar: 5,
      recommendedDoor: '실시간 ODsay',
      doorSide: `요금 ${(info.payment || 0).toLocaleString()}원 · 환승 ${Math.max(0, rides.length - 1)}회`,
      carGuide: `ODsay 전역 탐색 경로 (총 ${(Number(info.totalDistance || 0) / 1000).toFixed(1)}km · 요금 ${(info.payment || 0).toLocaleString()}원)`,
      segments
    };
  });

  return { odsayRoutes, subwayQueries, seoulArsSet, gbisStopSet };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 's-maxage=15, stale-while-revalidate=30');

  const odsayKey = process.env.ODSAY_API_KEY || '';
  const seoulKey = process.env.SEOUL_OPEN_DATA_KEY || '';
  const seoulGenKey = process.env.SEOUL_GENERAL_API_KEY || '';
  const dataGoKrKey = process.env.DATA_GO_KR_SERVICE_KEY || '';

  const sx = Number(req.query.sx || req.query.lng || 127.0748);
  const sy = Number(req.query.sy || req.query.lat || 37.7912);
  const ex = Number(req.query.ex || 127.0275);
  const ey = Number(req.query.ey || 37.5273);
  const dir = String(req.query.dir || (sy > ey ? 'south' : 'north'));
  const fallbackStations = String(req.query.stations || '양주,동대문,충무로,종로3가,석계,약수').split(',');

  const arrivals = {};
  let odsayConnected = false;
  let odsayRoutes = [];
  let isRaining = false;
  let hasActiveTrain = false;
  let hasLastTrain = false;
  let nearestGbisStopName = null;
  let topisTraffic = null;

  let subwayQueries = new Map();
  let seoulArsSet = new Set(['06024']);
  let gbisStopSet = new Set();

  // 1) ODsay Global Multi-Modal Route Discovery (Seoul + Gyeonggi anywhere!)
  if (odsayKey && sx && sy && ex && ey) {
    try {
      const odUrl = `https://api.odsay.com/v1/api/searchPubTransPathT?SX=${sx}&SY=${sy}&EX=${ex}&EY=${ey}&apiKey=${encodeURIComponent(odsayKey)}`;
      const r = await fetch(odUrl);
      const json = await r.json();
      const paths = json?.result?.path || [];
      if (paths.length > 0) {
        odsayConnected = true;
        const parsed = convertOdsayPaths(paths, sx, sy, ex, ey);
        odsayRoutes = parsed.odsayRoutes;
        subwayQueries = parsed.subwayQueries;
        seoulArsSet = parsed.seoulArsSet;
        gbisStopSet = parsed.gbisStopSet;
      }
    } catch (e) {}
  }

  // Fallback subway station list when ODsay key is not yet added
  if (subwayQueries.size === 0) {
    const want = dir === 'south' ? '하행' : '상행';
    fallbackStations.forEach((st) => subwayQueries.set(`${st}|${want}`, { station: st, wantUpdn: want }));
  }

  // 2) 서울 지하철 실시간 도착정보 (상·하행 정확 필터링)
  if (seoulKey) {
    const lineIdToName = {
      '1001': '1호선', '1002': '2호선', '1003': '3호선', '1004': '4호선',
      '1005': '5호선', '1006': '6호선', '1007': '7호선', '1009': '9호선'
    };
    await Promise.all(Array.from(subwayQueries.values()).slice(0, 10).map(async ({ station, wantUpdn }) => {
      try {
        const url = `http://swopenAPI.seoul.go.kr/api/subway/${encodeURIComponent(seoulKey)}/json/realtimeStationArrival/0/16/${encodeURIComponent(station)}`;
        const r = await fetch(url);
        const json = await r.json();
        const matchWords = wantUpdn === '하행' ? ['하행', '외선'] : ['상행', '내선'];
        for (const row of (json.realtimeArrivalList || [])) {
          const lineName = lineIdToName[row.subwayId];
          const sec = Number(row.barvlDt || 0);
          if (row.lstcarAt === '1') hasLastTrain = true;
          if (!lineName || sec <= 0) continue;
          hasActiveTrain = true;
          if (!matchWords.some((w) => String(row.updnLine || '').includes(w))) continue;
          const slot = `${station}_${lineName}`;
          if (!arrivals[slot] || sec < arrivals[slot]) arrivals[slot] = sec;
        }
      } catch (e) {}
    }));
  }

  // 3) 경기도 버스 정류소 자동 탐색 + 실시간 도착정보 (GBIS v2)
  if (dataGoKrKey) {
    try {
      const aroundUrl = `https://apis.data.go.kr/6410000/busstationservice/v2/getBusStationAroundListv2?format=json&serviceKey=${encodeURIComponent(dataGoKrKey)}&x=${sx}&y=${sy}`;
      const r1 = await fetch(aroundUrl);
      const j1 = await r1.json();
      const sList = j1?.response?.msgBody?.busStationAroundList || [];
      const firstStop = Array.isArray(sList) ? sList[0] : sList;
      if (firstStop?.stationId) {
        nearestGbisStopName = firstStop.stationName || null;
        gbisStopSet.add(String(firstStop.stationId));
      }
    } catch (e) {}

    await Promise.all(Array.from(gbisStopSet).slice(0, 6).map(async (stId) => {
      try {
        const arrUrl = `https://apis.data.go.kr/6410000/busarrivalservice/v2/getBusArrivalListv2?format=json&serviceKey=${encodeURIComponent(dataGoKrKey)}&stationId=${encodeURIComponent(stId)}`;
        const r2 = await fetch(arrUrl);
        const j2 = await r2.json();
        const bList = j2?.response?.msgBody?.busArrivalList || [];
        const items = Array.isArray(bList) ? bList : [bList];
        for (const item of items) {
          if (item?.flag === 'STOP') continue;
          const sec = Number(item?.predictTimeSec1 || (Number(item?.predictTime1 || 0) * 60));
          if (item?.routeName && sec > 0) {
            arrivals[`bus_${stId}_${item.routeName}`] = sec;
            arrivals[`homebus_${item.routeName}번`] = sec;
          }
        }
      } catch (e) {}
    }));
  }

  // 4) 서울시 버스 정류소 실시간 도착정보 (모든 ODsay 서울 arsID 자동 조회)
  if (dataGoKrKey && seoulArsSet.size > 0) {
    await Promise.all(Array.from(seoulArsSet).slice(0, 6).map(async (arsId) => {
      try {
        const busUrl = `http://ws.bus.go.kr/api/rest/stationinfo/getStationByUid?serviceKey=${encodeURIComponent(dataGoKrKey)}&arsId=${encodeURIComponent(arsId)}&resultType=json`;
        const r = await fetch(busUrl);
        const json = await r.json();
        for (const b of (json?.msgBody?.itemList || [])) {
          const sec = Number(b.exps1 || 0);
          if (b.rtNm && sec > 0) {
            arrivals[`bus_${arsId}_${b.rtNm}`] = sec;
            arrivals[`bus_${b.rtNm}번`] = sec;
          }
        }
      } catch (e) {}
    }));
  }

  // 5) 서울시 TOPIS 실시간 도로소통속도
  if (seoulGenKey) {
    try {
      const topisUrl = `http://openapi.seoul.go.kr:8088/${encodeURIComponent(seoulGenKey)}/json/TrafficInfo/1/5/1220003800`;
      const r = await fetch(topisUrl);
      const json = await r.json();
      const spd = Number(json?.TrafficInfo?.row?.[0]?.prcs_spd || 0);
      if (spd > 0) topisTraffic = spd >= 28 ? 'smooth' : spd >= 16 ? 'normal' : 'heavy';
    } catch (e) {}
  }

  // 6) 기상청 초단기실황 강수(PTY)
  if (dataGoKrKey) {
    try {
      const now = new Date(Date.now() + 9 * 3600 * 1000);
      const ymd = now.toISOString().slice(0, 10).replace(/-/g, '');
      const hh = String(Math.max(0, now.getUTCHours() - 1)).padStart(2, '0') + '00';
      const kmaUrl = `https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/getUltraSrtNcst?serviceKey=${encodeURIComponent(dataGoKrKey)}&dataType=JSON&base_date=${ymd}&base_time=${hh}&nx=61&ny=131`;
      const r = await fetch(kmaUrl);
      const json = await r.json();
      const pty = (json?.response?.body?.items?.item || []).find((i) => i.category === 'PTY');
      if (pty && Number(pty.obsrValue) > 0) isRaining = true;
    } catch (e) {}
  }

  const liveApiConnected = Boolean(seoulKey || dataGoKrKey || odsayKey);
  const serviceStatus = !liveApiConnected ? null : (seoulKey && !hasActiveTrain) ? 'SUSPENDED' : hasLastTrain ? 'LAST_TRAIN' : 'RUNNING';

  res.status(200).json({
    ok: true,
    odsayConnected,
    liveApiConnected,
    serviceStatus,
    direction: dir,
    nearestGbisStopName,
    topisTraffic,
    isRaining,
    odsayRoutes,
    arrivals,
    updatedAt: new Date().toISOString()
  });
}
