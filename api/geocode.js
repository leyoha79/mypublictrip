// MetroPulse GPS — 장소·주소 검색 (선택 기능)
// GET /api/geocode?q=양주옥정cgv
// 환경변수 KAKAO_REST_API_KEY 가 있으면 카카오 로컬 API(키워드 → 주소 순)로 검색합니다.
// 없으면 { ok:false } 를 돌려주고, 화면은 OpenStreetMap 검색으로 자동 대체합니다.

async function kakao(path, key) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 5000);
  try {
    const r = await fetch(`https://dapi.kakao.com/v2/local/search/${path}`, { headers: { Authorization: `KakaoAK ${key}` }, signal: ctrl.signal });
    return r.ok ? await r.json() : null;
  } finally {
    clearTimeout(t);
  }
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 's-maxage=86400');
  const q = String((req.query && req.query.q) || '').trim();
  const key = process.env.KAKAO_REST_API_KEY;
  if (!key) return res.status(200).json({ ok: false, reason: 'KAKAO_REST_API_KEY 미등록' });
  if (!q) return res.status(200).json({ ok: false, reason: 'q 없음' });
  try {
    // 수도권 중심(서울시청) 기준 정확도순
    const kw = await kakao(`keyword.json?query=${encodeURIComponent(q)}&x=126.978&y=37.566&size=5&sort=accuracy`, key);
    let results = (kw?.documents || []).map((d) => ({
      lat: +d.y, lon: +d.x, label: `${d.place_name} · ${d.road_address_name || d.address_name}`,
    }));
    if (!results.length) {
      const ad = await kakao(`address.json?query=${encodeURIComponent(q)}&size=5`, key);
      results = (ad?.documents || []).map((d) => ({ lat: +d.y, lon: +d.x, label: d.road_address?.address_name || d.address_name }));
    }
    return res.status(200).json({ ok: results.length > 0, results });
  } catch (e) {
    return res.status(200).json({ ok: false, reason: String(e.message || e) });
  }
};
