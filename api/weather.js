import { setCorsHeaders, verifyAppToken, rateLimit } from './_supabase.js';

// พิกัดจังหวัดและเมืองยอดนิยมในไทย (ค้นหาได้ทันทีใน 0ms โดยไม่ต้องรอ Geocoding)
const THAI_CITIES = {
  'กรุงเทพ': { lat: 13.7563, lon: 100.5018, name: 'กรุงเทพมหานคร' },
  'กรุงเทพมหานคร': { lat: 13.7563, lon: 100.5018, name: 'กรุงเทพมหานคร' },
  'กทม': { lat: 13.7563, lon: 100.5018, name: 'กรุงเทพมหานคร' },
  'bangkok': { lat: 13.7563, lon: 100.5018, name: 'กรุงเทพมหานคร' },
  'เชียงใหม่': { lat: 18.7883, lon: 98.9853, name: 'เชียงใหม่' },
  'เชียงราย': { lat: 19.9105, lon: 99.8406, name: 'เชียงราย' },
  'ภูเก็ต': { lat: 7.8804, lon: 98.3923, name: 'ภูเก็ต' },
  'ชลบุรี': { lat: 13.3611, lon: 100.9847, name: 'ชลบุรี' },
  'พัทยา': { lat: 12.9236, lon: 100.8825, name: 'พัทยา' },
  'ขอนแก่น': { lat: 16.4322, lon: 102.8236, name: 'ขอนแก่น' },
  'โคราช': { lat: 14.9799, lon: 102.0978, name: 'นครราชสีมา' },
  'นครราชสีมา': { lat: 14.9799, lon: 102.0978, name: 'นครราชสีมา' },
  'หาดใหญ่': { lat: 7.0087, lon: 100.4747, name: 'หาดใหญ่' },
  'สงขลา': { lat: 7.1898, lon: 100.5954, name: 'สงขลา' },
  'อุดรธานี': { lat: 17.4156, lon: 102.7872, name: 'อุดรธานี' },
  'อุบลราชธานี': { lat: 15.2287, lon: 104.8564, name: 'อุบลราชธานี' },
  'อยุธยา': { lat: 14.3532, lon: 100.5689, name: 'พระนครศรีอยุธยา' },
  'หัวหิน': { lat: 12.5684, lon: 99.9577, name: 'หัวหิน' },
  'กระบี่': { lat: 8.0863, lon: 98.9063, name: 'กระบี่' },
  'สมุย': { lat: 9.5120, lon: 100.0136, name: 'เกาะสมุย' },
  'สุราษฎร์ธานี': { lat: 9.1382, lon: 99.3217, name: 'สุราษฎร์ธานี' },
  'ระยอง': { lat: 12.6814, lon: 101.2816, name: 'ระยอง' },
  'จันทบุรี': { lat: 12.6113, lon: 102.1039, name: 'จันทบุรี' },
  'พิษณุโลก': { lat: 16.8211, lon: 100.2659, name: 'พิษณุโลก' },
  'นครสวรรค์': { lat: 15.7047, lon: 100.1372, name: 'นครสวรรค์' },
  'นนทบุรี': { lat: 13.8591, lon: 100.5217, name: 'นนทบุรี' },
  'ปทุมธานี': { lat: 14.0208, lon: 100.5250, name: 'ปทุมธานี' },
  'สมุทรปราการ': { lat: 13.5991, lon: 100.5998, name: 'สมุทรปราการ' },
  'นครปฐม': { lat: 13.8199, lon: 100.0622, name: 'นครปฐม' },
  'กาญจนบุรี': { lat: 14.0228, lon: 99.5328, name: 'กาญจนบุรี' }
};

export function describeWmoThai(code) {
  const c = Number(code);
  if (c === 0) return 'ท้องฟ้าแจ่มใส';
  if (c === 1) return 'แดดดี มีเมฆเล็กน้อย';
  if (c === 2) return 'มีเมฆบางส่วน';
  if (c === 3) return 'มีเมฆมาก';
  if (c === 45 || c === 48) return 'มีหมอก';
  if (c >= 51 && c <= 57) return 'มีฝนตกปรอยๆ';
  if (c === 61 || c === 80) return 'มีฝนตกเล็กน้อย';
  if (c === 63 || c === 81) return 'มีฝนตกปานกลาง';
  if (c === 65 || c === 82) return 'มีฝนตกหนัก';
  if (c >= 95 && c <= 99) return 'มีพายุฝนฟ้าคะนอง';
  return 'อากาศปกติ';
}

async function resolveCoordinates(latRaw, lonRaw, cityRaw) {
  const lat = Number(latRaw);
  const lon = Number(lonRaw);
  const cityText = String(cityRaw || '').trim();

  if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
    return { lat, lon, city: cityText || 'ตำแหน่งปัจจุบันของคุณ' };
  }

  if (cityText) {
    const key = cityText.toLowerCase().replace(/^จังหวัด/, '').trim();
    for (const [k, v] of Object.entries(THAI_CITIES)) {
      if (key === k || key.includes(k)) return { lat: v.lat, lon: v.lon, city: v.name };
    }
    try {
      const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cityText)}&count=1&language=th&format=json`;
      const gRes = await fetch(geoUrl, { signal: AbortSignal.timeout(4500) });
      const gData = await gRes.json().catch(() => ({}));
      const first = gData?.results?.[0];
      if (first && Number.isFinite(first.latitude) && Number.isFinite(first.longitude)) {
        return { lat: first.latitude, lon: first.longitude, city: first.name || cityText };
      }
    } catch {
      // fallback to Bangkok
    }
  }

  return { lat: 13.7563, lon: 100.5018, city: 'กรุงเทพมหานคร' };
}

export default async function handler(req, res) {
  setCorsHeaders(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  if (!verifyAppToken(req, res)) return;
  if (!rateLimit(req, res, 60)) return;

  try {
    const { lat, lon, city } = req.query || {};
    const loc = await resolveCoordinates(lat, lon, city);

    const url = `https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}` +
      '&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation_probability,weather_code,wind_speed_10m' +
      '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code' +
      '&timezone=Asia%2FBangkok&forecast_days=2';

    const r = await fetch(url, { signal: AbortSignal.timeout(6500) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data?.current) {
      return res.status(502).json({ ok: false, error: 'ไม่สามารถดึงข้อมูลสภาพอากาศได้ชั่วคราว' });
    }

    const cur = data.current;
    const temp = Math.round(Number(cur.temperature_2m));
    const feels = Math.round(Number(cur.apparent_temperature));
    const humidity = Math.round(Number(cur.relative_humidity_2m));
    const rainProb = Math.round(Number(cur.precipitation_probability ?? data.daily?.precipitation_probability_max?.[0] ?? 0));
    const wind = Math.round(Number(cur.wind_speed_10m));
    const maxT = Math.round(Number(data.daily?.temperature_2m_max?.[0] ?? temp));
    const minT = Math.round(Number(data.daily?.temperature_2m_min?.[0] ?? temp));
    const desc = describeWmoThai(cur.weather_code);

    const rainNote = rainProb >= 50
      ? `โอกาสฝนตก ${rainProb} เปอร์เซ็นต์ แนะนำให้พกร่มติดตัวไปด้วยนะคะ`
      : (rainProb >= 25 ? `โอกาสฝนตกประมาณ ${rainProb} เปอร์เซ็นต์ค่ะ` : 'โอกาสฝนตกน้อยมากค่ะ');

    const summary = `สภาพอากาศที่${loc.city}ตอนนี้ ${desc} อุณหภูมิ ${temp} องศาเซลเซียส รู้สึกเหมือน ${feels} องศา วันนี้ต่ำสุด ${minT} สูงสุด ${maxT} องศา ${rainNote}`;

    return res.status(200).json({
      ok: true,
      city: loc.city,
      lat: loc.lat,
      lon: loc.lon,
      temp,
      feelsLike: feels,
      humidity,
      rainProb,
      wind,
      maxTemp: maxT,
      minTemp: minT,
      condition: desc,
      summary
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Weather lookup failed' });
  }
}
