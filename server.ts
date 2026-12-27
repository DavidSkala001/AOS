import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';

const PORT = Number(process.env.PORT) || 3000;
const GARMIN_API_BASE = 'https://personal.connectapi.garmin.com';
const TOKEN_ENDPOINT = `${GARMIN_API_BASE}/personalapitoken-service/personal-api/personal-api-key/token`;
const TOKEN_TTL_MS = 23 * 60 * 60 * 1000;
const SYNC_COOLDOWN_MS = 3000;

interface TokenCache {
  token: string;
  expiresAt: number;
}

let tokenCache: TokenCache | null = null;
let lastSyncAt: string | null = null;
let lastSyncMs = 0;
let lastSyncSources: string[] = [];

function isoDateOffset(daysAgo: number): string {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function getApiKey(): string {
  return (process.env.GARMIN_PERSONAL_API_KEY || '').trim();
}

async function getGarminAccessToken(apiKey: string, forceRefresh = false): Promise<string> {
  if (!forceRefresh && tokenCache && tokenCache.expiresAt > Date.now()) {
    return tokenCache.token;
  }

  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `ApiKey ${apiKey}`,
      Accept: 'application/json, text/plain',
    },
    signal: AbortSignal.timeout(12000),
  });

  if (!res.ok) {
    tokenCache = null;
    const errText = res.status === 401 || res.status === 403
      ? 'Garmin odmítl osobní API klíč (neplatný, expirovaný nebo odvolaný klíč).'
      : `Výměna tokenu Garmin selhala (HTTP ${res.status}).`;
    const err = new Error(errText) as Error & { status?: number };
    err.status = res.status === 401 || res.status === 403 ? 401 : 502;
    throw err;
  }

  const contentType = res.headers.get('content-type') || '';
  let token = '';
  if (contentType.includes('application/json')) {
    const json = (await res.json()) as Record<string, unknown>;
    const candidate = json.access_token || json.accessToken || json.token;
    if (typeof candidate === 'string') {
      token = candidate.trim();
    }
  } else {
    token = (await res.text()).trim().replace(/^"|"$/g, '');
  }

  if (!token) {
    throw new Error('Garmin vrátil prázdnou odpověď místo přístupového tokenu.');
  }

  tokenCache = {
    token,
    expiresAt: Date.now() + TOKEN_TTL_MS,
  };
  return token;
}

async function garminGet(relativePath: string, token: string): Promise<{ ok: boolean; status: number; data: unknown }> {
  if (!relativePath.startsWith('/')) {
    return { ok: false, status: 400, data: null };
  }
  try {
    const res = await fetch(`${GARMIN_API_BASE}${relativePath}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    const text = await res.text();
    if (!text.trim()) {
      return { ok: false, status: 204, data: null };
    }
    return { ok: true, status: res.status, data: JSON.parse(text) };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function asNum(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function mapGarminSport(rawType: unknown, title?: unknown): string {
  const key = `${String(rawType || '')} ${String(title || '')}`.toLowerCase();
  if (key.includes('cycl') || key.includes('bike') || key.includes('biking') || key.includes('ride') || key.includes('virtual') || key.includes('kolo') || key.includes('jízda na kole')) {
    return 'Kolo';
  }
  if (key.includes('run') || key.includes('jog') || key.includes('trail') || key.includes('běh')) {
    return 'Běh';
  }
  if (key.includes('strength') || key.includes('gym') || key.includes('weight') || key.includes('core') || key.includes('cardio') || key.includes('kardio') || key.includes('síla') || key.includes('fitness')) {
    return 'Síla';
  }
  return 'Kolo';
}

function translateTrainingStatus(raw: string): string {
  const key = raw.toUpperCase();
  if (key.includes('PRODUCTIVE')) return 'Produktivní';
  if (key.includes('PEAKING')) return 'Vrcholná forma';
  if (key.includes('MAINTAINING')) return 'Udržovací';
  if (key.includes('RECOVERY')) return 'Regenerace';
  if (key.includes('DETRAINING')) return 'Podtrénování';
  if (key.includes('UNPRODUCTIVE')) return 'Neproduktivní';
  if (key.includes('OVERREACHING')) return 'Přetrénování';
  if (key.includes('STRAINED')) return 'Přetížení';
  if (key.includes('NO_STATUS')) return 'Bez stavu';
  return raw.replace(/_\d+$/, '').replace(/_/g, ' ');
}

function readLocalFallbackPlan(): Record<string, unknown> | null {
  const candidates = [
    path.resolve(process.cwd(), 'public', 'plan.json'),
    path.resolve(process.cwd(), 'dist', 'plan.json'),
  ];
  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      }
    } catch {
      // ignore invalid fallback file
    }
  }
  return null;
}

function normalizeGarminPayload(args: {
  today: string;
  yesterday: string;
  hrvTodayRaw: unknown;
  hrvRangeRaw: unknown;
  sleepRaw: unknown;
  summaryRaw: unknown;
  summaryRangeRaw: unknown;
  activitiesRaw: unknown;
  statusRaw: unknown;
  vo2RangeRaw: unknown;
  vo2OlderRaw: unknown;
  vo2LatestRaw: unknown;
}): { plan: Record<string, unknown>; fetchedSections: string[] } {
  const fallback = readLocalFallbackPlan() || {};
  const fetchedSections: string[] = [];

  const athlete: Record<string, unknown> = {
    ...(asObj(fallback.athlete) || {}),
  };
  delete athlete.proposedFtp;
  delete athlete.proposedFtpReason;

  const biometrics: Record<string, unknown> = {
    date: args.today,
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

  // 1. HRV série (28 dní)
  let hrvSeries: Array<Record<string, unknown>> | undefined;
  const hrvRangeObj = asObj(args.hrvRangeRaw);
  const hrvDaysArr = Array.isArray(args.hrvRangeRaw)
    ? args.hrvRangeRaw
    : Array.isArray(hrvRangeObj?.hrvSummaries)
      ? hrvRangeObj.hrvSummaries
      : null;
  if (hrvDaysArr && hrvDaysArr.length > 0) {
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
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));

    // Doplň nejnovější platné hodnoty z 28denní série, pokud dnešní souhrn ještě není k dispozici
    const validDays = hrvSeries.filter((x) => x.daily !== null);
    if (validDays.length > 0) {
      const latest = validDays[validDays.length - 1];
      biometrics.date = latest.date;
      biometrics.hrvLastNightMs = latest.daily;
      if (latest.avg7d !== null) {
        biometrics.hrv7dAvgMs = latest.avg7d;
      } else {
        const last7 = validDays.slice(-7);
        const sum = last7.reduce((acc, d) => acc + Number(d.daily), 0);
        biometrics.hrv7dAvgMs = Math.round(sum / last7.length);
      }
      if (latest.bandMin !== null) biometrics.hrv60dBandMin = latest.bandMin;
      if (latest.bandMax !== null) biometrics.hrv60dBandMax = latest.bandMax;
      biometrics.hrvStatus = latest.status === 'unbalanced' ? 'Nevyvážený' : 'Vyvážený';
      fetchedSections.push('HRV');
    }
  }

  // 2. Přepsat přesnějším dnešním/včerejším HRV souhrnem, pokud je dostupný
  const hrvObj = asObj(args.hrvTodayRaw);
  const hrvSummary = asObj(hrvObj?.hrvSummary) || hrvObj;
  if (hrvSummary) {
    const lastNight = asNum(hrvSummary.lastNightAvg ?? hrvSummary.lastNight5MinHigh ?? hrvSummary.nightlyAvg);
    const weekly = asNum(hrvSummary.weeklyAvg);
    const baseline = asObj(hrvSummary.baseline);
    const low = asNum(baseline?.balancedLow ?? baseline?.lowUpper);
    const high = asNum(baseline?.balancedUpper ?? baseline?.balancedHigh);
    if (lastNight !== null) biometrics.hrvLastNightMs = Math.round(lastNight);
    if (weekly !== null) biometrics.hrv7dAvgMs = Math.round(weekly);
    if (low !== null) biometrics.hrv60dBandMin = Math.round(low);
    if (high !== null) biometrics.hrv60dBandMax = Math.round(high);
    const rawStatus = String(hrvSummary.status || '').toUpperCase();
    if (rawStatus === 'BALANCED') biometrics.hrvStatus = 'Vyvážený';
    else if (rawStatus === 'UNBALANCED' || rawStatus === 'LOW') biometrics.hrvStatus = 'Nevyvážený';
    if (hrvSummary.calendarDate) biometrics.date = String(hrvSummary.calendarDate).slice(0, 10);
    if ((lastNight !== null || weekly !== null) && !fetchedSections.includes('HRV')) fetchedSections.push('HRV');
  }

  // 3. Spánek (podporuje dailySleepSummariesByDate pole i jednorázový objekt)
  const sleepEntries: Array<Record<string, unknown>> = [];
  if (Array.isArray(args.sleepRaw)) {
    for (const item of args.sleepRaw) {
      const o = asObj(item);
      if (o) sleepEntries.push(asObj(o.dailySleepDTO) || o);
    }
  } else {
    const sleepObj = asObj(args.sleepRaw);
    if (sleepObj) {
      const nestedArr = Array.isArray(sleepObj.sleepSummaries)
        ? sleepObj.sleepSummaries
        : Array.isArray(sleepObj.dailySleepSummaries)
          ? sleepObj.dailySleepSummaries
          : null;
      if (nestedArr) {
        for (const item of nestedArr) {
          const o = asObj(item);
          if (o) sleepEntries.push(asObj(o.dailySleepDTO) || o);
        }
      } else {
        sleepEntries.push(asObj(sleepObj.dailySleepDTO) || sleepObj);
      }
    }
  }
  const validSleepEntries = sleepEntries
    .map((dto) => {
      const date = String(dto.calendarDate || dto.date || '').slice(0, 10);
      const sleepSec = asNum(dto.sleepTimeSeconds ?? dto.durationInSeconds ?? dto.totalSleepSeconds);
      const scores = asObj(dto.sleepScores);
      const overall = asObj(scores?.overall);
      const scoreVal = asNum(overall?.value ?? dto.sleepScore ?? dto.overallSleepScore);
      const rhrSleep = asNum(dto.restingHeartRate);
      return { date, sleepSec, scoreVal, rhrSleep };
    })
    .filter((x) => (x.sleepSec !== null && x.sleepSec > 0) || x.scoreVal !== null)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (validSleepEntries.length > 0) {
    const latestSleep = validSleepEntries[validSleepEntries.length - 1];
    if (latestSleep.sleepSec !== null && latestSleep.sleepSec > 0) {
      biometrics.sleepHours = Math.round((latestSleep.sleepSec / 3600) * 10) / 10;
    }
    if (latestSleep.scoreVal !== null) {
      biometrics.sleepScore = Math.round(latestSleep.scoreVal);
    }
    if (latestSleep.rhrSleep !== null && biometrics.rhrTodayBpm === null) {
      biometrics.rhrTodayBpm = Math.round(latestSleep.rhrSleep);
    }
    if (biometrics.sleepHours !== null || biometrics.sleepScore !== null) {
      fetchedSections.push('Spánek');
    }
  }

  // 4. Denní souhrn (RHR, Body Battery, stres) – nejnovější platný záznam z denního souhrnu nebo rozsahu
  const summaryCandidates: Array<Record<string, unknown>> = [];
  if (Array.isArray(args.summaryRangeRaw)) {
    for (const item of args.summaryRangeRaw) {
      const o = asObj(item);
      if (o) summaryCandidates.push(o);
    }
  } else {
    const srObj = asObj(args.summaryRangeRaw);
    const list = srObj && Array.isArray(srObj.dailySummaries) ? srObj.dailySummaries : null;
    if (list) {
      for (const item of list) {
        const o = asObj(item);
        if (o) summaryCandidates.push(o);
      }
    }
  }
  const sumObj = asObj(args.summaryRaw);
  if (sumObj) summaryCandidates.push(sumObj);
  else if (Array.isArray(args.summaryRaw)) {
    for (const item of args.summaryRaw) {
      const o = asObj(item);
      if (o) summaryCandidates.push(o);
    }
  }
  summaryCandidates.sort((a, b) =>
    String(a.calendarDate || a.date || '').localeCompare(String(b.calendarDate || b.date || '')),
  );
  const rhrHistory: number[] = [];
  for (const s of summaryCandidates) {
    const rhr = asNum(s.restingHeartRate ?? s.restingHeartRateInBeatsPerMinute);
    if (rhr !== null && rhr > 25 && rhr < 120) rhrHistory.push(rhr);
  }
  for (let i = summaryCandidates.length - 1; i >= 0; i--) {
    const s = summaryCandidates[i];
    const rhr = asNum(s.restingHeartRate ?? s.restingHeartRateInBeatsPerMinute);
    const rhrBase = asNum(s.lastSevenDaysAvgRestingHeartRate ?? s.averageRestingHeartRate);
    const bb = asNum(
      s.bodyBatteryMostRecentValue ??
        s.bodyBatteryHighestValue ??
        s.bodyBatteryAtWakeTime ??
        s.bodyBatteryChargedValue,
    );
    const stress = asNum(s.averageStressLevel);
    if (biometrics.rhrTodayBpm === null && rhr !== null) biometrics.rhrTodayBpm = Math.round(rhr);
    if (biometrics.rhr60dBaselineBpm === null && rhrBase !== null) biometrics.rhr60dBaselineBpm = Math.round(rhrBase);
    if (biometrics.bodyBatteryMorning === null && bb !== null && bb > 0) biometrics.bodyBatteryMorning = Math.round(bb);
    if (biometrics.stressAvg === null && stress !== null && stress >= 0) biometrics.stressAvg = Math.round(stress);
  }
  if (biometrics.rhr60dBaselineBpm === null && rhrHistory.length >= 3) {
    const sum = rhrHistory.reduce((acc, v) => acc + v, 0);
    biometrics.rhr60dBaselineBpm = Math.round(sum / rhrHistory.length);
  }
  if (
    biometrics.rhrTodayBpm !== null ||
    biometrics.bodyBatteryMorning !== null ||
    biometrics.stressAvg !== null
  ) {
    fetchedSections.push('Denní souhrn');
  }

  // 5. Aktivity + přepočet týdenního TSS
  let activities: Array<Record<string, unknown>> | undefined;
  let load = { ...(asObj(fallback.load) || {}) };
  const actList = Array.isArray(args.activitiesRaw) ? args.activitiesRaw : null;
  if (actList && actList.length > 0) {
    activities = actList
      .map((entry) => {
        const a = asObj(entry);
        if (!a) return null;
        const startLocal = String(a.startTimeLocal || a.startTimeGMT || a.date || '');
        const date = startLocal.slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
        const typeObj = asObj(a.activityType);
        const title = String(a.activityName || 'Aktivita Garmin').slice(0, 80);
        const sport = mapGarminSport(typeObj?.typeKey ?? a.sportType, title);
        const durationSec = asNum(a.duration) ?? 0;
        const distM = asNum(a.distance) ?? 0;
        const avgP = asNum(a.avgPower ?? a.averagePower);
        const np = asNum(a.normPower ?? a.normalizedPower);
        const kj = avgP !== null && durationSec > 0 && sport === 'Kolo' ? Math.round((avgP * durationSec) / 1000) : null;
        return {
          date,
          sport,
          title,
          durationMin: Math.round(durationSec / 60),
          distanceKm: Math.round((distM / 1000) * 10) / 10,
          elevationM: Math.round(asNum(a.elevationGain) ?? 0),
          avgPowerW: avgP !== null ? Math.round(avgP) : null,
          normPowerW: np !== null ? Math.round(np) : null,
          energyKj: kj,
          decouplingPct: null,
          rpe: asNum(a.aerobicTrainingEffect) !== null ? Math.min(10, Math.max(1, Math.round(Number(a.aerobicTrainingEffect) * 2))) : null,
          tss: asNum(a.trainingStressScore) !== null ? Math.round(Number(a.trainingStressScore)) : Math.round((durationSec / 3600) * 55),
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    if (activities.length > 0) {
      fetchedSections.push('Aktivity');
      const nowMs = Date.now();
      let week7Tss = 0;
      let prev28Tss = 0;
      let bikeKm = 0;
      for (const act of activities) {
        const dt = new Date(`${String(act.date)}T12:00:00Z`).getTime();
        const ageDays = (nowMs - dt) / 86400000;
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

  // 6. Stav tréninku (z aggregated/daily)
  const fallbackTs = asObj(fallback.trainingStatus);
  let trainingStatus = fallbackTs ? { ...fallbackTs } : undefined;
  const tsObj = asObj(args.statusRaw);
  const mostRecentTs = asObj(tsObj?.mostRecentTrainingStatus);
  const latestData = asObj(mostRecentTs?.latestTrainingStatusData);
  const deviceKey = latestData ? Object.keys(latestData)[0] : null;
  const devTs = deviceKey ? asObj(latestData?.[deviceKey]) : null;
  if (devTs) {
    const rawPhrase = String(devTs.trainingStatusFeedbackPhrase || devTs.trainingStatus || '');
    const translated = rawPhrase ? translateTrainingStatus(rawPhrase) : '';
    const acute = asObj(devTs.acuteTrainingLoadDTO);
    const acuteLoad = asNum(acute?.dailyTrainingLoadAcute ?? acute?.acuteTrainingLoad);
    const focusRaw = asObj(tsObj?.mostRecentTrainingLoadBalance)?.metricsTrainingLoadBalanceDTOMap;
    const focusMap = asObj(focusRaw);
    const focusDev = focusMap ? asObj(focusMap[Object.keys(focusMap)[0]]) : null;
    const focusPhrase = String(focusDev?.trainingBalanceFeedbackPhrase || '').replace(/_/g, ' ');
    if (translated || acuteLoad !== null) {
      trainingStatus = {
        ...(trainingStatus || {}),
        status: translated || String(trainingStatus?.status || 'Aktuální'),
        acuteLoad: acuteLoad !== null ? Math.round(acuteLoad) : trainingStatus?.acuteLoad,
        loadFocus: focusPhrase || String(trainingStatus?.loadFocus || ''),
      };
      fetchedSections.push('Stav tréninku');
    }
  }

  // 7. VO2 Max (aktuální + reálná historie z maxmet)
  const fallbackVo2 = asObj(fallback.vo2max);
  let vo2max = fallbackVo2 ? { ...fallbackVo2 } : undefined;
  const vo2Map = new Map<string, { date: string; value: number; rating: string; note: string }>();
  const vo2Combined = [
    ...(Array.isArray(args.vo2OlderRaw) ? args.vo2OlderRaw : []),
    ...(Array.isArray(args.vo2RangeRaw) ? args.vo2RangeRaw : []),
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

  const latestVo2Obj = asObj(args.vo2LatestRaw);
  const latestGen = asObj(latestVo2Obj?.generic);
  const latestCyc = asObj(latestVo2Obj?.cycling);
  const latestVal = asNum(latestGen?.vo2MaxPreciseValue ?? latestGen?.vo2MaxValue ?? latestCyc?.vo2MaxPreciseValue ?? latestCyc?.vo2MaxValue);

  if (vo2Points.length > 0 || latestVal !== null) {
    const currentVal = latestVal !== null ? Math.round(latestVal) : vo2Points[vo2Points.length - 1].value;
    const factorVal = (latestCyc && asNum(latestCyc.vo2MaxValue) !== null)
      ? Math.round(Number(latestCyc.vo2MaxValue))
      : currentVal;
    const prevHist = asObj(vo2max?.history) || {};
    const recent28 = vo2Points.filter((p) => (Date.now() - new Date(`${p.date}T12:00:00Z`).getTime()) / 86400000 <= 32);
    vo2max = {
      ...(vo2max || {}),
      current: currentVal,
      trainingStatusFactor: factorVal,
      rating: currentVal >= 50 ? 'Vynikající' : currentVal >= 45 ? 'Velmi dobrý' : 'Dobrý',
      history: {
        ...prevHist,
        ...(recent28.length >= 2 ? { '4w': recent28.slice(-10) } : vo2Points.length >= 2 ? { '4w': vo2Points.slice(-8) } : {}),
        ...(vo2Points.length >= 2 ? { '6m': vo2Points.slice(-24) } : {}),
        ...(vo2Points.length >= 2 ? { '1y': vo2Points.slice(-36) } : {}),
      },
    };
    if (trainingStatus) {
      trainingStatus.vo2maxFactor = factorVal;
      trainingStatus.vo2maxFactorRating = String(vo2max.rating);
    }
    fetchedSections.push('VO₂ Max');
  }

  biometrics.dataComplete = biometrics.hrv7dAvgMs !== null && biometrics.sleepHours !== null && biometrics.rhrTodayBpm !== null;

  const plan: Record<string, unknown> = {
    schemaVersion: '1.1',
    source: fetchedSections.length
      ? `Garmin Connect Personal API (${fetchedSections.join(', ')})`
      : 'Garmin Connect Personal API (serverový proxy — bez nových záznamů)',
    generatedAt: new Date().toISOString(),
    athlete,
    biometrics,
    vo2max: vo2max || fallback.vo2max,
    trainingStatus: trainingStatus || fallback.trainingStatus,
    hrvSeries: hrvSeries || fallback.hrvSeries || [],
    powerCurve: fallback.powerCurve || [],
    load,
    activities: activities || fallback.activities || [],
  };

  return { plan, fetchedSections };
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/garmin/status', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      configured: Boolean(getApiKey()),
      tokenCached: Boolean(tokenCache && tokenCache.expiresAt > Date.now()),
      tokenExpiresAt: tokenCache && tokenCache.expiresAt > Date.now() ? new Date(tokenCache.expiresAt).toISOString() : null,
      lastSyncAt,
      lastSyncSources,
    });
  });

  app.post('/api/garmin/sync', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');

    if (req.get('X-Tempo-Sync') !== '1') {
      res.status(403).json({ error: 'forbidden', message: 'Chybí ověřovací hlavička synchronizace.' });
      return;
    }

    const apiKey = getApiKey();
    if (!apiKey) {
      res.status(400).json({
        error: 'missing_key',
        message: 'Proměnná GARMIN_PERSONAL_API_KEY není na serveru nastavená. Přidejte ji v nastavení Secrets.',
      });
      return;
    }

    if (Date.now() - lastSyncMs < SYNC_COOLDOWN_MS) {
      res.status(429).json({
        error: 'rate_limited',
        message: 'Synchronizace proběhla před chvílí. Zkuste to za pár sekund znovu.',
      });
      return;
    }
    lastSyncMs = Date.now();

    try {
      let token = await getGarminAccessToken(apiKey, false);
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

      // Jednorázová obnova tokenu při 401
      if ([hrvRange, activities, vo2Range].every((r) => r.status === 401)) {
        token = await getGarminAccessToken(apiKey, true);
        [hrvToday, hrvRange, sleep, summary, summaryRange, activities, statusAgg, vo2Range, vo2Older, vo2Latest] = await Promise.all([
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
      }

      // Fallback na včerejšek nebo alternativní Personal API cestu
      const summaryDataObj = asObj(summary.data);
      const summaryHasCore = Boolean(
        summary.ok &&
          summaryDataObj &&
          (asNum(summaryDataObj.restingHeartRate) !== null ||
            asNum(summaryDataObj.bodyBatteryMostRecentValue) !== null ||
            asNum(summaryDataObj.averageStressLevel) !== null),
      );
      const hrvDataObj = asObj(hrvToday.data);
      const hrvHasCore = Boolean(
        hrvToday.ok &&
          hrvDataObj &&
          asNum(asObj(hrvDataObj.hrvSummary)?.lastNightAvg ?? hrvDataObj.lastNightAvg) !== null,
      );

      const fallbacks: Promise<void>[] = [];
      if (!hrvHasCore) {
        fallbacks.push(garminGet(`/hrv-service/hrv/${yesterday}`, token).then((r) => { if (r.ok) hrvToday = r; }));
      }
      if (!sleep.ok) {
        fallbacks.push(garminGet(`/sleep-service/sleep/dailySleep?date=${yesterday}`, token).then((r) => { if (r.ok) sleep = r; }));
      }
      if (!summaryHasCore) {
        fallbacks.push(garminGet(`/usersummary-service/usersummary/daily?calendarDate=${yesterday}`, token).then((r) => { if (r.ok) summary = r; }));
      }
      if (!statusAgg.ok) {
        fallbacks.push(garminGet(`/metrics-service/metrics/trainingstatus/daily/${yesterday}`, token).then((r) => { if (r.ok) statusAgg = r; }));
      }
      if (fallbacks.length > 0) await Promise.all(fallbacks);

      const allResults = [hrvToday, hrvRange, sleep, summary, summaryRange, activities, statusAgg, vo2Range, vo2Older, vo2Latest];
      if (!allResults.some((r) => r.ok)) {
        res.status(502).json({
          error: 'upstream_unavailable',
          message: 'Garmin API vrátilo chybu pro všechny datové body. Ověřte oprávnění klíče nebo použijte ./plan.json.',
        });
        return;
      }

      const { plan, fetchedSections } = normalizeGarminPayload({
        today,
        yesterday,
        hrvTodayRaw: hrvToday.ok ? hrvToday.data : null,
        hrvRangeRaw: hrvRange.ok ? hrvRange.data : null,
        sleepRaw: sleep.ok ? sleep.data : null,
        summaryRaw: summary.ok ? summary.data : null,
        summaryRangeRaw: summaryRange.ok ? summaryRange.data : null,
        activitiesRaw: activities.ok ? activities.data : null,
        statusRaw: statusAgg.ok ? statusAgg.data : null,
        vo2RangeRaw: vo2Range.ok ? vo2Range.data : null,
        vo2OlderRaw: vo2Older.ok ? vo2Older.data : null,
        vo2LatestRaw: vo2Latest.ok ? vo2Latest.data : null,
      });

      lastSyncAt = new Date().toISOString();
      lastSyncSources = fetchedSections;

      res.json({
        ok: true,
        fetchedSections,
        syncedAt: lastSyncAt,
        endpointStatuses: {
          hrvToday: hrvToday.status,
          hrvRange: hrvRange.status,
          sleep: sleep.status,
          summary: summary.status,
          summaryRange: summaryRange.status,
          activities: activities.status,
          trainingStatus: statusAgg.status,
          vo2Range: vo2Range.status,
          vo2Older: vo2Older.status,
          vo2Latest: vo2Latest.status,
        },
        plan,
      });
    } catch (err) {
      const e = err as Error & { status?: number };
      res.status(e.status || 502).json({
        error: 'garmin_auth_failed',
        message: e.message || 'Synchronizace s Garmin Connect Personal API selhala.',
      });
    }
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Tempo server běží na http://0.0.0.0:${PORT}`);
  });
}

startServer();
