import fs from 'node:fs';
import path from 'node:path';

const GARMIN_API_BASE = 'https://personal.connectapi.garmin.com';
const TOKEN_ENDPOINT = `${GARMIN_API_BASE}/personalapitoken-service/personal-api/personal-api-key/token`;
const OUT_FILE = path.resolve(process.cwd(), process.env.OUT_PLAN_PATH || 'public/plan.json');

function isoDateOffset(daysAgo) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function asObj(val) {
  return val && typeof val === 'object' && !Array.isArray(val) ? val : null;
}

function asNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function mapGarminSport(rawType, title) {
  const key = `${String(rawType || '')} ${String(title || '')}`.toLowerCase();
  if (key.includes('cycl') || key.includes('bike') || key.includes('biking') || key.includes('ride') || key.includes('virtual') || key.includes('kolo') || key.includes('jízda na kole')) return 'Kolo';
  if (key.includes('run') || key.includes('jog') || key.includes('trail') || key.includes('běh')) return 'Běh';
  if (key.includes('strength') || key.includes('gym') || key.includes('weight') || key.includes('core') || key.includes('cardio') || key.includes('kardio') || key.includes('síla') || key.includes('fitness')) return 'Síla';
  return 'Kolo';
}

function translateTrainingStatus(raw) {
  const key = String(raw || '').toUpperCase();
  if (key.includes('PRODUCTIVE')) return 'Produktivní';
  if (key.includes('PEAKING')) return 'Vrcholná forma';
  if (key.includes('MAINTAINING')) return 'Udržovací';
  if (key.includes('RECOVERY')) return 'Regenerace';
  if (key.includes('DETRAINING')) return 'Podtrénování';
  if (key.includes('UNPRODUCTIVE')) return 'Neproduktivní';
  if (key.includes('OVERREACHING')) return 'Přetrénování';
  if (key.includes('STRAINED')) return 'Přetížení';
  if (key.includes('NO_STATUS')) return 'Bez stavu';
  return key.replace(/_\d+$/, '').replace(/_/g, ' ');
}

async function getAccessToken(apiKey) {
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `ApiKey ${apiKey}`,
      Accept: 'application/json, text/plain',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`Token exchange failed with HTTP ${res.status}`);
  }
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const j = await res.json();
    const tok = j.access_token || j.accessToken || j.token;
    if (typeof tok === 'string' && tok.trim()) return tok.trim();
  }
  const text = (await res.text()).trim().replace(/^"|"$/g, '');
  if (!text) throw new Error('Empty token response from Garmin');
  return text;
}

async function garminGet(relativePath, token) {
  try {
    const res = await fetch(`${GARMIN_API_BASE}${relativePath}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    const text = await res.text();
    if (!text.trim()) return { ok: false, status: 204, data: null };
    return { ok: true, status: res.status, data: JSON.parse(text) };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

async function main() {
  const apiKey = (process.env.GARMIN_PERSONAL_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('Missing GARMIN_PERSONAL_API_KEY environment variable.');
  }

  let fallback = {};
  if (fs.existsSync(OUT_FILE)) {
    try {
      fallback = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
    } catch {
      fallback = {};
    }
  }

  const token = await getAccessToken(apiKey);
  const today = isoDateOffset(0);
  const yesterday = isoDateOffset(1);
  const start28 = isoDateOffset(27);
  const start180 = isoDateOffset(179);

  let [hrvToday, hrvRange, sleep, summary, summaryRange, activities, statusAgg, vo2Range, vo2Older, vo2Latest] = await Promise.all([
    garminGet(`/hrv-service/hrv/${today}`, token),
    garminGet(`/hrv-service/hrv/daily/${start28}/${today}`, token),
    garminGet(`/sleep-service/sleep/dailySleepSummariesByDate?startDate=${start28}&endDate=${today}`, token),
    garminGet(`/usersummary-service/usersummary/daily?calendarDate=${today}`, token),
    garminGet(`/usersummary-service/v2/dailysummaries?startDate=${isoDateOffset(13)}&endDate=${today}`, token),
    garminGet(`/activitylist-service/activities/search/activities?start=0&limit=40`, token),
    garminGet(`/metrics-service/metrics/trainingstatus/aggregated/${today}`, token),
    garminGet(`/metrics-service/metrics/maxmet/daily/${start28}/${today}`, token),
    garminGet(`/metrics-service/metrics/maxmet/daily/${start180}/${isoDateOffset(28)}`, token),
    garminGet(`/metrics-service/metrics/maxmet/latest/${today}`, token),
  ]);

  const sumObjCheck = asObj(summary.data);
  const summaryHasCore = Boolean(
    summary.ok && sumObjCheck && (
      asNum(sumObjCheck.restingHeartRate) !== null ||
      asNum(sumObjCheck.bodyBatteryMostRecentValue) !== null ||
      asNum(sumObjCheck.averageStressLevel) !== null
    ),
  );
  const hrvObjCheck = asObj(hrvToday.data);
  const hrvHasCore = Boolean(
    hrvToday.ok && hrvObjCheck && asNum(asObj(hrvObjCheck.hrvSummary)?.lastNightAvg ?? hrvObjCheck.lastNightAvg) !== null,
  );

  await Promise.all([
    !hrvHasCore ? garminGet(`/hrv-service/hrv/${yesterday}`, token).then((r) => { if (r.ok) hrvToday = r; }) : null,
    !sleep.ok ? garminGet(`/sleep-service/sleep/dailySleep?date=${yesterday}`, token).then((r) => { if (r.ok) sleep = r; }) : null,
    !summaryHasCore ? garminGet(`/usersummary-service/usersummary/daily?calendarDate=${yesterday}`, token).then((r) => { if (r.ok) summary = r; }) : null,
    !statusAgg.ok ? garminGet(`/metrics-service/metrics/trainingstatus/daily/${yesterday}`, token).then((r) => { if (r.ok) statusAgg = r; }) : null,
  ].filter(Boolean));

  const fetchedSections = [];
  const athlete = { ...(asObj(fallback.athlete) || {}) };
  delete athlete.proposedFtp;
  delete athlete.proposedFtpReason;

  const biometrics = {
    date: today,
    hrvLastNightMs: null,
    hrv7dAvgMs: null,
    hrv60dBandMin: null,
    hrv60dBandMax: null,
    hrvStatus: null,
    rhrTodayBpm: null,
    rhr60dBaselineBpm: null,
    sleepHours: null,
    sleepScore: null,
    bodyBatteryMorning: null,
    stressAvg: null,
    hrDriftPct: null,
    dataComplete: false,
  };

  // HRV series
  let hrvSeries;
  const hrvRangeObj = asObj(hrvRange.data);
  const hrvDaysArr = Array.isArray(hrvRange.data)
    ? hrvRange.data
    : Array.isArray(hrvRangeObj?.hrvSummaries)
      ? hrvRangeObj.hrvSummaries
      : null;
  if (hrvRange.ok && hrvDaysArr && hrvDaysArr.length > 0) {
    hrvSeries = hrvDaysArr
      .map((entry) => {
        const o = asObj(entry);
        if (!o) return null;
        const date = String(o.calendarDate || o.date || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
        const daily = asNum(o.lastNightAvg ?? o.daily);
        const avg7d = asNum(o.weeklyAvg ?? o.avg7d);
        const base = asObj(o.baseline);
        const bandMin = asNum(base?.balancedLow ?? o.bandMin);
        const bandMax = asNum(base?.balancedUpper ?? o.bandMax);
        const st = String(o.status || '').toUpperCase();
        const status = daily === null ? 'missing' : (st === 'UNBALANCED' || st === 'LOW' ? 'unbalanced' : 'balanced');
        return {
          date,
          daily: daily !== null ? Math.round(daily) : null,
          avg7d: avg7d !== null ? Math.round(avg7d) : null,
          status,
          bandMin: bandMin !== null ? Math.round(bandMin) : null,
          bandMax: bandMax !== null ? Math.round(bandMax) : null,
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.date.localeCompare(b.date));

    const validDays = hrvSeries.filter((x) => x.daily !== null);
    if (validDays.length > 0) {
      const latest = validDays[validDays.length - 1];
      biometrics.date = latest.date;
      biometrics.hrvLastNightMs = latest.daily;
      biometrics.hrv7dAvgMs = latest.avg7d !== null
        ? latest.avg7d
        : Math.round(validDays.slice(-7).reduce((acc, d) => acc + Number(d.daily), 0) / Math.min(7, validDays.length));
      if (latest.bandMin !== null) biometrics.hrv60dBandMin = latest.bandMin;
      if (latest.bandMax !== null) biometrics.hrv60dBandMax = latest.bandMax;
      biometrics.hrvStatus = latest.status === 'unbalanced' ? 'Nevyvážený' : 'Vyvážený';
      fetchedSections.push('HRV');
    }
  }

  const hrvSummary = asObj(asObj(hrvToday.data)?.hrvSummary) || asObj(hrvToday.data);
  if (hrvToday.ok && hrvSummary) {
    const ln = asNum(hrvSummary.lastNightAvg ?? hrvSummary.lastNight5MinHigh ?? hrvSummary.nightlyAvg);
    const wk = asNum(hrvSummary.weeklyAvg);
    const base = asObj(hrvSummary.baseline);
    const low = asNum(base?.balancedLow ?? base?.lowUpper);
    const high = asNum(base?.balancedUpper ?? base?.balancedHigh);
    if (ln !== null) biometrics.hrvLastNightMs = Math.round(ln);
    if (wk !== null) biometrics.hrv7dAvgMs = Math.round(wk);
    if (low !== null) biometrics.hrv60dBandMin = Math.round(low);
    if (high !== null) biometrics.hrv60dBandMax = Math.round(high);
    const st = String(hrvSummary.status || '').toUpperCase();
    if (st === 'BALANCED') biometrics.hrvStatus = 'Vyvážený';
    else if (st === 'UNBALANCED' || st === 'LOW') biometrics.hrvStatus = 'Nevyvážený';
    if (hrvSummary.calendarDate) biometrics.date = String(hrvSummary.calendarDate).slice(0, 10);
    if ((ln !== null || wk !== null) && !fetchedSections.includes('HRV')) fetchedSections.push('HRV');
  }

  // Sleep
  const sleepEntries = [];
  if (sleep.ok && sleep.data) {
    if (Array.isArray(sleep.data)) {
      for (const item of sleep.data) {
        const o = asObj(item);
        if (o) sleepEntries.push(asObj(o.dailySleepDTO) || o);
      }
    } else {
      const sObj = asObj(sleep.data);
      const list = sObj && (Array.isArray(sObj.sleepSummaries) ? sObj.sleepSummaries : Array.isArray(sObj.dailySleepSummaries) ? sObj.dailySleepSummaries : null);
      if (list) {
        for (const item of list) {
          const o = asObj(item);
          if (o) sleepEntries.push(asObj(o.dailySleepDTO) || o);
        }
      } else if (sObj) {
        sleepEntries.push(asObj(sObj.dailySleepDTO) || sObj);
      }
    }
  }
  const validSleep = sleepEntries
    .map((dto) => {
      const date = String(dto.calendarDate || dto.date || '').slice(0, 10);
      const sleepSec = asNum(dto.sleepTimeSeconds ?? dto.durationInSeconds ?? dto.totalSleepSeconds);
      const scoreVal = asNum(asObj(asObj(dto.sleepScores)?.overall)?.value ?? dto.sleepScore ?? dto.overallSleepScore);
      const rhrSleep = asNum(dto.restingHeartRate);
      return { date, sleepSec, scoreVal, rhrSleep };
    })
    .filter((x) => (x.sleepSec !== null && x.sleepSec > 0) || x.scoreVal !== null)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (validSleep.length > 0) {
    const latest = validSleep[validSleep.length - 1];
    if (latest.sleepSec !== null && latest.sleepSec > 0) biometrics.sleepHours = Math.round((latest.sleepSec / 3600) * 10) / 10;
    if (latest.scoreVal !== null) biometrics.sleepScore = Math.round(latest.scoreVal);
    if (latest.rhrSleep !== null && biometrics.rhrTodayBpm === null) biometrics.rhrTodayBpm = Math.round(latest.rhrSleep);
    if (biometrics.sleepHours !== null || biometrics.sleepScore !== null) fetchedSections.push('Spánek');
  }

  // Summary
  const summaryCandidates = [];
  if (summaryRange.ok) {
    if (Array.isArray(summaryRange.data)) {
      summaryRange.data.forEach((item) => { const o = asObj(item); if (o) summaryCandidates.push(o); });
    } else {
      const list = asObj(summaryRange.data)?.dailySummaries;
      if (Array.isArray(list)) list.forEach((item) => { const o = asObj(item); if (o) summaryCandidates.push(o); });
    }
  }
  if (summary.ok) {
    if (Array.isArray(summary.data)) summary.data.forEach((item) => { const o = asObj(item); if (o) summaryCandidates.push(o); });
    else if (asObj(summary.data)) summaryCandidates.push(asObj(summary.data));
  }
  summaryCandidates.sort((a, b) => String(a.calendarDate || a.date || '').localeCompare(String(b.calendarDate || b.date || '')));
  const rhrHist = summaryCandidates.map((s) => asNum(s.restingHeartRate ?? s.restingHeartRateInBeatsPerMinute)).filter((v) => v !== null && v > 25 && v < 120);
  for (let i = summaryCandidates.length - 1; i >= 0; i--) {
    const s = summaryCandidates[i];
    const rhr = asNum(s.restingHeartRate ?? s.restingHeartRateInBeatsPerMinute);
    const rhrBase = asNum(s.lastSevenDaysAvgRestingHeartRate ?? s.averageRestingHeartRate);
    const bb = asNum(s.bodyBatteryMostRecentValue ?? s.bodyBatteryHighestValue ?? s.bodyBatteryAtWakeTime ?? s.bodyBatteryChargedValue);
    const stress = asNum(s.averageStressLevel);
    if (biometrics.rhrTodayBpm === null && rhr !== null) biometrics.rhrTodayBpm = Math.round(rhr);
    if (biometrics.rhr60dBaselineBpm === null && rhrBase !== null) biometrics.rhr60dBaselineBpm = Math.round(rhrBase);
    if (biometrics.bodyBatteryMorning === null && bb !== null && bb > 0) biometrics.bodyBatteryMorning = Math.round(bb);
    if (biometrics.stressAvg === null && stress !== null && stress >= 0) biometrics.stressAvg = Math.round(stress);
  }
  if (biometrics.rhr60dBaselineBpm === null && rhrHist.length >= 3) {
    biometrics.rhr60dBaselineBpm = Math.round(rhrHist.reduce((acc, v) => acc + v, 0) / rhrHist.length);
  }
  if (biometrics.rhrTodayBpm !== null || biometrics.bodyBatteryMorning !== null || biometrics.stressAvg !== null) {
    fetchedSections.push('Denní souhrn');
  }

  // Activities
  let activitiesOut;
  let load = { ...(asObj(fallback.load) || {}) };
  if (activities.ok && Array.isArray(activities.data) && activities.data.length > 0) {
    const mapped = activities.data
      .map((entry) => {
        const a = asObj(entry);
        if (!a) return null;
        const date = String(a.startTimeLocal || a.startTimeGMT || a.date || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
        const title = String(a.activityName || 'Aktivita Garmin').slice(0, 80);
        const sport = mapGarminSport(asObj(a.activityType)?.typeKey ?? a.sportType, title);
        const durationSec = asNum(a.duration) ?? 0;
        const distM = asNum(a.distance) ?? 0;
        const avgP = asNum(a.avgPower ?? a.averagePower);
        const np = asNum(a.normPower ?? a.normalizedPower);
        return {
          date,
          sport,
          title,
          durationMin: Math.round(durationSec / 60),
          distanceKm: Math.round((distM / 1000) * 10) / 10,
          elevationM: Math.round(asNum(a.elevationGain) ?? 0),
          avgPowerW: avgP !== null ? Math.round(avgP) : null,
          normPowerW: np !== null ? Math.round(np) : null,
          energyKj: avgP !== null && durationSec > 0 && sport === 'Kolo' ? Math.round((avgP * durationSec) / 1000) : null,
          decouplingPct: null,
          rpe: asNum(a.aerobicTrainingEffect) !== null ? Math.min(10, Math.max(1, Math.round(Number(a.aerobicTrainingEffect) * 2))) : null,
          tss: asNum(a.trainingStressScore) !== null ? Math.round(Number(a.trainingStressScore)) : Math.round((durationSec / 3600) * 55),
        };
      })
      .filter(Boolean);
    if (mapped.length > 0) {
      activitiesOut = mapped;
      fetchedSections.push('Aktivity');
      const nowMs = Date.now();
      let week7Tss = 0;
      let prev28Tss = 0;
      let bikeKm = 0;
      for (const act of mapped) {
        const ageDays = (nowMs - new Date(`${act.date}T12:00:00Z`).getTime()) / 86400000;
        if (ageDays >= 0 && ageDays <= 7) week7Tss += Number(act.tss || 0);
        if (ageDays > 7 && ageDays <= 35) prev28Tss += Number(act.tss || 0);
        if (act.sport === 'Kolo') bikeKm += Number(act.distanceKm || 0);
      }
      load = {
        ...load,
        currentWeekTss: Math.round(week7Tss),
        previous4wAvgTss: Math.round(prev28Tss / 4),
        recentBikeKm: Math.round(bikeKm),
      };
    }
  }

  // Training Status (optional; Personal API may return 404)
  let trainingStatus = asObj(fallback.trainingStatus) ? { ...fallback.trainingStatus } : undefined;
  const tsObj = asObj(statusAgg.data);
  const latestData = asObj(asObj(tsObj?.mostRecentTrainingStatus)?.latestTrainingStatusData);
  const devKey = latestData ? Object.keys(latestData)[0] : null;
  const devTs = devKey ? asObj(latestData[devKey]) : null;
  if (devTs) {
    const rawPhrase = String(devTs.trainingStatusFeedbackPhrase || devTs.trainingStatus || '');
    const acute = asNum(asObj(devTs.acuteTrainingLoadDTO)?.dailyTrainingLoadAcute ?? asObj(devTs.acuteTrainingLoadDTO)?.acuteTrainingLoad);
    const focusMap = asObj(asObj(tsObj?.mostRecentTrainingLoadBalance)?.metricsTrainingLoadBalanceDTOMap);
    const focusDev = focusMap ? asObj(focusMap[Object.keys(focusMap)[0]]) : null;
    if (rawPhrase || acute !== null) {
      trainingStatus = {
        ...(trainingStatus || {}),
        status: rawPhrase ? translateTrainingStatus(rawPhrase) : String(trainingStatus?.status || 'Aktuální'),
        acuteLoad: acute !== null ? Math.round(acute) : trainingStatus?.acuteLoad,
        loadFocus: String(focusDev?.trainingBalanceFeedbackPhrase || '').replace(/_/g, ' ') || String(trainingStatus?.loadFocus || ''),
      };
      fetchedSections.push('Stav tréninku');
    }
  }

  // VO2 Max
  let vo2max = asObj(fallback.vo2max) ? { ...fallback.vo2max } : undefined;
  const vo2Map = new Map();
  const vo2Combined = [
    ...(Array.isArray(vo2Older.data) ? vo2Older.data : []),
    ...(Array.isArray(vo2Range.data) ? vo2Range.data : []),
  ];
  for (const item of vo2Combined) {
    const o = asObj(item);
    const generic = asObj(o?.generic);
    const cycling = asObj(o?.cycling);
    const src = generic || cycling;
    const date = String(src?.calendarDate || o?.calendarDate || '').slice(0, 10);
    const val = asNum(generic?.vo2MaxValue ?? generic?.vo2MaxPreciseValue ?? cycling?.vo2MaxValue ?? cycling?.vo2MaxPreciseValue);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && val !== null && val > 0) {
      vo2Map.set(date, {
        date,
        value: Math.round(val),
        rating: val >= 50 ? 'Vynikající' : val >= 45 ? 'Velmi dobrý' : 'Dobrý',
        note: generic ? 'Běh / obecný odhad Garmin' : 'Cyklistický odhad Garmin',
      });
    }
  }
  const vo2Points = Array.from(vo2Map.values()).sort((a, b) => a.date.localeCompare(b.date));
  const latestVo2Obj = asObj(vo2Latest.data);
  const latestVal = asNum(asObj(latestVo2Obj?.generic)?.vo2MaxPreciseValue ?? asObj(latestVo2Obj?.generic)?.vo2MaxValue ?? asObj(latestVo2Obj?.cycling)?.vo2MaxPreciseValue ?? asObj(latestVo2Obj?.cycling)?.vo2MaxValue);
  if (vo2Points.length > 0 || latestVal !== null) {
    const currentVal = latestVal !== null ? Math.round(latestVal) : vo2Points[vo2Points.length - 1].value;
    const recent28 = vo2Points.filter((p) => (Date.now() - new Date(`${p.date}T12:00:00Z`).getTime()) / 86400000 <= 32);
    vo2max = {
      ...(vo2max || {}),
      current: currentVal,
      trainingStatusFactor: currentVal,
      rating: currentVal >= 50 ? 'Vynikající' : currentVal >= 45 ? 'Velmi dobrý' : 'Dobrý',
      history: {
        ...(asObj(vo2max?.history) || {}),
        ...(recent28.length >= 2 ? { '4w': recent28.slice(-10) } : vo2Points.length >= 2 ? { '4w': vo2Points.slice(-8) } : {}),
        ...(vo2Points.length >= 2 ? { '6m': vo2Points.slice(-24) } : {}),
        ...(vo2Points.length >= 2 ? { '1y': vo2Points.slice(-36) } : {}),
      },
    };
    if (trainingStatus) {
      trainingStatus.vo2maxFactor = currentVal;
      trainingStatus.vo2maxFactorRating = String(vo2max.rating);
    }
    fetchedSections.push('VO₂ Max');
  }

  biometrics.dataComplete = biometrics.hrv7dAvgMs !== null && biometrics.sleepHours !== null && biometrics.rhrTodayBpm !== null;

  const plan = {
    schemaVersion: '1.1',
    source: fetchedSections.length
      ? `Garmin Connect Personal API (${fetchedSections.join(', ')})`
      : 'Garmin Connect Personal API (bez nových záznamů)',
    generatedAt: new Date().toISOString(),
    athlete,
    biometrics,
    vo2max: vo2max || fallback.vo2max,
    trainingStatus: trainingStatus || fallback.trainingStatus,
    hrvSeries: hrvSeries || fallback.hrvSeries || [],
    powerCurve: fallback.powerCurve || [],
    load,
    activities: Array.isArray(activitiesOut) ? activitiesOut : (fallback.activities || []),
  };

  const json = JSON.stringify(plan, null, 2);
  if (/api[_-]?key|bearer|access[_-]?token|refresh[_-]?token|authorization/i.test(json)) {
    throw new Error('Aborted write: sensitive token string detected in output.');
  }
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, `${json}\n`, 'utf8');
  console.log(`Synced sections: ${fetchedSections.join(', ') || 'none'} -> ${path.relative(process.cwd(), OUT_FILE)}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
