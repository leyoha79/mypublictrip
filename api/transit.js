// MetroPulse GPS — Vercel Serverless API
// GET /api/transit?sx=경도&sy=위도&ex=경도&ey=위도
//
// 환경변수 (Vercel → Settings → Environment Variables)
//   ODSAY_API_KEY           ODsay LAB 경로탐색 (searchPubTransPathT)
//   SEOUL_OPEN_DATA_KEY     서울 열린데이터광장 지하철 실시간 도착 (realtimeStationArrival)
//   DATA_GO_KR_SERVICE_KEY  공공데이터포털 (경기 GBIS v2 버스, 서울 버스 정류소, 기상청 초단기실황)
//   SEOUL_GENERAL_API_KEY   서울 열린데이터광장 일반키 (TOPIS TrafficInfo 도로소통)
//   TOPIS_LINK_IDS          (선택) 도로소통 조회 링크ID, 쉼표 구분. 기본값은 샘플 링크
//   ODSAY_REFERER           (선택) ODsay 등록 도메인. 기본은 요청 호스트

const TIMEOUT_MS = 6500;

async function fetchJson(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeout || TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers: opts.headers || {}, signal: ctrl.signal });
    const text = await r.text();
    try { return JSON.parse(text); } catch { return { __raw: text.slice(0, 300), __status: r.status }; }
  } finally {
    clearTimeout(timer);
  }
}

// 공공데이터포털 키는 "인코딩/디코딩" 두 형태가 있으므로 둘 다 허용
const svcKey = (k) => (k && k.includes('%') ? k : encodeURIComponent(k || ''));

// ---------- 시간 (KST) ----------
function kstNow() {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  return {
    y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(),
    h: d.getUTCHours(), mi: d.getUTCMinutes(), dow: d.getUTCDay(), date: d,
  };
}
const pad = (n) => String(n).padStart(2, '0');

function serviceWindow() {
  const t = kstNow();
  const hm = t.h * 60 + t.mi;
  const ended = hm >= 60 && hm < 5 * 60 + 30; // 01:00 ~ 05:29 운행종료
  const lateNight = hm >= 23 * 60 + 20 || hm < 60; // 막차 경고 구간
  const peak = (hm >= 7 * 60 && hm < 9 * 60 + 30) || (hm >= 17 * 60 + 30 && hm < 20 * 60);
  return { ended, lateNight, peak, kst: `${pad(t.h)}:${pad(t.mi)}`, weekend: t.dow === 0 || t.dow === 6 };
}

// ---------- ODsay ----------
function normalizeOdsay(json) {
  const paths = json?.result?.path || [];
  return paths.slice(0, 8).map((p, idx) => {
    const info = p.info || {};
    const legs = (p.subPath || []).map((s) => {
      const type = s.trafficType === 1 ? 'subway' : s.trafficType === 2 ? 'bus' : 'walk';
      const lane = (s.lane && s.lane[0]) || {};
      const stations = s.passStopList?.stations || [];
      const leg = {
        type,
        minutes: s.sectionTime || 0,
        distance: s.distance || 0,
        from: { name: s.startName || '', x: +s.startX || null, y: +s.startY || null },
        to: { name: s.endName || '', x: +s.endX || null, y: +s.endY || null },
        stops: s.stationCount || 0,
        geometry: stations.map((st) => [+st.y, +st.x]).filter((c) => c[0] && c[1]),
      };
      if (type === 'subway') {
        Object.assign(leg, {
          line: lane.name || '',
          subwayCode: lane.subwayCode,
          way: s.way || '',
          wayCode: s.wayCode,
          nextStation: stations[1]?.stationName || '',
          door: s.door || '',
          startExitNo: s.startExitNo || '',
          endExitNo: s.endExitNo || '',
        });
      } else if (type === 'bus') {
        Object.assign(leg, {
          busNo: lane.busNo || '',
          busType: lane.type,
          busID: lane.busID,
          arsId: (s.startArsID || '').replace(/-/g, ''),
          localStationId: s.startLocalStationID || '',
          cityCode: lane.busCityCode,
          altBuses: (s.lane || []).slice(1, 6).map((l) => l.busNo),
        });
      }
      return leg;
    });
    // ODsay는 첫/마지막 도보 구간에 좌표가 비어있으므로 앞뒤 구간 좌표로 채움
    legs.forEach((l, i) => {
      if (l.type !== 'walk') return;
      const prev = legs[i - 1], next = legs[i + 1];
      if (prev) l.from = { ...prev.to };
      if (next) l.to = { ...next.from };
    });
    return {
      id: `r${idx}`,
      pathType: p.pathType, // 1 지하철, 2 버스, 3 복합
      odsayMinutes: info.totalTime,
      payment: info.payment,
      transfers: (info.busTransitCount || 0) + (info.subwayTransitCount || 0) - 1,
      walkMeters: info.totalWalk || 0,
      firstStation: info.firstStartStation,
      lastStation: info.lastEndStation,
      legs,
    };
  });
}

// ODsay 무료 키는 하루 호출 한도가 있으므로, 같은 출발·도착은 30분간 재사용 (인스턴스가 살아있는 동안)
const odsayCache = new Map();
const ODSAY_TTL = 30 * 60 * 1000;

async function odsaySearch(sx, sy, ex, ey, referer) {
  const key = process.env.ODSAY_API_KEY;
  if (!key) return { ok: false, reason: 'ODSAY_API_KEY 미등록' };
  const ck = [sx, sy, ex, ey].map((v) => (+v).toFixed(4)).join(',');
  const hit = odsayCache.get(ck);
  if (hit && Date.now() - hit.at < ODSAY_TTL) return { ok: true, routes: JSON.parse(hit.json), cached: true };
  const url = `https://api.odsay.com/v1/api/searchPubTransPathT?SX=${sx}&SY=${sy}&EX=${ex}&EY=${ey}&OPT=0&apiKey=${encodeURIComponent(key)}`;
  const j = await fetchJson(url, { headers: { Referer: referer, Origin: referer } });
  if (j?.error) {
    const e = Array.isArray(j.error) ? j.error[0] : j.error;
    const msg = e.message || e.msg || JSON.stringify(e);
    if (/quota|limit|초과/i.test(msg)) return { ok: false, quota: true, reason: 'ODsay 하루 무료 호출 한도를 모두 썼습니다 (자정에 초기화)' };
    return { ok: false, reason: `ODsay 오류: ${msg}` };
  }
  const routes = normalizeOdsay(j);
  if (!routes.length) return { ok: false, reason: 'ODsay 경로 없음 (700m 이내 도보권이거나 결과 없음)' };
  odsayCache.set(ck, { at: Date.now(), json: JSON.stringify(routes) });
  if (odsayCache.size > 200) odsayCache.delete(odsayCache.keys().next().value);
  return { ok: true, routes };
}

// ---------- 서울 지하철 실시간 ----------
const SUBWAY_ID = {
  1: '1001', 2: '1002', 3: '1003', 4: '1004', 5: '1005', 6: '1006', 7: '1007', 8: '1008', 9: '1009',
  101: '1065', 104: '1063', 108: '1067', 109: '1077', 116: '1075', 112: '1081', 113: '1092', 114: '1093',
};

function cleanStationName(n) {
  return (n || '').replace(/역$/, '').replace(/\(.*?\)/g, '').trim();
}

async function subwayArrivals(stationName) {
  const key = process.env.SEOUL_OPEN_DATA_KEY;
  if (!key) return null;
  const name = cleanStationName(stationName);
  const url = `http://swopenapi.seoul.go.kr/api/subway/${encodeURIComponent(key)}/json/realtimeStationArrival/0/30/${encodeURIComponent(name)}`;
  const j = await fetchJson(url);
  return j?.realtimeArrivalList || [];
}

function pickSubwayLive(list, leg) {
  const sid = SUBWAY_ID[leg.subwayCode];
  let rows = list.filter((r) => !sid || r.subwayId === sid);
  // 1순위: 다음역 기준 "OO방면" 매칭 / 2순위: 상·하행(wayCode 1=상행·내선, 2=하행·외선)
  const nx = cleanStationName(leg.nextStation);
  let dirRows = nx ? rows.filter((r) => (r.trainLineNm || '').includes(`${nx}방면`)) : [];
  if (!dirRows.length && leg.wayCode) {
    const want = leg.wayCode === 1 ? ['상행', '내선'] : ['하행', '외선'];
    dirRows = rows.filter((r) => want.includes(r.updnLine));
  }
  rows = dirRows;
  if (!rows.length) return null;
  const arrivals = rows
    .map((r) => {
      let sec = parseInt(r.barvlDt, 10);
      if (!sec) {
        // barvlDt가 0이면 메시지로 추정
        const msg = `${r.arvlMsg2 || ''}`;
        if (/도착|진입/.test(msg)) sec = 20;
        else {
          const m = msg.match(/\[(\d+)\]번째/);
          sec = m ? +m[1] * 120 : NaN;
          const mm = msg.match(/(\d+)분(?:\s*(\d+)초)?/);
          if (mm) sec = +mm[1] * 60 + (+mm[2] || 0);
        }
      }
      return { sec, dest: r.bstatnNm, msg: r.arvlMsg2, last: r.lstcarAt === '1', express: (r.btrainSttus || '').includes('급') };
    })
    .filter((a) => Number.isFinite(a.sec))
    .sort((a, b) => a.sec - b.sec);
  return {
    source: 'LIVE',
    provider: '서울 열린데이터광장',
    direction: rows[0].trainLineNm,
    arrivals,
    lastTrain: arrivals.some((a) => a.last),
  };
}

// ---------- 경기 버스 (GBIS v2) ----------
async function gbisArrivals(stationId) {
  const key = process.env.DATA_GO_KR_SERVICE_KEY;
  if (!key || !stationId) return null;
  const url = `https://apis.data.go.kr/6410000/busarrivalservice/v2/getBusArrivalListv2?serviceKey=${svcKey(key)}&stationId=${stationId}&format=json`;
  const j = await fetchJson(url);
  let list = j?.response?.msgBody?.busArrivalList;
  if (!list) return null;
  if (!Array.isArray(list)) list = [list];
  return list.map((b) => {
    const toSec = (sec, min) => {
      if (sec !== '' && sec != null && Number.isFinite(+sec)) return +sec;
      if (min !== '' && min != null && Number.isFinite(+min)) return +min * 60;
      return NaN;
    };
    const secs = [toSec(b.predictTimeSec1, b.predictTime1), toSec(b.predictTimeSec2, b.predictTime2)].filter((v) => Number.isFinite(v));
    return {
      route: String(b.routeName ?? ''),
      arrivals: secs.map((sec) => ({ sec })),
      stopsAway: b.locationNo1,
      seats: b.remainSeatCnt1,
      crowded: { 1: '여유', 2: '보통', 3: '혼잡', 4: '매우혼잡' }[b.crowded1] || '',
      ended: b.flag === 'STOP', // GBIS flag: RUN·PASS=운행중, WAIT=회차대기, STOP=운행종료
    };
  });
}

async function gbisAround(x, y) {
  const key = process.env.DATA_GO_KR_SERVICE_KEY;
  if (!key) return null;
  const url = `https://apis.data.go.kr/6410000/busstationservice/v2/getBusStationAroundListv2?serviceKey=${svcKey(key)}&x=${x}&y=${y}&format=json`;
  const j = await fetchJson(url);
  let list = j?.response?.msgBody?.busStationAroundList;
  if (!list) return null;
  if (!Array.isArray(list)) list = [list];
  return list
    .map((s) => ({ id: s.stationId, name: s.stationName, ars: s.mobileNo, x: +s.x, y: +s.y, distance: +s.distance }))
    .sort((a, b) => a.distance - b.distance);
}

// ---------- 서울 버스 (정류소정보조회 getStationByUid) ----------
function parseArrMsg(msg) {
  if (!msg) return NaN;
  if (/곧 도착/.test(msg)) return 30;
  if (/운행종료|출발대기/.test(msg)) return NaN;
  const m = msg.match(/(\d+)분(?:(\d+)초)?/);
  return m ? +m[1] * 60 + (+m[2] || 0) : NaN;
}

async function seoulBusArrivals(arsId) {
  const key = process.env.DATA_GO_KR_SERVICE_KEY;
  if (!key || !arsId) return null;
  const url = `http://ws.bus.go.kr/api/rest/stationinfo/getStationByUid?serviceKey=${svcKey(key)}&arsId=${arsId}&resultType=json`;
  const j = await fetchJson(url);
  let list = j?.msgBody?.itemList;
  if (!list) return null;
  if (!Array.isArray(list)) list = [list];
  const congest = { 0: '', 3: '여유', 4: '보통', 5: '혼잡', 6: '매우혼잡' };
  return list.map((b) => {
    const s1 = Number.isFinite(+b.exps1) && +b.exps1 > 0 ? +b.exps1 : Number.isFinite(+b.traTime1) && +b.traTime1 > 0 ? +b.traTime1 : parseArrMsg(b.arrmsg1);
    const s2 = Number.isFinite(+b.exps2) && +b.exps2 > 0 ? +b.exps2 : Number.isFinite(+b.traTime2) && +b.traTime2 > 0 ? +b.traTime2 : parseArrMsg(b.arrmsg2);
    return {
      route: String(b.rtNm || ''),
      arrivals: [s1, s2].filter((v) => Number.isFinite(v)).map((sec) => ({ sec })),
      msg: b.arrmsg1,
      crowded: congest[b.reride_Num1] || congest[b.brdrde_Num1] || '',
      ended: /운행종료/.test(b.arrmsg1 || ''),
      direction: b.adirection || b.nxtStn || '',
    };
  });
}

const normBus = (s) => String(s || '').replace(/\(.*?\)/g, '').replace(/[^0-9A-Za-z가-힣-]/g, '').toUpperCase();

async function busLive(leg) {
  const want = normBus(leg.busNo);
  const [seoul, gg] = await Promise.all([
    seoulBusArrivals(leg.arsId).catch(() => null),
    gbisArrivals(leg.localStationId).catch(() => null),
  ]);
  let fallback = null;
  for (const [list, provider] of [[seoul, '서울 버스정보'], [gg, '경기 GBIS']]) {
    if (!list) continue;
    const hit = list.find((b) => normBus(b.route) === want) || list.find((b) => normBus(b.route).startsWith(want));
    if (hit && !hit.arrivals.length && !fallback) { fallback = { source: 'LIVE', provider, arrivals: [], ended: hit.ended, msg: hit.msg || '' }; continue; }
    if (hit) {
      return {
        source: 'LIVE', provider, arrivals: hit.arrivals, crowded: hit.crowded, seats: hit.seats,
        ended: hit.ended && !hit.arrivals.length, msg: hit.msg || '', direction: hit.direction || '',
      };
    }
  }
  return fallback && fallback.ended ? fallback : null;
}

// ---------- 기상청 초단기실황 ----------
function latLonToGrid(lat, lon) {
  const RE = 6371.00877, GRID = 5.0, SLAT1 = 30.0, SLAT2 = 60.0, OLON = 126.0, OLAT = 38.0, XO = 43, YO = 136;
  const D = Math.PI / 180.0;
  const re = RE / GRID, slat1 = SLAT1 * D, slat2 = SLAT2 * D, olon = OLON * D, olat = OLAT * D;
  let sn = Math.tan(Math.PI * 0.25 + slat2 * 0.5) / Math.tan(Math.PI * 0.25 + slat1 * 0.5);
  sn = Math.log(Math.cos(slat1) / Math.cos(slat2)) / Math.log(sn);
  let sf = Math.tan(Math.PI * 0.25 + slat1 * 0.5);
  sf = (Math.pow(sf, sn) * Math.cos(slat1)) / sn;
  let ro = Math.tan(Math.PI * 0.25 + olat * 0.5);
  ro = (re * sf) / Math.pow(ro, sn);
  let ra = Math.tan(Math.PI * 0.25 + lat * D * 0.5);
  ra = (re * sf) / Math.pow(ra, sn);
  let theta = lon * D - olon;
  if (theta > Math.PI) theta -= 2.0 * Math.PI;
  if (theta < -Math.PI) theta += 2.0 * Math.PI;
  theta *= sn;
  return { nx: Math.floor(ra * Math.sin(theta) + XO + 0.5), ny: Math.floor(ro - ra * Math.cos(theta) + YO + 0.5) };
}

async function weather(lat, lon) {
  const key = process.env.DATA_GO_KR_SERVICE_KEY;
  if (!key) return null;
  const { nx, ny } = latLonToGrid(lat, lon);
  // 초단기실황은 매시 정각 기준, 약 40분 이후 제공
  let d = new Date(Date.now() + 9 * 3600 * 1000 - 40 * 60 * 1000);
  const baseDate = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const baseTime = `${pad(d.getUTCHours())}00`;
  const url = `https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/getUltraSrtNcst?serviceKey=${svcKey(key)}&numOfRows=10&pageNo=1&dataType=JSON&base_date=${baseDate}&base_time=${baseTime}&nx=${nx}&ny=${ny}`;
  const j = await fetchJson(url);
  const items = j?.response?.body?.items?.item;
  if (!items) return null;
  const get = (c) => items.find((i) => i.category === c)?.obsrValue;
  const pty = +get('PTY') || 0;
  const label = { 0: '강수 없음', 1: '비', 2: '비/눈', 3: '눈', 5: '빗방울', 6: '빗방울/눈날림', 7: '눈날림' }[pty] || '강수 없음';
  return { source: 'LIVE', pty, label, temp: get('T1H'), rain1h: get('RN1'), wet: pty > 0, walkFactor: pty > 0 ? 1.18 : 1, busFactor: pty > 0 ? 1.22 : 1 };
}

// ---------- TOPIS 도로소통 ----------
async function traffic() {
  const key = process.env.SEOUL_GENERAL_API_KEY;
  if (!key) return null;
  const ids = (process.env.TOPIS_LINK_IDS || '1220003800').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 5);
  const speeds = (
    await Promise.all(
      ids.map((id) =>
        fetchJson(`http://openapi.seoul.go.kr:8088/${encodeURIComponent(key)}/json/TrafficInfo/1/5/${id}`)
          .then((j) => (j?.TrafficInfo?.row || []).map((r) => +r.prcs_spd))
          .catch(() => [])
      )
    )
  ).flat().filter((v) => Number.isFinite(v) && v > 0);
  if (!speeds.length) return null;
  const avg = speeds.reduce((a, b) => a + b, 0) / speeds.length;
  const level = avg >= 25 ? '원활' : avg >= 15 ? '서행' : '정체';
  return { source: 'LIVE', avgSpeed: Math.round(avg * 10) / 10, level, busFactor: level === '원활' ? 1 : level === '서행' ? 1.1 : 1.25 };
}

// 날씨·도로는 자주 바뀌지 않으므로 20분 캐시 (공공데이터 일일 호출량 절약)
const miscCache = new Map();
async function cached20(key, fn) {
  const hit = miscCache.get(key);
  if (hit && Date.now() - hit.at < 20 * 60 * 1000) return hit.val;
  const val = await fn();
  if (val) miscCache.set(key, { at: Date.now(), val });
  return val;
}

// ---------- 핸들러 ----------
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  const q = req.query || Object.fromEntries(new URL(req.url, 'http://x').searchParams);
  const sx = +q.sx, sy = +q.sy, ex = +q.ex, ey = +q.ey;
  const now = Date.now();
  const win = serviceWindow();
  const keys = {
    ODSAY_API_KEY: !!process.env.ODSAY_API_KEY,
    SEOUL_OPEN_DATA_KEY: !!process.env.SEOUL_OPEN_DATA_KEY,
    DATA_GO_KR_SERVICE_KEY: !!process.env.DATA_GO_KR_SERVICE_KEY,
    SEOUL_GENERAL_API_KEY: !!process.env.SEOUL_GENERAL_API_KEY,
  };

  if (![sx, sy, ex, ey].every(Number.isFinite)) {
    return res.status(200).json({ ok: true, ping: true, serverTime: now, service: win, keys, usage: '/api/transit?sx=127.07&sy=37.79&ex=127.02&ey=37.52' });
  }

  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  const referer = process.env.ODSAY_REFERER || `https://${host}`;

  // POST { routes } = 실시간 갱신 전용: 이미 받은 경로를 다시 보내면 ODsay를 호출하지 않고 도착정보만 새로 붙임
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  const given = req.method === 'POST' && body && Array.isArray(body.routes) && body.routes.length ? body.routes.slice(0, 8) : null;
  if (given) given.forEach((r) => (r.legs || []).forEach((l) => { delete l.live; }));

  const [od, wx, tr, around] = await Promise.all([
    given ? Promise.resolve({ ok: true, routes: given, reused: true }) : odsaySearch(sx, sy, ex, ey, referer).catch((e) => ({ ok: false, reason: String(e.message || e) })),
    cached20(`wx:${(+sy).toFixed(2)},${(+sx).toFixed(2)}`, () => weather(sy, sx)).catch(() => null),
    cached20('traffic', traffic).catch(() => null),
    q.light ? Promise.resolve(null) : gbisAround(sx, sy).catch(() => null), // 자동 갱신 때는 집앞 정류장 생략
  ]);

  const routes = od.ok ? od.routes : [];
  let liveCount = 0;

  // 실시간 도착 조회: 상위 5개 경로의 모든 대중교통 구간 (역/정류소별 1회만 호출)
  const subwayCache = new Map();
  const tasks = [];
  for (const r of routes.slice(0, 5)) {
    for (const leg of r.legs) {
      if (leg.type === 'subway') {
        const k = cleanStationName(leg.from.name);
        if (!subwayCache.has(k)) subwayCache.set(k, subwayArrivals(k).catch(() => null));
        tasks.push(subwayCache.get(k).then((list) => {
          const live = list ? pickSubwayLive(list, leg) : null;
          if (live) { leg.live = live; liveCount++; }
        }));
      } else if (leg.type === 'bus') {
        tasks.push(busLive(leg).then((live) => { if (live) { leg.live = live; liveCount++; } }).catch(() => {}));
      }
    }
  }
  await Promise.all(tasks);

  // 집앞 정류장 실시간 (GPS 최근접 2곳)
  let nearby = [];
  if (around && around.length) {
    nearby = await Promise.all(
      around.slice(0, 2).map(async (st) => ({ ...st, buses: ((await gbisArrivals(st.id).catch(() => null)) || []).slice(0, 12) }))
    );
  }

  res.status(200).json({
    ok: od.ok,
    serverTime: now,
    service: win,
    keys,
    odsayConnected: od.ok,
    odsayReason: od.ok ? '' : od.reason,
    odsayQuota: !!od.quota,
    routeSource: od.reused ? 'client' : od.cached ? 'cache' : od.ok ? 'odsay' : 'none',
    liveApiConnected: liveCount > 0,
    liveLegCount: liveCount,
    weather: wx,
    traffic: tr,
    nearbyStops: nearby,
    routes,
    arrivals: routes.slice(0, 5).flatMap((r) =>
      r.legs.filter((l) => l.live).map((l) => ({ route: r.id, at: l.from.name, line: l.line || l.busNo, secs: l.live.arrivals.map((a) => a.sec) }))
    ),
  });
};
