# Tempo — Athlete OS

Soukromý, jedno-uživatelský operační systém pro vytrvalostního sportovce (cyklistika, běh, síla) s napojením na **Garmin Connect Personal API** (pull režim, bez FTP). Optimalizováno jako PWA pro iOS/iPadOS (`apple-mobile-web-app-capable`), výchozí světlý režim s přepínačem na tmavý režim.

## Přehled souborů pro deployment na GitHub

- `index.html` — kompletní single-file webová aplikace v češtině (deterministický semafor L1–L6, karty **VO₂ Max**, **Stav tréninku**, **Regenerace / Stav VST**, export `.zwo`, historie a audit).
- `server.ts` — volitelný Node/Express serverový proxy pro živou synchronizaci (`/api/garmin/status`, `/api/garmin/sync`) bez odhalení API klíče v prohlížeči.
- `scripts/sync-garmin.mjs` — samostatný skript bez externích závislostí pro pravidelné stažení dat z Garmin Connect Personal API do `public/plan.json`.
- `.github/workflows/sync-garmin.yml` — GitHub Actions workflow pro denní automatickou aktualizaci `public/plan.json`.
- `public/plan.json` — normalizovaný snapshot dat (HRV / Stav VST, Spánek, Denní souhrn, VO₂ Max, Aktivity) bez jakýchkoli klíčů a tokenů.
- `public/manifest.webmanifest`, `public/sw.js`, `public/icon.svg`, `public/apple-touch-icon.png`, `public/pwa-192x192.png`, `public/pwa-512x512.png`, `public/pwa-maskable-512x512.png` — PWA soubory a ikony.
- `package.json`, `tsconfig.json`, `vite.config.ts`, `.env.example`, `.gitignore` — build a konfigurace.

## Nastavení tajného klíče

Nikdy neukládejte API klíč přímo do kódu ani do gitu. Využívá se pouze proměnná prostředí:

```
GARMIN_PERSONAL_API_KEY=<váš Garmin Personal API klíč>
```

## Varianty nasazení

### 1. GitHub Pages (statický hosting) + GitHub Actions
1. Nahrajte repozitář na GitHub (doporučeno jako **Private** repozitář, protože `public/plan.json` obsahuje osobní tréninková data).
2. V **Settings → Secrets and variables → Actions** přidejte secret `GARMIN_PERSONAL_API_KEY`.
3. V **Actions** spusťte workflow **Sync Garmin Plan JSON** (dál poběží automaticky denně).
4. Buď nasaďte výstup `npm run build` (`dist/`), nebo zkopírujte `index.html` + obsah `public/` do kořene hostingu tak, aby aplikace našla `./plan.json` a PWA ikony.

### 2. Node/Express hosting (živá synchronizace přes tlačítko Synchronizovat)
Vyžaduje Node.js 22+ a nastavenou proměnnou `GARMIN_PERSONAL_API_KEY`:

```bash
npm install
npm run build
NODE_ENV=production npm start
```

## Atribuce

Data: Garmin Connect Personal API · Asistence: Google Gemini · Data nejsou používána k trénování vlastních AI modelů.
