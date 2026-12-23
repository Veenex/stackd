// api.js – Album-Lookup per Barcode (EAN) über MusicBrainz + Discogs.
// MusicBrainz ist kostenlos und braucht keinen Token; Discogs liefert mehr
// Vinyl-Details (Pressung, Farbe, Cover), benötigt aber einen Token.

import { SUPABASE_URL, SUPABASE_KEY } from './supabase.js';

const MB_BASE = 'https://musicbrainz.org/ws/2';
const CAA_BASE = 'https://coverartarchive.org';
const DISCOGS_BASE = 'https://api.discogs.com';

// Discogs läuft über unseren Supabase-Edge-Function-Proxy: der Token liegt
// serverseitig (Secret), niemand braucht mehr einen eigenen – auch Gäste nicht.
const DISCOGS_FN = `${SUPABASE_URL}/functions/v1/discogs`;
async function discogsProxy(action, params = {}) {
  const usp = new URLSearchParams({ action });
  for (const [k, v] of Object.entries(params)) {
    if (v != null && v !== '') usp.set(k, String(v));
  }
  const res = await fetch(`${DISCOGS_FN}?${usp.toString()}`, {
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, Accept: 'application/json' },
  });
  if (!res.ok) { const err = new Error('Discogs-Proxy HTTP ' + res.status); err.status = res.status; throw err; }
  return res.json();
}

// Vorübergehender Fehler (Rate-Limit/Server/Netz) – NICHT als „keine Daten" behandeln.
export function isTransientError(e) {
  const s = e && e.status;
  if (s === 429 || s === 408 || (s >= 500 && s < 600)) return true;
  return /Failed to fetch|NetworkError|HTTP (429|5\d\d)/i.test(String(e && e.message || ''));
}

// iTunes/Apple läuft über denselben Server-Proxy (iTunes sendet KEINE CORS-Header,
// direkter Browser-Aufruf wird sonst blockiert). kind = 'search' | 'lookup'.
async function itunesProxy(kind, params = {}) {
  const usp = new URLSearchParams({ action: 'itunes', kind });
  for (const [k, v] of Object.entries(params)) {
    if (v != null && v !== '') usp.set(k, String(v));
  }
  const res = await fetch(`${DISCOGS_FN}?${usp.toString()}`, {
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error('iTunes-Proxy HTTP ' + res.status);
  return res.json();
}

// Normalisiertes Ergebnisobjekt
function normalize(partial) {
  return {
    artist: '',
    title: '',
    year: '',
    label: '',
    format: '',
    barcode: '',
    coverUrl: '',
    genre: '',
    source: '',
    sourceId: '',
    ...partial,
  };
}

// Primäres Genre aus einem Discogs-Treffer (genre[] bzw. style[]).
function pickGenre(hit) {
  const g = hit.genre || hit.genres;
  if (Array.isArray(g) && g.length) return g[0];
  if (typeof g === 'string' && g) return g;
  const s = hit.style || hit.styles;
  if (Array.isArray(s) && s.length) return s[0];
  return '';
}

// ---------- Discogs (über Proxy) ----------
async function lookupDiscogs(barcode) {
  const data = await discogsProxy('search', { barcode });
  const hit = (data.results || [])[0];
  if (!hit) return null;

  // hit.title ist üblicherweise "Künstler - Titel"
  let artist = '';
  let title = hit.title || '';
  const dash = title.indexOf(' - ');
  if (dash !== -1) {
    artist = title.slice(0, dash).trim();
    title = title.slice(dash + 3).trim();
  }
  return normalize({
    artist,
    title,
    year: hit.year || '',
    label: Array.isArray(hit.label) ? hit.label[0] : (hit.label || ''),
    format: Array.isArray(hit.format) ? hit.format.join(', ') : (hit.format || ''),
    barcode,
    coverUrl: hit.cover_image || hit.thumb || '',
    genre: pickGenre(hit),
    source: 'discogs',
    sourceId: String(hit.id || ''),
    masterId: hit.master_id || 0,
  });
}

// ---------- MusicBrainz ----------
async function lookupMusicBrainz(barcode) {
  const url = `${MB_BASE}/release?query=barcode:${encodeURIComponent(barcode)}&fmt=json&limit=5`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error('MusicBrainz HTTP ' + res.status);
  const data = await res.json();
  const rel = (data.releases || [])[0];
  if (!rel) return null;

  const artist = (rel['artist-credit'] || [])
    .map((c) => c.name + (c.joinphrase || ''))
    .join('') || (rel['artist-credit']?.[0]?.artist?.name || '');

  const labelInfo = (rel['label-info'] || [])[0];
  const label = labelInfo?.label?.name || '';

  let format = '';
  const media = rel.media || [];
  if (media.length) {
    format = media.map((m) => m.format).filter(Boolean).join(', ');
  }

  const result = normalize({
    artist: artist.trim(),
    title: rel.title || '',
    year: (rel.date || '').slice(0, 4),
    label,
    format,
    barcode,
    source: 'musicbrainz',
    sourceId: rel.id || '',
  });

  // Cover Art Archive (kann fehlen -> ignorieren)
  if (rel.id) {
    result.coverUrl = `${CAA_BASE}/release/${rel.id}/front-500`;
  }
  return result;
}

// Barcode-Varianten erzeugen: UPC-A (12) <-> EAN-13 (13, führende Null) usw.
// Verschiedene Datenbanken speichern denselben Code mal mit, mal ohne Null.
function barcodeVariants(barcode) {
  const c = String(barcode).replace(/\D/g, '');
  const set = new Set();
  if (!c) return [];
  set.add(c);
  if (c.length === 12) set.add('0' + c);                 // UPC-A -> EAN-13
  if (c.length === 13 && c.startsWith('0')) set.add(c.slice(1)); // EAN-13 -> UPC-A
  return [...set];
}

// Kombinierte Suche: erst Discogs (falls Token, beste Vinyl-Abdeckung),
// sonst/zusätzlich MusicBrainz. Probiert mehrere Barcode-Varianten durch.
export async function lookupBarcode(barcode) {
  const variants = barcodeVariants(barcode);
  if (!variants.length) return null;
  let lastError = null;

  // 1. Discogs zuerst – beste Vinyl-Abdeckung. Mit Token (höheres Limit)
  //    und auch ohne Token (anonyme Barcode-Suche).
  for (const code of variants) {
    try {
      const result = await lookupDiscogs(code);
      if (result) {
        if (!result.coverUrl) {
          const mb = await safe(() => lookupMusicBrainzAny(variants));
          if (mb?.coverUrl) result.coverUrl = mb.coverUrl;
        }
        return result;
      }
    } catch (err) {
      lastError = err;
    }
  }

  // 2. MusicBrainz als Fallback.
  for (const code of variants) {
    try {
      const result = await lookupMusicBrainz(code);
      if (result) return result;
    } catch (err) {
      lastError = err;
    }
  }

  if (lastError) throw lastError;
  return null; // nichts gefunden
}

async function lookupMusicBrainzAny(variants) {
  for (const code of variants) {
    const r = await safe(() => lookupMusicBrainz(code));
    if (r) return r;
  }
  return null;
}

function normalizeDiscogsHit(hit) {
  let artist = '';
  let title = hit.title || '';
  const dash = title.indexOf(' - ');
  if (dash !== -1) {
    artist = title.slice(0, dash).trim();
    title = title.slice(dash + 3).trim();
  }
  return normalize({
    artist,
    title,
    year: hit.year || '',
    label: Array.isArray(hit.label) ? hit.label[0] : (hit.label || ''),
    format: Array.isArray(hit.format) ? hit.format.join(', ') : (hit.format || ''),
    barcode: Array.isArray(hit.barcode) ? hit.barcode[0] : '',
    coverUrl: hit.cover_image || hit.thumb || '',
    genre: pickGenre(hit),
    source: 'discogs',
    sourceId: String(hit.id || ''),
    masterId: hit.master_id || 0,
  });
}

// Öffentliche Discogs-Sammlung eines Nutzers laden (paginiert) → normalisierte Items.
export async function fetchDiscogsCollection(username) {
  const out = [];
  let page = 1, pages = 1;
  do {
    const data = await discogsProxy('collection', { username, per_page: 100, page });
    pages = data.pagination?.pages || 1;
    for (const r of (data.releases || [])) {
      const bi = r.basic_information || {};
      const artist = ((bi.artists || [])[0]?.name || '').replace(/\s*\(\d+\)$/, '').trim();
      out.push(normalize({
        artist,
        title: bi.title || '',
        year: bi.year ? String(bi.year) : '',
        label: ((bi.labels || [])[0]?.name) || '',
        format: (bi.formats || []).map((f) => f.name).filter(Boolean).join(', '),
        coverUrl: bi.cover_image || bi.thumb || '',
        genre: (bi.genres || [])[0] || '',
        source: 'discogs',
        sourceId: String(r.id || ''),
        masterId: bi.master_id || 0,
        rating: Number(r.rating) || 0,
      }));
    }
    page++;
  } while (page <= pages && page <= 20);
  return out;
}

// Genre eines Albums nachladen (Backfill bestehender Sammlungseinträge).
export async function fetchGenre(item) {
  if (!item || item.source !== 'discogs' || !item.sourceId) return '';
  try {
    const d = await discogsProxy('release', { id: item.sourceId });
    return pickGenre(d);
  } catch { return ''; }
}

// Flexible Discogs-Suche (q / artist / genre / style / year). Normalisierte Treffer.
export async function discogsSearch(params = {}) {
  const proxyParams = { per_page: params.per_page || 30 };
  ['q', 'artist', 'genre', 'style', 'year', 'sort', 'sort_order', 'page'].forEach((k) => {
    if (params[k]) proxyParams[k] = params[k];
  });
  const data = await discogsProxy('search', proxyParams);
  return (data.results || []).map(normalizeDiscogsHit);
}

// Freitext-Suche (Künstler/Album).
export async function searchByText(query) {
  const q = String(query).trim();
  if (!q) return [];
  return discogsSearch({ q });
}

// Hochauflösendes Cover über die iTunes/Apple-Datenbank (kein Key, CORS ok).
// Liefert eine 600px-Cover-URL oder null.
// Sauberes iTunes-Cover – aber NUR, wenn es wirklich zum gesuchten Album passt
// (Interpret + Titel). Sonst null, damit das korrekte Discogs-Cover erhalten bleibt.
// Vorher wurde blind der erste Treffer genommen → viele falsche Cover (Tribute/falsches Album).
export async function fetchCoverArt(artist, title) {
  const term = `${artist || ''} ${title || ''}`.trim();
  const wantT = normTitle(title), wantA = normTitle(artist);
  if (!term || !wantT) return null;
  try {
    const d = await itunesProxy('search', { entity: 'album', limit: 10, term });
    for (const a of (d.results || [])) {
      if (!a.artworkUrl100) continue;
      const cn = normTitle(a.collectionName), an = normTitle(a.artistName);
      const titleOk = cn === wantT || (cn && (cn.includes(wantT) || wantT.includes(cn)) && Math.abs(cn.length - wantT.length) <= 8);
      const artistOk = !wantA || an === wantA || an.includes(wantA) || wantA.includes(an);
      if (titleOk && artistOk) return a.artworkUrl100.replace('100x100bb', '600x600bb');
    }
  } catch { /* ignorieren */ }
  return null;
}

// Das echte Cover der Discogs-Pressung (das Album, das der Nutzer ausgewählt hat).
// Garantiert passend; wirft bei vorübergehenden Fehlern (429) weiter.
export async function fetchReleaseCover(item) {
  if (!item || item.source !== 'discogs' || !item.sourceId) return null;
  const d = await discogsProxy('release', { id: item.sourceId });
  const imgs = (d && d.images) || [];
  const primary = imgs.find((i) => i.type === 'primary') || imgs[0];
  return (primary && (primary.uri || primary.resource_url)) || null;
}

// Mehrere Cover-Kandidaten für ein konkretes Album (zum Auswählen).
// Quellen: Discogs-Bilder der Pressung + iTunes-Editionen + andere Discogs-Pressungen.
export async function fetchCoverCandidates(item) {
  const seen = new Set();
  const urls = [];
  const add = (u) => { if (u && !seen.has(u)) { seen.add(u); urls.push(u); } };

  const term = `${item.artist || ''} ${item.title || ''}`.trim();

  // 1. iTunes/Apple: offizielle Cover-Grafiken in hoher Auflösung (saubere Artworks, keine Fotos)
  if (term) {
    try {
      const d = await itunesProxy('search', { entity: 'album', limit: 12, term });
      (d.results || []).forEach((a) => { if (a.artworkUrl100) add(a.artworkUrl100.replace('100x100bb', '600x600bb')); });
    } catch { /* ignorieren */ }
  }

  // 2. Discogs: Bilder genau dieser Pressung (können auch Fotos sein)
  if (item.source === 'discogs' && item.sourceId) {
    try {
      const d = await discogsProxy('release', { id: item.sourceId });
      (d.images || []).forEach((img) => add(img.uri || img.resource_url));
    } catch { /* ignorieren */ }
  }

  // 3. Discogs: weitere Pressungen desselben Albums
  if (term) {
    try {
      const more = await discogsSearch({ q: term });
      more.forEach((m) => add(m.coverUrl));
    } catch { /* ignorieren */ }
  }

  return urls.slice(0, 24);
}

async function safe(fn) {
  try {
    return await fn();
  } catch {
    return null;
  }
}

function msToTime(ms) {
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

// Tracklist zu einem gespeicherten Eintrag holen (Discogs- oder MusicBrainz-Quelle).
// Liefert [{position, title, duration}] oder null.
// ---------- Vinyl-Farben ----------
// Bekannte Farbbegriffe (wie Discogs sie schreibt) -> Anzeigename + CSS-Farbe.
// Reihenfolge: längere/spezifische Begriffe zuerst, damit z. B. "Light Blue"
// vor "Blue" greift.
const VINYL_COLOR_MAP = [
  ['coke bottle', { name: 'Coke Bottle Clear', css: '#3f8f6b' }],
  ['light blue', { name: 'Hellblau', css: '#7cc4f0' }],
  ['baby blue', { name: 'Babyblau', css: '#9bd0f0' }],
  ['light green', { name: 'Hellgrün', css: '#86d98a' }],
  ['sea blue', { name: 'Meerblau', css: '#2f8fb3' }],
  ['transparent', { name: 'Transparent', css: '#dbe6ee' }],
  ['translucent', { name: 'Transluzent', css: '#dbe6ee' }],
  ['turquoise', { name: 'Türkis', css: '#19c2b4' }],
  ['magenta', { name: 'Magenta', css: '#d6249f' }],
  ['burgundy', { name: 'Bordeaux', css: '#7b1f2b' }],
  ['maroon', { name: 'Bordeaux', css: '#7b1f2b' }],
  ['crystal', { name: 'Kristallklar', css: '#dbe6ee' }],
  ['natural', { name: 'Natur', css: '#e7dcc2' }],
  ['cream', { name: 'Creme', css: '#f1e6c4' }],
  ['ivory', { name: 'Elfenbein', css: '#f3ecd8' }],
  ['bone', { name: 'Beinweiß', css: '#f0ead6' }],
  ['silver', { name: 'Silber', css: '#c4c7cc' }],
  ['gold', { name: 'Gold', css: '#d4af37' }],
  ['bronze', { name: 'Bronze', css: '#b08d57' }],
  ['copper', { name: 'Kupfer', css: '#b87333' }],
  ['clear', { name: 'Klar', css: '#dbe6ee' }],
  ['white', { name: 'Weiß', css: '#eef0f2' }],
  ['black', { name: 'Schwarz', css: '#1a1a1a' }],
  ['orange', { name: 'Orange', css: '#f5821f' }],
  ['yellow', { name: 'Gelb', css: '#f5c518' }],
  ['purple', { name: 'Lila', css: '#8b5cf6' }],
  ['violet', { name: 'Violett', css: '#8b5cf6' }],
  ['pink', { name: 'Pink', css: '#ec4899' }],
  ['brown', { name: 'Braun', css: '#8b5e34' }],
  ['green', { name: 'Grün', css: '#22a447' }],
  ['blue', { name: 'Blau', css: '#2f6bff' }],
  ['grey', { name: 'Grau', css: '#9aa0a6' }],
  ['gray', { name: 'Grau', css: '#9aa0a6' }],
  ['red', { name: 'Rot', css: '#e23b3b' }],
];
const VINYL_EFFECTS = ['splatter', 'marbled', 'marble', 'swirl', 'galaxy', 'haze', 'smoke', 'glitter'];

// Findet die Vinyl-Farbe in einem Discogs-Format-Text (z. B.
// "LP, Album, Limited Edition, Pink" oder "Translucent Red Splatter").
const NEUTRAL_COLORS = new Set(['Schwarz', 'Weiß', 'Klar', 'Transparent', 'Transluzent', 'Kristallklar']);
function parseVinylColor(text) {
  if (!text) return null;
  const t = String(text).toLowerCase();
  const effect = VINYL_EFFECTS.find((e) => t.includes(e)) || '';
  const hits = [];
  for (const [key, val] of VINYL_COLOR_MAP) if (t.includes(key)) hits.push(val);
  if (!hits.length) return null;
  // Auffällige Farbe bevorzugen (z. B. „Red & Black Splatter" -> Rot statt Schwarz)
  const lead = hits.find((h) => !NEUTRAL_COLORS.has(h.name)) || hits[0];
  return { ...lead, effect };
}

// Liefert die farbigen Vinyl-Varianten, die es für ein Album gibt.
// Die Farbe steht bei Discogs im Feld formats[].text der einzelnen Pressung
// (z. B. "Pink", "Splattered Clear"), nicht in der Versions-Übersicht – daher
// werden die Releases einzeln geladen. Gibt eine Liste {name, css, effect}
// eindeutiger Farben zurück (max. 8); die Farbe der geöffneten Pressung steht
// vorne. Anonym (ohne Token) gibt Discogs keine farbigen Details her -> [].
export async function fetchVinylColors(item) {
  if (!item || item.source !== 'discogs' || !item.masterId) return [];

  // 1) Vinyl-Pressungen des Masters holen (über Proxy)
  let ids = [];
  try {
    const d = await discogsProxy('versions', { id: item.masterId, per_page: 100 });
    ids = (d.versions || [])
      .filter((v) => (v.major_formats || []).some((f) => /vinyl/i.test(f)))
      .map((v) => String(v.id))
      .filter(Boolean);
  } catch { /* ignorieren */ }

  // Geöffnete Pressung zuerst, danach die übrigen (max. 14 Anfragen)
  ids = [...new Set([String(item.sourceId || ''), ...ids].filter(Boolean))].slice(0, 14);
  if (!ids.length) return [];

  // 2) Pro Pressung die Farbe aus formats[].text lesen
  const byId = {};
  await Promise.all(ids.map(async (id) => {
    try {
      const rd = await discogsProxy('release', { id });
      for (const f of (rd.formats || [])) {
        if (f.name && !/vinyl/i.test(f.name)) continue; // nur Vinyl
        const c = parseVinylColor(f.text || '');
        if (c) { byId[id] = c; break; }
      }
    } catch { /* ignorieren */ }
  }));

  // 3) In der Reihenfolge der ids eindeutige Farben sammeln
  const found = new Map();
  ids.forEach((id) => {
    const c = byId[id];
    if (c && !found.has(c.name)) found.set(c.name, c);
  });
  return [...found.values()].slice(0, 8);
}

// Alle VINYL-Pressungen eines Albums auflisten – für „Pressung wählen".
// Holt alle Seiten (bis 3) und filtert auf Vinyl, damit auch spätere
// (z. B. farbige Jubiläums-)Pressungen dabei sind. Wirft bei vorübergehenden
// Fehlern weiter (Aufrufer behandelt 429 gesondert).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function fetchPressings(item) {
  if (!item || item.source !== 'discogs' || !item.masterId) return [];
  // Erste Seite mit einem sanften Wiederholversuch bei Limit (429)
  let first;
  for (let tries = 0; ; tries++) {
    try { first = await discogsProxy('versions', { id: item.masterId, per_page: 100 }); break; }
    catch (e) { if (isTransientError(e) && tries < 2) { await sleep(2500); continue; } throw e; }
  }
  let versions = first.versions || [];
  const pages = Math.min((first.pagination && first.pagination.pages) || 1, 3);
  for (let p = 2; p <= pages; p++) {
    try { const d = await discogsProxy('versions', { id: item.masterId, per_page: 100, page: p }); versions = versions.concat(d.versions || []); }
    catch { /* eine fehlende Seite ist ok */ }
  }
  const isVinyl = (v) => (v.major_formats || []).some((f) => /vinyl/i.test(f));
  return versions
    .filter((v) => v.id && isVinyl(v))
    .map((v) => ({
      id: String(v.id),
      title: v.title || '',
      format: v.format || 'Vinyl', // z. B. "LP, Album, Limited Edition, Reissue"
      year: String(v.released || v.year || '').slice(0, 4),
      country: v.country || '',
      catno: (v.catno || '').split(',')[0].trim(),
      thumb: v.thumb || '',
    }));
}

// Details EINER Pressung für die Anreicherung der Liste (ein release-Aufruf):
// echte Vinyl-Farbe, Farb-Text, Gewicht (z. B. 180g) und ggf. Auflagenhöhe.
export async function fetchPressingDetail(id) {
  if (!id) return null;
  const d = await discogsProxy('release', { id });
  let color = null, colorText = '', weight = '';
  for (const f of (d.formats || [])) {
    if (f.name && !/vinyl/i.test(f.name)) continue; // nur Vinyl-Formate
    const text = f.text || '';
    const c = parseVinylColor(text);
    if (c && !color) { color = c; colorText = text.trim(); }
    const w = (text + ' ' + (f.descriptions || []).join(' ')).match(/(\d{2,3})\s*(?:g\b|gram)/i);
    if (w && !weight) weight = w[1] + 'g';
  }
  // Auflagenhöhe: „Limited to 2000", „2000 copies", „/2000" aus Notes/Text
  let limitedTo = null;
  const hay = (d.notes || '') + ' ' + (d.formats || []).map((f) => f.text || '').join(' ');
  const m = hay.match(/(?:limited to|edition of|out of|only)\s*([\d.,]{3,7})/i)
    || hay.match(/([\d.,]{3,7})\s*(?:copies|stück|exemplare|pressed|hand-numbered|numbered)/i);
  if (m) { const n = parseInt(m[1].replace(/[.,]/g, ''), 10); if (n >= 50 && n <= 100000) limitedTo = n; }
  return { color, colorText, weight, limitedTo };
}

// Medien + Preis einer konkreten Pressung (ein release-Aufruf):
// echtes Cover, alle Community-Fotos (Kandidaten für das Platten-Foto) und Preis.
export async function fetchReleaseMedia(id) {
  if (!id) return null;
  const d = await discogsProxy('release', { id }); // Transient-Fehler propagiert
  const imgs = (d.images || []);
  const primary = imgs.find((i) => i.type === 'primary') || imgs[0] || null;
  const coverUrl = primary ? (primary.uri || primary.resource_url || '') : '';
  const photos = imgs
    .filter((i) => i !== primary)
    .map((i) => i.uri || i.resource_url || '')
    .filter(Boolean);
  const price = (typeof d.lowest_price === 'number' && d.lowest_price > 0)
    ? { min: Math.round(d.lowest_price), max: Math.round(d.lowest_price * 1.6), currency: 'EUR', source: 'lowest' }
    : null;
  const formatText = (d.formats || [])
    .map((f) => [f.qty && f.qty !== '1' ? f.qty + '×' : '', f.name, ...(f.descriptions || [])].filter(Boolean).join(' '))
    .filter(Boolean).join(' · ');
  // Vinyl-Farbe dieser Pressung aus formats[].text (z. B. „Red With Black Splatter")
  let color = null;
  for (const f of (d.formats || [])) {
    if (f.name && !/vinyl/i.test(f.name)) continue;
    const c = parseVinylColor(f.text || '');
    if (c) { color = c; break; }
  }
  return {
    coverUrl, photos, price, color,
    country: d.country || '', year: String(d.year || '').slice(0, 4),
    catno: (d.labels && d.labels[0] && d.labels[0].catno) || '',
    label: (d.labels && d.labels[0] && d.labels[0].name) || '',
    formatText,
  };
}

// Marktwert-Bereich (min–max) eines Discogs-Releases.
// Quelle 1: Preisvorschläge pro Zustand (Poor … Mint). Quelle 2 (Fallback):
// aktueller niedrigster Marktpreis (lowest_price) mit grober Spanne.
// Marktwert einer Platte. Nur EIN Discogs-Aufruf (release → lowest_price): schont
// das Rate-Limit beim Massen-Laden der Sammlung. Wirft bei vorübergehenden Fehlern
// (429/Server/Netz) weiter, damit der Aufrufer sie NICHT als „keine Daten" cacht und
// später erneut versucht. Gibt null nur bei echten „keine Preisdaten" zurück.
export async function fetchPriceRange(item) {
  if (!item || item.source !== 'discogs' || !item.sourceId) return null;
  const r = await discogsProxy('release', { id: item.sourceId }); // Transient-Fehler propagiert
  if (r && typeof r.lowest_price === 'number' && r.lowest_price > 0) {
    return { min: Math.round(r.lowest_price), max: Math.round(r.lowest_price * 1.6), currency: 'EUR', source: 'lowest' };
  }
  return null;
}

// Release-Infos + Tracklist in einem Discogs-Aufruf (für die Album-Infos).
export async function fetchReleaseInfo(item) {
  if (!item || item.source !== 'discogs' || !item.sourceId) return null;
  try {
    const d = await discogsProxy('release', { id: item.sourceId });
    const tracklist = (d.tracklist || [])
      .filter((t) => !t.type_ || t.type_ === 'track')
      .map((t) => ({ position: t.position || '', title: t.title || '', duration: t.duration || '' }));
    const labels = (d.labels || []).map((l) => ({ name: l.name, catno: l.catno || '' })).filter((l) => l.name);
    const formats = (d.formats || []).map((f) =>
      [f.qty && f.qty !== '1' ? f.qty + '×' : '', f.name, ...(f.descriptions || [])].filter(Boolean).join(' ')
    ).filter(Boolean);
    return {
      tracklist,
      genres: d.genres || [], styles: d.styles || [],
      country: d.country || '', year: d.year || '',
      labels, formats, notes: d.notes || '',
    };
  } catch { return null; }
}

// Fallback-Tracklist über Apple/iTunes (wenn Discogs nur wenige/keine Tracks hat).
// Titel/Interpret tolerant normalisieren: Klammer-Zusätze, „feat.", „- 2016 Remaster",
// „(Live)" etc. entfernen, Rest klein + nur Buchstaben/Ziffern. So matchen Discogs- und
// iTunes-Schreibweisen zuverlässiger.
export function normTitle(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\b(feat|ft)\.?\s.*$/i, ' ')
    .replace(/\s-\s.*\b(remaster|remastered|live|mono|stereo|single|radio|edit|version|mix|deluxe|remix|acoustic|demo|anniversary|reissue)\b.*$/i, ' ')
    .replace(/[^a-z0-9]/g, '');
}

// Bewertet, wie gut ein iTunes-Song-Treffer zu gewünschtem Interpret+Titel passt.
// Höher = besser; -1 = Titel passt gar nicht (dann NICHT nehmen → lieber keine Probe).
function scoreSongMatch(cand, wantArtist, wantTitle) {
  const ct = normTitle(cand.trackName), ca = normTitle(cand.artistName);
  const wt = normTitle(wantTitle), wa = normTitle(wantArtist);
  if (!ct || !wt) return -1;
  let s;
  if (ct === wt) s = 100;
  else if (ct.startsWith(wt) || wt.startsWith(ct)) s = 60;
  else if (ct.includes(wt) || wt.includes(ct)) s = 30;
  else return -1;
  if (wa) { if (ca === wa) s += 40; else if (ca.includes(wa) || wa.includes(ca)) s += 20; }
  if (cand.previewUrl) s += 10;
  const raw = (cand.trackName || '').toLowerCase();
  const wantRaw = (wantTitle || '').toLowerCase();
  // Live/Remix/Cover abwerten, außer der gewünschte Titel meint das ausdrücklich
  if (/\b(live|remix|karaoke|tribute|cover|instrumental)\b/.test(raw) && !/\b(live|remix|instrumental)\b/.test(wantRaw)) s -= 25;
  return s;
}

export async function fetchItunesTracklist(artist, title) {
  const term = `${artist || ''} ${title || ''}`.trim();
  if (!term) return null;
  const wt = normTitle(title), wa = normTitle(artist);
  const artistOk = (an) => !wa || an === wa || an.includes(wa) || wa.includes(an);
  try {
    let collectionId = null, best = -1;
    // 1) Album-Suche: bestes Album mit PASSENDEM Interpret (filtert Tribute-/Cover-Alben raus).
    const ad = await itunesProxy('search', { entity: 'album', limit: 5, term });
    for (const a of (ad.results || [])) {
      if (!a.collectionId) continue;
      const cn = normTitle(a.collectionName), an = normTitle(a.artistName);
      if (!artistOk(an)) continue;
      let s = 0;
      // Ohne Bezug zum gesuchten Albumtitel NICHT nehmen: sonst gewinnt allein wegen des
      // Interpreten irgendein anderes Album (z. B. „Green Day – Stray Heart - Single" für „Dookie").
      if (cn && cn === wt) s += 100;
      else if (wt && cn && (cn.includes(wt) || wt.includes(cn))) s += 50;
      else continue;
      if (an === wa) s += 40;
      if (s > best) { best = s; collectionId = a.collectionId; }
    }
    // 2) Fallback: Album-ID aus dem best passenden SONG-Treffer ableiten – zuverlässiger,
    //    wenn die Album-Suche mehrdeutig ist (z. B. Albumtitel = Songtitel wie „Revolution Radio").
    if (!collectionId) {
      const ss = await itunesProxy('search', { entity: 'song', limit: 15, term });
      let bs = 0;
      for (const c of (ss.results || [])) {
        // Interpret MUSS passen: sonst liefert ein gleichnamiger Song fremder Leute
        // („Nevermind" von Dennis Lloyd) die Album-ID.
        if (!c.collectionId || !artistOk(normTitle(c.artistName))) continue;
        const s = scoreSongMatch(c, artist, title);
        if (s > bs) { bs = s; collectionId = c.collectionId; }
      }
    }
    // 3) Fallback: Apples Album-Suche findet manche Klassiker gar nicht („Green Day Dookie"
    //    liefert nur Tribute-Alben). Dann die Top-Songs des INTERPRETEN holen und das Album
    //    über den Albumnamen (collectionName) der Songs erkennen.
    if (!collectionId && wa && wt) {
      const as = await itunesProxy('search', { entity: 'song', limit: 50, term: String(artist || '').trim() });
      let bs = -1;
      for (const c of (as.results || [])) {
        if (!c.collectionId || !artistOk(normTitle(c.artistName))) continue;
        const cn = normTitle(c.collectionName);
        if (!cn) continue;
        let s = -1;
        if (cn === wt) s = 100; else if (cn.includes(wt) || wt.includes(cn)) s = 50;
        if (s > bs) { bs = s; collectionId = c.collectionId; }
      }
    }
    if (!collectionId) return null;
    const sd = await itunesProxy('lookup', { id: collectionId, entity: 'song', limit: 200 });
    const tracks = (sd.results || [])
      .filter((x) => x.wrapperType === 'track' && x.kind === 'song')
      .sort((x, y) => ((x.discNumber || 1) - (y.discNumber || 1)) || ((x.trackNumber || 0) - (y.trackNumber || 0)))
      .map((x) => ({ position: String(x.trackNumber || ''), title: x.trackName || '', duration: x.trackTimeMillis ? msToTime(x.trackTimeMillis) : '', preview: x.previewUrl || '' }));
    return tracks.length ? tracks : null;
  } catch { return null; }
}

// Songs im iTunes-Katalog suchen (für Lieblingssong-Auswahl). Gibt {title,artist,album,preview}[] zurück.
export async function fetchItunesSongs(query, limit = 25) {
  const q = String(query || '').trim();
  if (!q) return [];
  try {
    const d = await itunesProxy('search', { entity: 'song', limit, term: q });
    return (d.results || [])
      .filter((x) => x.kind === 'song' || x.wrapperType === 'track')
      .map((x) => ({ title: x.trackName || '', artist: x.artistName || '', album: x.collectionName || '', preview: x.previewUrl || '' }));
  } catch { return []; }
}

// 30s-Hörprobe für einen einzelnen Song. Holt mehrere Treffer und nimmt den best
// passenden (Titel+Interpret), statt blind den ersten → verhindert falsche Versionen.
// Passt gar kein Titel, wird '' zurückgegeben (keine falsche Probe).
export async function fetchSongPreview(artist, title) {
  const term = `${artist || ''} ${title || ''}`.trim();
  if (!term) return '';
  try {
    const d = await itunesProxy('search', { entity: 'song', limit: 15, term });
    const cands = (d.results || []).filter((x) => (x.kind === 'song' || x.wrapperType === 'track') && x.previewUrl);
    let best = null, bestScore = 0;
    for (const c of cands) { const s = scoreSongMatch(c, artist, title); if (s > bestScore) { bestScore = s; best = c; } }
    return best ? best.previewUrl : '';
  } catch { return ''; }
}

export async function fetchTracklist(item) {
  if (!item || !item.sourceId) return null;

  if (item.source === 'discogs') {
    try {
      const d = await discogsProxy('release', { id: item.sourceId });
      const list = (d.tracklist || [])
        .filter((t) => !t.type_ || t.type_ === 'track')
        .map((t) => ({ position: t.position || '', title: t.title || '', duration: t.duration || '' }));
      if (list.length) return list;
    } catch { /* ignorieren */ }
  }

  if (item.source === 'musicbrainz') {
    try {
      const res = await fetch(
        `${MB_BASE}/release/${encodeURIComponent(item.sourceId)}?inc=recordings&fmt=json`,
        { headers: { Accept: 'application/json' } });
      if (res.ok) {
        const d = await res.json();
        const tracks = [];
        (d.media || []).forEach((m) =>
          (m.tracks || []).forEach((t) =>
            tracks.push({ position: t.number || '', title: t.title || '', duration: t.length ? msToTime(t.length) : '' })));
        if (tracks.length) return tracks;
      }
    } catch { /* ignorieren */ }
  }

  return null;
}
