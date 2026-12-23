'use strict';
{
/* ---------- utilidades ---------- */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const fmt = s => { if (!isFinite(s) || s < 0) s = 0; s = Math.round(s); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const hash = s => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h); };
const norm = s => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/\s-\s.*$/, ' ').replace(/\b(feat|ft)\b.*$/, ' ')
  .replace(/[^a-z0-9ñ]+/g, ' ').trim();
let toastT;
function toast(msg, ms = 2400) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); if (ms) toastT = setTimeout(() => t.hidden = true, ms); }

/* ---------- base de datos (IndexedDB) ---------- */
const DB = (() => {
  let p;
  const open = () => p || (p = new Promise((res, rej) => {
    const r = indexedDB.open('mimusica', 3);
    r.onupgradeneeded = () => { const d = r.result;
      const has = n => d.objectStoreNames.contains(n);
      if (!has('songs')) d.createObjectStore('songs', { keyPath: 'id' }); if (!has('files')) d.createObjectStore('files');
      if (!has('playlists')) d.createObjectStore('playlists', { keyPath: 'id' });
      if (!has('pending')) d.createObjectStore('pending', { keyPath: 'id' });   // datos de un respaldo ligero esperando su canción
      if (!has('listens')) d.createObjectStore('listens', { keyPath: 'k' }); };  // historial de lo que escuchas (para tu resumen anual)   // datos de un respaldo ligero esperando su canción
    r.onsuccess = () => { const d = r.result;
      d.onclose = () => { if (p === mine) p = null; };            // iOS a veces corta la conexión tras un rato en segundo plano
      d.onversionchange = () => { d.close(); if (p === mine) p = null; };
      res(d); };
    r.onerror = () => { p = null; rej(r.error); };
    r.onblocked = () => setTimeout(() => { p = null; rej(new Error('blocked')); }, 4000);
  }));
  let mine;
  const once = async (store, mode, fn) => { const d = await (mine = open()); return new Promise((res, rej) => {
    let t; try { t = d.transaction(store, mode); } catch (e) { return rej(e); }   // conexión cerrada
    const tm = setTimeout(() => { try { t.abort(); } catch {} rej(new Error('timeout')); }, 10000);   // nunca quedarse esperando
    const req = fn(t.objectStore(store)); let out;
    if (req) req.onsuccess = () => out = req.result;
    t.oncomplete = () => { clearTimeout(tm); res(out); }; t.onerror = t.onabort = () => { clearTimeout(tm); rej(t.error || new Error('abort')); }; }); };
  const tx = async (store, mode, fn) => {
    try { return await once(store, mode, fn); }
    catch (e) { const old = p; p = null; try { (await old)?.close(); } catch {}   // reconecta y vuelve a intentar
      return once(store, mode, fn); } };
  return {
    all: s => tx(s, 'readonly', st => st.getAll()),
    get: (s, k) => tx(s, 'readonly', st => st.get(k)),
    put: (s, v, k) => tx(s, 'readwrite', st => k === undefined ? st.put(v) : st.put(v, k)),
    del: (s, k) => tx(s, 'readwrite', st => st.delete(k)),
  };
})();

/* ---------- lectura de etiquetas ID3 (MP3) ---------- */
const be32 = (b, i) => ((b[i] << 24) | (b[i+1] << 16) | (b[i+2] << 8) | b[i+3]) >>> 0;
const ss32 = (b, i) => (b[i] & 127) << 21 | (b[i+1] & 127) << 14 | (b[i+2] & 127) << 7 | (b[i+3] & 127);
function decodeText(d) {
  const enc = d[0], body = d.subarray(1);
  const name = enc === 1 ? (body[0] === 0xFE ? 'utf-16be' : 'utf-16le') : enc === 2 ? 'utf-16be' : enc === 3 ? 'utf-8' : 'latin1';
  return new TextDecoder(name).decode(body).replace(/^﻿/, '').replace(/\0+$/, '').split('\0')[0].trim();
}
function decodePic(d, v22) {
  const enc = d[0]; let i = 1, mime = 'image/jpeg';
  if (v22) { const f = String.fromCharCode(d[1], d[2], d[3]).toLowerCase(); if (f === 'png') mime = 'image/png'; i = 4; }
  else { let m = ''; while (i < d.length && d[i]) m += String.fromCharCode(d[i++]); i++; if (m.includes('/')) mime = m; else if (m.toLowerCase() === 'png') mime = 'image/png'; }
  i++; // tipo de imagen
  if (enc === 1 || enc === 2) { while (i + 1 < d.length && (d[i] || d[i+1])) i += 2; i += 2; } else { while (i < d.length && d[i]) i++; i++; }
  return i < d.length ? new Blob([d.slice(i)], { type: mime }) : null;
}
async function readTags(file) {
  const out = {};
  try {
    const h = new Uint8Array(await file.slice(0, 10).arrayBuffer());
    if (h[4] === 0x66 && h[5] === 0x74 && h[6] === 0x79 && h[7] === 0x70) return await readMP4(file);
    if (h[0] !== 73 || h[1] !== 68 || h[2] !== 51) return out;
    const ver = h[3], size = ss32(h, 6);
    const b = new Uint8Array(await file.slice(10, 10 + size).arrayBuffer());
    const v22 = ver === 2, hl = v22 ? 6 : 10, il = v22 ? 3 : 4;
    let p = 0;
    if (!v22 && h[5] & 0x40) p = ver === 4 ? ss32(b, 0) : be32(b, 0) + 4;
    const map = { TIT2: 'title', TT2: 'title', TPE1: 'artist', TP1: 'artist', TALB: 'album', TAL: 'album', TPE2: 'albumArtist', TP2: 'albumArtist', TRCK: 'track', TRK: 'track', TCON: 'genre', TCO: 'genre' };
    while (p + hl <= b.length) {
      const id = String.fromCharCode(...b.subarray(p, p + il));
      if (!/^[A-Z0-9]+$/.test(id)) break;
      const sz = v22 ? (b[p+3] << 16 | b[p+4] << 8 | b[p+5]) : ver === 4 ? ss32(b, p + 4) : be32(b, p + 4);
      if (!sz || p + hl + sz > b.length) break;
      const d = b.subarray(p + hl, p + hl + sz); p += hl + sz;
      if (map[id] && !out[map[id]]) out[map[id]] = decodeText(d);
      else if ((id === 'APIC' || id === 'PIC') && !out.cover) out.cover = decodePic(d, v22);
    }
  } catch (e) { /* etiquetas dañadas: se usa el nombre del archivo */ }
  return out;
}
// Etiquetas de archivos M4A / AAC (iTunes): nombre, artista, álbum y portada
async function readMP4(file) {
  const out = {}, rd = async (o, n) => new Uint8Array(await file.slice(o, o + n).arrayBuffer());
  let off = 0, moov = null;
  while (off + 8 <= file.size) {
    const h = await rd(off, 16); let sz = be32(h, 0), hs = 8;
    const t = String.fromCharCode(h[4], h[5], h[6], h[7]);
    if (sz === 1) { sz = be32(h, 8) * 4294967296 + be32(h, 12); hs = 16; } else if (sz === 0) sz = file.size - off;
    if (sz < 8) break;
    if (t === 'moov') { if (sz < 80e6) moov = await rd(off + hs, sz - hs); break; }
    off += sz;
  }
  if (!moov) return out;
  const kids = (b, st, en, f) => { let p = st; while (p + 8 <= en) { const sz = be32(b, p); if (sz < 8 || p + sz > en) break;
    f(String.fromCharCode(b[p+4], b[p+5], b[p+6], b[p+7]), p + 8, p + sz); p += sz; } };
  const find = (b, st, en, name) => { let r = null; kids(b, st, en, (t, a, z) => { if (!r && t === name) r = [a, z]; }); return r; };
  let r = find(moov, 0, moov.length, 'udta'); if (!r) return out;
  r = find(moov, r[0], r[1], 'meta'); if (!r) return out;
  r = find(moov, r[0] + 4, r[1], 'ilst'); if (!r) return out;
  const map = { '\u00a9gen': 'genre', '\u00a9nam': 'title', '\u00a9ART': 'artist', 'aART': 'artist2', '\u00a9alb': 'album' };
  kids(moov, r[0], r[1], (t, a, z) => {
    const d = find(moov, a, z, 'data'); if (!d) return;
    const type = be32(moov, d[0]) & 0xffffff, payload = moov.subarray(d[0] + 8, d[1]);
    if (map[t] && !out[map[t]]) out[map[t]] = new TextDecoder('utf-8').decode(payload).trim();
    else if (t === 'gnre' && payload.length >= 2 && !out.genre) out.genre = '(' + ((payload[0] << 8 | payload[1]) - 1) + ')';
    else if (t === 'trkn' && payload.length >= 4) out.track = String(payload[2] << 8 | payload[3]);
    else if (t === 'covr' && !out.cover) out.cover = new Blob([payload.slice()], { type: type === 14 ? 'image/png' : 'image/jpeg' });
  });
  if (!out.artist && out.artist2) out.artist = out.artist2; delete out.artist2;
  return out;
}
function fromFilename(name) {
  const base = name.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/_/g, ' ').replace(/^\d{1,3}\s*[-.)]\s*/, '').trim();
  const parts = base.split(/\s+[-–—]\s+/);
  return parts.length > 1 ? { artist: parts[0], title: parts.slice(1).join(' - ') } : { title: base, artist: '' };
}
const getDuration = blob => new Promise(res => {
  const a = new Audio(), u = URL.createObjectURL(blob); let done = false;
  const fin = v => { if (done) return; done = true; URL.revokeObjectURL(u); res(v); };
  a.preload = 'metadata'; a.onloadedmetadata = () => fin(isFinite(a.duration) ? a.duration : 0); a.onerror = () => fin(0);
  setTimeout(() => fin(0), 5000); a.src = u;
});

/* ---------- estado ---------- */
let songs = [], playlists = [], pending = [];
const byId = new Map();
const coverURL = new Map();
let view = { tab: 'songs' }, query = '', editMode = false;
const P = { queue: [], qi: -1, order: [], shuffle: false, repeat: 'off', url: null, label: '' };
const audio = $('#audio');

function artFor(s, cls = '') {
  if (s && s.cover) {
    if (!coverURL.has(s.id)) coverURL.set(s.id, URL.createObjectURL(s.cover));
    return `<span class="art ${cls}" style="background-image:url('${coverURL.get(s.id)}')"></span>`;
  }
  const [a, b] = warmAqua(s ? s.title + s.artist : 'x');
  return `<span class="art ${cls}" style="background:linear-gradient(135deg,${a},${b})"><svg><use href="#i-note"/></svg></span>`;
}
// Degradados aqua → tonos cálidos (cada nombre siempre recibe el mismo)
const GRADS = [['#0f8b8d', '#e8875a'], ['#127c95', '#f09a6b'], ['#14a39a', '#d97a55'], ['#0b6f7a', '#e6a15c'],
  ['#1a9aa8', '#ef8a78'], ['#0e8577', '#dba25e'], ['#106f8c', '#f0956a'], ['#139e8f', '#e38b6a']];
const warmAqua = key => GRADS[hash(key) % GRADS.length];
function setCoverURL(key, blob) { const u = coverURL.get(key); if (u) URL.revokeObjectURL(u); coverURL.delete(key); if (blob) coverURL.set(key, URL.createObjectURL(blob)); }
function plArt(pl, cls = '') {
  if (pl.cover) {
    if (!coverURL.has('pl' + pl.id)) coverURL.set('pl' + pl.id, URL.createObjectURL(pl.cover));
    return `<span class="art ${cls}" style="background-image:url('${coverURL.get('pl' + pl.id)}')"></span>`;
  }
  const seen = new Set(), withCover = [];
  for (const it of pl.items) { const s = it.songId && byId.get(it.songId);
    if (s && s.cover && !seen.has(s.album || s.id)) { seen.add(s.album || s.id); withCover.push(s); if (withCover.length === 4) break; } }
  if (withCover.length === 4) return `<span class="art grid ${cls}">${withCover.map(s => artFor(s).replace('class="art ', 'class="')).join('')}</span>`;
  const first = withCover[0] || byId.get(pl.items.find(x => x.songId && byId.has(x.songId))?.songId);
  return artFor(first || { title: pl.name, artist: '' }, cls);
}
// Elige una foto, la recorta cuadrada y la reduce para no ocupar espacio
let imgWait = null;
const imgPick = () => { const i = $('#imgPick'); i.value = ''; imgWait = imgPromise(); i.click(); };   // escucha antes de abrir el selector
const waitImage = () => imgWait || Promise.resolve(null);
const imgPromise = () => new Promise(res => { const i = $('#imgPick');
  i.oncancel = () => res(null);
  i.onchange = async () => { const f = i.files[0]; if (!f) return res(null);
    try { const img = await new Promise((ok, ko) => { const im = new Image(); im.onload = () => ok(im); im.onerror = ko; im.src = URL.createObjectURL(f); });
      const side = Math.min(img.naturalWidth, img.naturalHeight), N = Math.min(600, side), c = document.createElement('canvas'); c.width = c.height = N;
      c.getContext('2d').drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, N, N);
      URL.revokeObjectURL(img.src); c.toBlob(b => res(b), 'image/jpeg', 0.86);
    } catch { toast('No pude abrir esa imagen'); res(null); } }; });
const sameAlbum = s => s.album ? songs.filter(x => norm(x.album) === norm(s.album) && (!s.artist || !x.artist || norm(x.artist) === norm(s.artist))) : [s];
async function setSongCover(s, blob) {
  const group = sameAlbum(s); let targets = [s];
  if (blob && group.length > 1 && await confirmBox('¿Para todo el álbum?', `Usar esta portada en las ${group.length} canciones de «${s.album}».`, 'Sí, a todas')) targets = group;
  for (const x of targets) { x.cover = blob; setCoverURL(x.id, null); await DB.put('songs', x); }
  render(); if (targets.includes(cur())) updateNow(); toast(blob ? 'Portada lista' : 'Portada quitada');
}
/* álbumes y artistas: se arman solos con los datos de cada canción */
const firstArtist = t => ((t || '').split(/\s*(?:,|;|\bfeat\.?|\bft\.?|\bwith\b)\s*/i)[0] || '').trim() || 'Artista desconocido';
const mainArtist = s => firstArtist(s.artist);                 // artista de la canción
const albArtist = s => s.albumArtist || firstArtist(s.artist);  // artista del álbum ("Varios artistas" en recopilaciones)
const albumKey = s => norm(s.album) + '|' + norm(albArtist(s));
const byTrack = (a, b) => (a.track || 999) - (b.track || 999) || a.title.localeCompare(b.title, 'es');
function getAlbums() {
  const m = new Map();
  for (const x of songs) if (x.album) { const k = albumKey(x);
    if (!m.has(k)) m.set(k, { key: k, name: x.album, artist: albArtist(x), songs: [] }); m.get(k).songs.push(x); }
  const list = [...m.values()]; for (const a of list) { a.songs.sort(byTrack); a.cover = a.songs.find(x => x.cover); }
  return list.sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
}
function getArtists() {
  const m = new Map();
  for (const x of songs) { const n = mainArtist(x), k = norm(n) || n;
    if (!m.has(k)) m.set(k, { key: k, name: n, songs: [] }); m.get(k).songs.push(x); }
  const list = [...m.values()];
  for (const a of list) { a.cover = a.songs.find(x => x.cover); a.albums = new Set(a.songs.filter(x => x.album).map(x => norm(x.album))).size; }
  return list.sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
}
const albumCard = a => `<button class="alCard" data-al="${esc(a.key)}">${artFor(a.cover || { title: a.name, artist: a.artist })}<b>${esc(a.name)}</b><small>${esc(a.artist)}</small></button>`;
async function editAlbumSongs(list, fn) { for (const x of list) { fn(x); await DB.put('songs', x); } sortSongs(); render(); if (list.includes(cur())) updateNow(); }
async function createAlbum(preset = []) {
  const name = await askText('Crear álbum', 'Nombre del álbum', '', 'Siguiente'); if (!name) return;
  const guess = preset[0] ? mainArtist(preset[0]) : '';
  const artist = await askText('Artista del álbum', 'Déjalo vacío si cada canción tiene su propio artista.', guess, 'Siguiente'); if (artist === null && !guess) {}
  const ids = preset.length ? preset.map(x => x.id) : await pickSongs('Canciones de «' + name + '»'); if (!ids.length) return;
  const list = ids.map(id => byId.get(id)).filter(Boolean);
  const various = new Set(list.map(x => norm(mainArtist(x)))).size > 1;
  await editAlbumSongs(list, x => { x.album = name; x.albumArtist = artist || (various ? 'Varios artistas' : ''); if (!x.artist && artist) x.artist = artist; });
  const k = albumKey(list[0]); const pic = await choose('¿Le pones portada?', [{ label: 'Elegir foto', value: 'p', photo: true }, { label: 'Después', value: 'n' }]);
  if (pic === 'p') { const b = await waitImage(); if (b) await editAlbumSongs(list, x => { x.cover = b; setCoverURL(x.id, null); }); }
  view = { tab: 'album', key: k, back: 'albums' }; render(); toast(`Álbum creado con ${list.length} canciones`);
}
async function albumMenu(al) {
  const a = await choose(al.name, [
    { label: 'Agregar canciones a este álbum', value: 'add' },
    { label: 'Buscar portada en internet', value: 'net' },
    { label: 'Cambiar portada (desde Fotos)', value: 'cover', photo: true },
    { label: 'Cambiar nombre del álbum', value: 'ren' }, { label: 'Cambiar artista del álbum', value: 'art' },
    { label: 'Cambiar género del álbum', value: 'genre' },
    { label: 'Crear playlist con este álbum', value: 'pl' },
    { label: 'Deshacer álbum (las canciones se quedan)', value: 'del', danger: true }]);
  if (a === 'add') { const ids = await pickSongs('Agregar a «' + al.name + '»', new Set(al.songs.map(x => x.id)));
    if (ids.length) await editAlbumSongs(ids.map(id => byId.get(id)), x => { x.album = al.name; x.albumArtist = al.artist === 'Artista desconocido' ? '' : al.artist; if (!x.artist && x.albumArtist !== 'Varios artistas') x.artist = al.artist; }); }
  else if (a === 'net') fetchCovers(al.songs, true);
  else if (a === 'cover') { const b = await waitImage(); if (b) { await editAlbumSongs(al.songs, x => { x.cover = b; setCoverURL(x.id, null); }); toast('Portada lista'); } }
  else if (a === 'ren') { const n = await askText('Nombre del álbum', '', al.name); if (n) { await editAlbumSongs(al.songs, x => { x.album = n; }); view.key = albumKey(al.songs[0]); render(); } }
  else if (a === 'art') { const n = await askText('Artista del álbum', '', al.artist); if (n) { await editAlbumSongs(al.songs, x => { x.albumArtist = n; if (!x.artist) x.artist = n; }); view.key = albumKey(al.songs[0]); render(); } }
  else if (a === 'genre') setGenre(al.songs, await pickGenre('Género de «' + al.name + '»', al.songs[0].genre));
  else if (a === 'pl') { const p = { id: uid(), name: al.name, items: al.songs.map(x => ({ songId: x.id, title: x.title, artist: x.artist })), created: Date.now() };
    playlists.push(p); await DB.put('playlists', p); toast('Playlist creada'); }
  else if (a === 'del') { if (await confirmBox('¿Deshacer álbum?', `Las ${al.songs.length} canciones se quedan en tu biblioteca, solo pierden el nombre del álbum.`, 'Deshacer')) {
    await editAlbumSongs(al.songs, x => { x.album = ''; x.albumArtist = ''; }); view = { tab: 'albums' }; render(); } }
}
/* géneros */
const ID3G = 'Blues,Classic Rock,Country,Dance,Disco,Funk,Grunge,Hip-Hop,Jazz,Metal,New Age,Oldies,Other,Pop,R&B,Rap,Reggae,Rock,Techno,Industrial,Alternative,Ska,Death Metal,Pranks,Soundtrack,Euro-Techno,Ambient,Trip-Hop,Vocal,Jazz+Funk,Fusion,Trance,Classical,Instrumental,Acid,House,Game,Sound Clip,Gospel,Noise,Alternative Rock,Bass,Soul,Punk,Space,Meditative,Instrumental Pop,Instrumental Rock,Ethnic,Gothic,Darkwave,Techno-Industrial,Electronic,Pop-Folk,Eurodance,Dream,Southern Rock,Comedy,Cult,Gangsta,Top 40,Christian Rap,Pop/Funk,Jungle,Native American,Cabaret,New Wave,Psychedelic,Rave,Showtunes,Trailer,Lo-Fi,Tribal,Acid Punk,Acid Jazz,Polka,Retro,Musical,Rock & Roll,Hard Rock'.split(',');
function cleanGenre(g) {
  g = (g || '').trim(); if (!g) return '';
  const m = g.match(/^\((\d+)\)(.*)$/) || g.match(/^(\d+)()$/);
  if (m) g = m[2].trim() || ID3G[+m[1]] || '';
  g = g.split(/\s*[;/\\]\s*/)[0].trim();
  return g ? g[0].toUpperCase() + g.slice(1) : '';
}
// Géneros de los artistas de tu Metal Mix (se usan solo si la canción no trae género)
const ARTIST_GENRE = { 'rammstein': 'Metal industrial', 'ghost': 'Heavy metal', 'skillet': 'Hard rock', 'metallica': 'Thrash metal', 'slipknot': 'Nu metal',
  'megadeth': 'Thrash metal', 'iron maiden': 'Heavy metal', 'slayer': 'Thrash metal', 'judas priest': 'Heavy metal', 'avenged sevenfold': 'Heavy metal',
  'motorhead': 'Heavy metal', 'ozzy osbourne': 'Heavy metal', 'bullet for my valentine': 'Metalcore', 'architects': 'Metalcore', 'motionless in white': 'Metalcore',
  'gojira': 'Metal progresivo', 'i prevail': 'Metalcore', 'bad omens': 'Metalcore', 'poppy': 'Metal alternativo', 'helloween': 'Power metal', 'korn': 'Nu metal',
  'sabaton': 'Power metal', 'trivium': 'Metalcore', 'in flames': 'Death metal melódico', 'manowar': 'Power metal', 'drowning pool': 'Nu metal',
  'amon amarth': 'Death metal melódico', 'bring me the horizon': 'Metalcore', 'falling in reverse': 'Post-hardcore', 'dragonforce': 'Power metal',
  'five finger death punch': 'Groove metal', 'dio': 'Heavy metal', 'lamb of god': 'Groove metal', 'lorna shore': 'Deathcore', 'system of a down': 'Metal alternativo',
  'linkin park': 'Nu metal', 'black sabbath': 'Heavy metal', 'pantera': 'Groove metal', 'disturbed': 'Metal alternativo', 'avenged': 'Heavy metal' };
const genreKey = g => norm(g);
async function inferGenres() {
  const fixed = songs.filter(x => x.genre && !x.genreAuto), byAlbum = new Map(), byArtist = new Map();
  for (const x of fixed) { if (x.album && !byAlbum.has(albumKey(x))) byAlbum.set(albumKey(x), x.genre); const a = norm(mainArtist(x)); if (!byArtist.has(a)) byArtist.set(a, x.genre); }
  for (const x of songs) if (!x.genre || x.genreAuto) {
    const a = norm(mainArtist(x));
    const g = (x.album && byAlbum.get(albumKey(x))) || byArtist.get(a) || ARTIST_GENRE[a] || '';
    if (g !== (x.genre || '')) { x.genre = g; x.genreAuto = !!g; await DB.put('songs', x); }
  }
}
function getGenres() {
  const m = new Map();
  for (const x of songs) { const name = x.genre || 'Sin género', k = x.genre ? genreKey(name) : '_none';
    if (!m.has(k)) m.set(k, { key: k, name, songs: [] }); m.get(k).songs.push(x); }
  const list = [...m.values()]; for (const g of list) g.artists = new Set(g.songs.map(x => mainArtist(x))).size;
  return list.sort((a, b) => (a.key === '_none') - (b.key === '_none') || b.songs.length - a.songs.length || a.name.localeCompare(b.name, 'es'));
}
async function pickGenre(title, current) {
  const known = getGenres().filter(g => g.key !== '_none').map(g => g.name);
  const v = await choose(title, [...known.map(g => ({ label: (genreKey(g) === genreKey(current) ? '✓ ' : '') + g, value: g })), { label: 'Otro género…', value: '_new' }, { label: 'Automático (según artista)', value: '_auto' }]);
  if (v === '_new') return await askText('Nuevo género', 'Por ejemplo: Rock, Reguetón, Thrash metal…', '', 'Guardar');
  return v;
}
async function setGenre(list, g) {
  if (!g) return;
  for (const x of list) { if (g === '_auto') { x.genre = ''; x.genreAuto = true; } else { x.genre = g; x.genreAuto = false; } await DB.put('songs', x); }
  await inferGenres(); render(); toast(g === '_auto' ? 'Género automático' : 'Género: ' + g);
}
const sortSongs = () => songs.sort((a, b) => a.title.localeCompare(b.title, 'es', { sensitivity: 'base' }));

/* ---------- diálogos ---------- */
function openDialog(html, mount) {
  return new Promise(res => {
    const d = $('#dlg'), old = $('#dlgForm'), f = old.cloneNode(false); old.replaceWith(f);   // formulario limpio, sin escuchadores viejos
    f.innerHTML = html; d.returnValue = '';
    const done = () => { d.removeEventListener('close', done); res(d.returnValue); };
    d.addEventListener('close', done);
    for (const b of f.querySelectorAll('[data-close]')) b.onclick = () => d.close('');
    if (mount) mount(f, d); d.showModal();
  });
}
async function choose(title, opts) {
  const v = await openDialog(`<h3>${esc(title)}</h3><div class="choices">${opts.map((o, i) =>
    `<button value="${i}" class="${o.danger ? 'danger' : ''}" ${o.photo ? `type="button" data-photo="${i}"` : ''}>${esc(o.label)}</button>`).join('')}</div>
    <div class="dlgBtns"><button class="pill" type="button" data-close>Cancelar</button></div>`,
    (f, d) => { for (const b of f.querySelectorAll('[data-photo]')) b.onclick = () => { imgPick(); d.close(b.dataset.photo); }; });
  return v === '' ? null : opts[+v].value;
}
async function askText(title, msg, def = '', ok = 'Guardar') {
  const v = await openDialog(`<h3>${esc(title)}</h3>${msg ? `<p>${esc(msg)}</p>` : ''}<input type="text" name="t" value="${esc(def)}" autocomplete="off">
    <div class="dlgBtns"><button class="pill" type="button" data-close>Cancelar</button><button class="pill acc" value="ok">${esc(ok)}</button></div>`,
    f => setTimeout(() => f.t.focus(), 50));
  return v === 'ok' ? ($('#dlgForm').t.value.trim() || null) : null;
}
async function confirmBox(title, msg, ok = 'Eliminar') {
  return (await openDialog(`<h3>${esc(title)}</h3><p>${esc(msg)}</p>
    <div class="dlgBtns"><button class="pill" type="button" data-close>Cancelar</button><button class="pill acc" value="ok">${esc(ok)}</button></div>`)) === 'ok';
}
function showCopy(title, msg, text) {
  return openDialog(`<h3>${esc(title)}</h3><p>${esc(msg)}</p><textarea readonly name="t">${esc(text)}</textarea>
    <div class="dlgBtns"><button class="pill" type="button" data-close>Cerrar</button><button class="pill acc" type="button" id="cpy">Copiar</button></div>`,
    f => { f.querySelector('#cpy').onclick = () => {
      const fallback = () => { f.t.select(); f.t.setSelectionRange(0, 1e6); document.execCommand('copy'); };
      try { navigator.clipboard.writeText(text).catch(fallback); } catch { fallback(); }
      toast('Copiado'); }; });
}
async function pickSongs(title, exclude = new Set()) {
  if (!songs.length) { toast('Primero agrega canciones a tu biblioteca'); return []; }
  let picked = [];
  const v = await openDialog(`<h3>${esc(title)}</h3>
    <label class="search"><svg><use href="#i-search"/></svg><input type="text" name="q" placeholder="Buscar"></label>
    <div class="choices" id="pk">${songs.map(s => `<label data-k="${esc(norm(s.title + ' ' + s.artist))}"><input type="checkbox" value="${s.id}" ${exclude.has(s.id) ? 'disabled' : ''}>
      ${artFor(s, 'sm')}<span class="txt"><span>${esc(s.title)}</span><small>${esc(s.artist || 'Artista desconocido')}</small></span></label>`).join('')}</div>
    <div class="dlgBtns"><button class="pill" type="button" data-close>Cancelar</button><button class="pill acc" value="ok">Agregar</button></div>`,
    f => { f.q.oninput = () => { const q = norm(f.q.value); for (const l of f.querySelectorAll('#pk label')) l.hidden = q && !l.dataset.k.includes(q); };
      f.addEventListener('change', () => { picked = [...f.querySelectorAll('#pk input:checked')].map(i => i.value); }); });
  return v === 'ok' ? picked : [];
}

/* ---------- canciones repetidas ---------- */
// Huella del audio: lee un trozo del sonido (saltando etiquetas), así detecta el mismo archivo aunque le cambien nombre o datos
async function audioStart(blob) {
  const h = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  if (h[0] === 73 && h[1] === 68 && h[2] === 51) return 10 + ss32(h, 6) + (h[5] & 0x10 ? 10 : 0);
  if (h[4] === 0x66 && h[5] === 0x74 && h[6] === 0x79 && h[7] === 0x70) {
    let off = 0;
    while (off + 16 <= blob.size) { const a = new Uint8Array(await blob.slice(off, off + 16).arrayBuffer()); let sz = be32(a, 0), hs = 8;
      if (sz === 1) { sz = be32(a, 8) * 4294967296 + be32(a, 12); hs = 16; } else if (sz === 0) sz = blob.size - off;
      if (String.fromCharCode(a[4], a[5], a[6], a[7]) === 'mdat') return off + hs; if (sz < 8) break; off += sz; }
  }
  return 0;
}
async function fingerprint(blob) {
  try { const st = await audioStart(blob), from = Math.min(st + 32768, Math.max(st, blob.size - 65536));
    const b = new Uint8Array(await blob.slice(from, from + 65536).arrayBuffer()); let h = 2166136261;
    for (let i = 0; i < b.length; i++) { h ^= b[i]; h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36) + '-' + b.length; } catch { return ''; }
}
const titleKey = x => norm(x.title) + '|' + norm(mainArtist(x));
function isDup(a, b) {
  if (a.fp && b.fp && a.fp === b.fp) return true;
  if (!norm(a.title) || titleKey(a) !== titleKey(b)) return false;
  return !a.duration || !b.duration || Math.abs(a.duration - b.duration) <= 4;   // misma canción, misma duración (una versión en vivo dura distinto)
}
async function findDuplicates() {
  toast('Buscando repetidas…', 0);
  for (const x of songs) if (!x.fp) { const buf = await DB.get('files', x.id); if (buf) { x.fp = await fingerprint(new Blob([buf])); await DB.put('songs', x); } }
  const groups = [], seen = new Set();
  for (const a of songs) { if (seen.has(a.id)) continue; const g = [a];
    for (const b of songs) if (b !== a && !seen.has(b.id) && isDup(a, b)) g.push(b);
    if (g.length > 1) { g.forEach(x => seen.add(x.id)); groups.push(g); } }
  $('#toast').hidden = true;
  if (!groups.length) { toast('No tienes canciones repetidas'); return; }
  // se queda la mejor copia: la que tiene portada y, después, la de mayor calidad (archivo más grande)
  for (const g of groups) g.sort((a, b) => (!!b.cover - !!a.cover) || (b.size - a.size));
  const extra = groups.reduce((t, g) => t + g.length - 1, 0);
  const ok = await openDialog(`<h3>Encontré ${extra} copia${extra === 1 ? '' : 's'} de más</h3>
    <p>Me quedo con la mejor de cada una (con portada y mejor calidad). En tus playlists se cambian solas por la que se queda.</p>
    <div class="choices">${groups.map(g => `<label>${artFor(g[0], 'sm')}<span class="txt"><span>${esc(g[0].title)}</span><small>${esc(g[0].artist || '')} · ${g.length} copias</small></span></label>`).join('')}</div>
    <div class="dlgBtns"><button class="pill" type="button" data-close>Cancelar</button><button class="pill acc" value="ok">Borrar copias</button></div>`);
  if (ok !== 'ok') return;
  for (const g of groups) { const keep = g[0];
    for (const x of g.slice(1)) {
      for (const p of playlists) { let ch = false; for (const it of p.items) if (it.songId === x.id) { it.songId = keep.id; ch = true; } if (ch) await DB.put('playlists', p); }
      if (cur() === x) userPause();
      await DB.del('files', x.id); await DB.del('songs', x.id); byId.delete(x.id);
    } }
  const gone = new Set(groups.flatMap(g => g.slice(1).map(x => x.id)));
  songs = songs.filter(x => !gone.has(x.id)); P.queue = P.queue.filter(id => !gone.has(id)); setOrder(); saveState();
  render(); toast(`Listo: borré ${extra} copia${extra === 1 ? '' : 's'}`);
}

/* ---------- calidad del audio ---------- */
// Lee del archivo: formato, kbps (promedio), frecuencia y canales
async function audioInfo(blob, duration, coverSize = 0) {
  const q = { fmt: '', kbps: 0, sr: 0, ch: 0, lossless: false, vbr: false };
  try {
    const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer()), tag = String.fromCharCode(...head.subarray(0, 4));
    const st = await audioStart(blob); let audioBytes = blob.size - st;
    if (tag === 'fLaC') { q.fmt = 'FLAC'; q.lossless = true; }
    else if (tag === 'RIFF') { q.fmt = 'WAV'; q.lossless = true; }
    else if (tag === 'OggS') { q.fmt = 'OGG'; }
    else if (head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) {
      q.fmt = 'AAC'; audioBytes = blob.size - coverSize;
      Object.assign(q, await mp4Info(blob));
    } else {
      q.fmt = 'MP3';
      const b = new Uint8Array(await blob.slice(st, st + 16384).arrayBuffer());
      for (let i = 0; i + 40 < b.length; i++) if (b[i] === 0xFF && (b[i+1] & 0xE6) === 0xE2 && (b[i+2] >> 4) !== 15 && ((b[i+2] >> 2) & 3) !== 3) {
        const ver = (b[i+1] >> 3) & 3, sri = (b[i+2] >> 2) & 3, mono = (b[i+3] >> 6) === 3;
        q.sr = [44100, 48000, 32000][sri] / (ver === 3 ? 1 : ver === 2 ? 2 : 4); q.ch = mono ? 1 : 2;
        const side = ver === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17), x = String.fromCharCode(...b.subarray(i + 4 + side, i + 8 + side));
        q.vbr = x === 'Xing' || String.fromCharCode(...b.subarray(i + 36, i + 40)) === 'VBRI'; break; }
    }
    if (duration > 0 && !q.lossless) q.kbps = Math.round(audioBytes * 8 / duration / 1000);
    if (q.lossless && duration > 0) q.kbps = Math.round(blob.size * 8 / duration / 1000);
  } catch {}
  return q;
}
async function mp4Info(blob) {
  const out = {}, rd = async (o, n) => new Uint8Array(await blob.slice(o, o + n).arrayBuffer());
  let off = 0, moov = null;
  while (off + 16 <= blob.size) { const h = await rd(off, 16); let sz = be32(h, 0), hs = 8;
    if (sz === 1) { sz = be32(h, 8) * 4294967296 + be32(h, 12); hs = 16; } else if (sz === 0) sz = blob.size - off;
    if (sz < 8) break; if (String.fromCharCode(h[4], h[5], h[6], h[7]) === 'moov') { if (sz < 80e6) moov = await rd(off + hs, sz - hs); break; } off += sz; }
  if (!moov) return out;
  const walk = (st, en) => { let p = st; while (p + 8 <= en) { const sz = be32(moov, p), t = String.fromCharCode(moov[p+4], moov[p+5], moov[p+6], moov[p+7]);
      if (sz < 8 || p + sz > en) return null;
      if (t === 'stsd') return p + 16;                     // primera entrada de audio
      if (['trak', 'mdia', 'minf', 'stbl'].includes(t)) { const r = walk(p + 8, p + sz); if (r) return r; }
      p += sz; } return null; };
  const e = walk(0, moov.length); if (!e) return out;
  const codec = String.fromCharCode(moov[e+4], moov[e+5], moov[e+6], moov[e+7]);
  if (codec === 'alac') { out.fmt = 'ALAC'; out.lossless = true; } else if (codec === 'fLaC') { out.fmt = 'FLAC'; out.lossless = true; }
  out.ch = moov[e+24] << 8 | moov[e+25]; out.sr = (moov[e+32] << 8 | moov[e+33]) || 0;
  return out;
}
function expectedDur(s) { for (const p of playlists) for (const it of p.items) if (it.songId === s.id && it.dur) return it.dur; return 0; }
// Calificación: 0 Baja/Incompleta · 1 Aceptable · 2 Buena · 3 Muy buena · 4 Excelente
function grade(s) {
  const q = s.q; if (!q) return null;
  const exp = expectedDur(s), notes = [];
  if (exp && s.duration && s.duration < exp - 8) return { lv: 0, label: 'Incompleta', tip: `Dura ${fmt(s.duration)} y la canción completa dura ${fmt(exp)}. Está recortada: conviene conseguirla de nuevo.` };
  if (!exp && s.duration >= 28 && s.duration <= 31) return { lv: 0, label: 'Vista previa', tip: 'Dura 30 segundos justos: probablemente es una vista previa, no la canción completa. Conviene conseguirla de nuevo.' };
  let lv;
  if (q.lossless) lv = 4;
  else { const eff = q.kbps * (q.fmt === 'AAC' ? 1.4 : q.fmt === 'OGG' ? 1.3 : 1);
    lv = eff >= 250 ? 4 : eff >= 190 ? 3 : eff >= 155 ? 2 : eff >= 120 ? 1 : 0; }
  if (q.sr && q.sr < 44100) { lv = Math.min(lv, 1); notes.push(`frecuencia baja (${(q.sr / 1000).toFixed(q.sr % 1000 ? 2 : 0)} kHz): le faltan agudos`); }
  if (q.ch === 1) { lv = Math.min(lv, 2); notes.push('está en mono'); }
  const label = q.lossless ? 'Sin pérdida' : ['Baja', 'Aceptable', 'Buena', 'Muy buena', 'Excelente'][lv];
  const tip = [
    'Te recomiendo volver a conseguirla: se oye apagada o con un sonido metálico, sobre todo con audífonos.',
    'Se oye bien en la bocina del celular. Si es de tus favoritas, vale la pena buscarla en 256 kbps o más.',
    'Suena bien. No hace falta volver a guardarla.', 'Suena muy bien. No hace falta volver a guardarla.',
    q.lossless ? 'Calidad de CD o mejor. Ojo: ocupa mucho espacio.' : 'La mejor calidad para MP3/AAC. No hace falta volver a guardarla.'][lv];
  return { lv, label, tip: (notes.length ? 'Además, ' + notes.join(' y ') + '. ' : '') + tip };
}
function qualityDialog(s) {
  const q = s.q || {}, g = grade(s);
  const row = (k, v) => v ? `<label><span class="txt"><small>${k}</small><span>${esc(v)}</span></span></label>` : '';
  return openDialog(`<h3>Calidad de «${esc(s.title)}»</h3>
    <div class="qBig lv${g ? g.lv : 2}"><b>${g ? esc(g.label) : 'Sin datos'}</b><span>${q.kbps ? q.kbps + ' kbps' : ''}</span></div>
    <p>${g ? esc(g.tip) : ''}</p>
    <div class="choices">${row('Formato', (q.fmt || '?') + (q.vbr ? ' (VBR)' : ''))}${row('Frecuencia', q.sr ? (q.sr / 1000).toFixed(q.sr % 1000 ? 2 : 1) + ' kHz' : '')}
    ${row('Canales', q.ch ? (q.ch === 1 ? 'Mono' : 'Estéreo') : '')}${row('Duración', fmt(s.duration))}${row('Tamaño', (s.size / 1048576).toFixed(1) + ' MB')}</div>
    <div class="dlgBtns"><button class="pill acc" value="ok">Cerrar</button></div>`);
}
let qBusy = false;
async function backfillQuality() {        // calcula la calidad de canciones guardadas antes de esta función
  if (qBusy) return; qBusy = true; let n = 0;
  for (const x of songs) if (!x.q) { const buf = await DB.get('files', x.id); if (!buf) continue;
    x.q = await audioInfo(new Blob([buf]), x.duration, x.cover ? x.cover.size : 0); await DB.put('songs', x); n++; }
  qBusy = false; if (n) render();
}
async function qualityReport() {
  toast('Revisando calidad…', 0); await backfillQuality(); $('#toast').hidden = true;
  const gs = songs.map(x => [x, grade(x)]).filter(([, g]) => g), bad = gs.filter(([, g]) => g.lv === 0), meh = gs.filter(([, g]) => g.lv === 1);
  const cnt = l => gs.filter(([, g]) => g.label === l).length;
  const sum = ['Sin pérdida', 'Excelente', 'Muy buena', 'Buena', 'Aceptable', 'Baja', 'Incompleta', 'Vista previa'].map(l => [l, cnt(l)]).filter(([, n]) => n);
  const list = arr => arr.map(([x, g]) => `<label>${artFor(x, 'sm')}<span class="txt"><span>${esc(x.title)}</span><small>${esc(mainArtist(x))} · ${g.label}${x.q.kbps ? ' · ' + x.q.kbps + ' kbps' : ''}</small></span></label>`).join('');
  const text = [...bad, ...meh].map(([x]) => `${mainArtist(x)} - ${x.title}`).join('\n');
  await openDialog(`<h3>Calidad de tu biblioteca</h3>
    <div class="qSum">${sum.map(([l, n]) => `<span><b>${n}</b>${l}</span>`).join('')}</div>
    ${bad.length ? `<p><b>Conviene volver a conseguir (${bad.length}):</b></p><div class="choices">${list(bad)}</div>` : ''}
    ${meh.length ? `<p><b>Mejorables, si son de tus favoritas (${meh.length}):</b></p><div class="choices">${list(meh)}</div>` : ''}
    ${!bad.length && !meh.length ? '<p>¡Todo suena bien! No hace falta volver a guardar ninguna.</p>' : ''}
    <div class="dlgBtns">${text ? '<button class="pill" type="button" id="cpyQ">Copiar lista</button>' : ''}<button class="pill acc" value="ok">Cerrar</button></div>`,
    f => { const b = f.querySelector('#cpyQ'); if (b) b.onclick = () => { try { navigator.clipboard.writeText(text); toast('Lista copiada'); } catch {} }; });
}

/* ---------- internet: portadas (iTunes) y letras (LRCLIB) ---------- */
// Solo se usan cuando hay conexión; lo que se descarga se guarda en el teléfono para usarlo sin datos.
const cleanTitle = t => (t || '').replace(/\s*[(\[](feat|ft|with|con|prod)\.?[^)\]]*[)\]]/ig, '')
  .replace(/\s+-\s+.*\b(remaster(ed)?|version|versión|live|en vivo|mono|stereo|edit|mix)\b.*$/i, '').trim();
const cleanAlbum = a => (a || '').replace(/\s+-\s+(Single|EP)$/i, '').trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function getJSON(url) {
  for (let i = 0; i < 2; i++) { const r = await fetch(url); if (r.ok) return r.json(); if (r.status === 404) return null; if (r.status === 403 || r.status === 429) await sleep(4000); else throw new Error(r.status); }
  return null;
}
const itunes = async (term, entity) => (await getJSON(`https://itunes.apple.com/search?country=MX&limit=10&entity=${entity}&term=${encodeURIComponent(term)}`))?.results || [];
function bestMatch(results, s, byAlbum) {
  const a = norm(mainArtist(s)), t = norm(cleanTitle(s.title)), al = norm(cleanAlbum(s.album)); let best = null, bs = 0;
  for (const r of results) { let sc = 0; const ra = norm(r.artistName);
    if (a && a !== 'artista desconocido' && (ra.includes(a) || a.includes(ra))) sc += 3; else if (a.split(' ').some(w => w.length > 3 && ra.includes(w))) sc += 1;
    if (byAlbum) { const rc = norm(cleanAlbum(r.collectionName)); sc += rc === al ? 4 : (rc.includes(al) || al.includes(rc)) ? 2 : 0; }
    else { const rt = norm(cleanTitle(r.trackName)); sc += rt === t ? 4 : (rt && (rt.includes(t) || t.includes(rt))) ? 2 : 0;
      if (al && norm(r.collectionName).includes(al)) sc += 1; if (/ - (single|ep)$/i.test(r.collectionName || '')) sc -= .5;
      if (/\b(sides|remix(es)?|live|en vivo|karaoke|tribute|tributo|instrumental)\b/i.test(r.collectionName || '')) sc -= 1.5; }
    if (sc > bs || (sc === bs && best && (r.releaseDate || '9') < (best.releaseDate || '9'))) { bs = sc; best = r; } }   // a igual puntaje, el lanzamiento original
  return bs >= 5 ? best : null;
}
async function lookupOnline(s) {
  const art = mainArtist(s) === 'Artista desconocido' ? '' : mainArtist(s);
  if (s.album) { const r = bestMatch(await itunes(art + ' ' + cleanAlbum(s.album), 'album'), s, true); if (r) return { r, album: true }; await sleep(350); }
  let r = bestMatch(await itunes(art + ' ' + cleanTitle(s.title), 'song'), s, false); if (r) return { r };
  await sleep(350); r = bestMatch(await itunes(cleanTitle(s.title), 'song'), s, false);   // por si el artista viene mal escrito
  return r ? { r } : null;
}
async function downloadCover(url) {
  const r = await fetch(url.replace(/\/\d+x\d+bb\./, '/600x600bb.')); if (!r.ok) throw new Error('img');
  const b = await r.blob(); if (!/^image\//.test(b.type)) throw new Error('img'); return b;
}
// Busca portada de cada álbum (o canción suelta). También completa álbum, número de pista y género si faltan.
async function fetchCovers(list, replace) {
  if (!navigator.onLine) { toast('Necesitas internet para buscar portadas'); return; }
  const units = new Map(); for (const x of list) { const k = x.album ? 'a:' + albumKey(x) : 's:' + x.id; if (!units.has(k)) units.set(k, []); units.get(k).push(x); }
  const todo = [...units.values()].filter(u => replace || u.some(x => !x.cover)); let ok = 0; const miss = [];
  if (!todo.length) { toast('Todas tus canciones ya tienen portada'); return; }
  for (let i = 0; i < todo.length; i++) { const u = todo[i], s = u[0];
    toast(`Buscando portadas: ${i + 1} de ${todo.length}…`, 0);
    try { const f = await lookupOnline(s);
      if (!f) { miss.push(s); continue; }
      const blob = await downloadCover(f.r.artworkUrl100);
      for (const x of u) { x.cover = blob; setCoverURL(x.id, null);
        if (!x.album && f.r.collectionName) { x.album = cleanAlbum(f.r.collectionName);
          const ca = f.r.collectionArtistName || f.r.artistName; if (!x.albumArtist && ca) x.albumArtist = /various/i.test(ca) ? 'Varios artistas' : ca; }
        if (!f.album && !x.track && f.r.trackNumber && u.length === 1) x.track = f.r.trackNumber;
        if (!x.genre && f.r.primaryGenreName) { x.genre = f.r.primaryGenreName; x.genreAuto = false; }
        await DB.put('songs', x); }
      ok++;
    } catch (e) { if (!navigator.onLine) break; miss.push(s); }
    await sleep(400);
  }
  for (const x of songs) if (!x.cover && x.album) { const y = sameAlbum(x).find(z => z.cover); if (y) { x.cover = y.cover; await DB.put('songs', x); } }
  await inferGenres(); render(); updateNow(); $('#toast').hidden = true;
  if (!miss.length) { toast(`Listo: ${ok} portada${ok === 1 ? '' : 's'} nueva${ok === 1 ? '' : 's'}`, 3000); return; }
  openDialog(`<h3>${ok} portada${ok === 1 ? '' : 's'} lista${ok === 1 ? '' : 's'}</h3><p>${miss.length === 1 ? 'Esta no la encontré' : `Estas ${miss.length} no las encontré`}. Revisa que el nombre y el artista estén bien escritos (··· → Editar), o ponle una foto tú (··· → Poner portada).</p>
    <div class="choices">${miss.map(x => `<label>${artFor(x, 'sm')}<span class="txt"><span>${esc(x.album || x.title)}</span><small>${esc(x.artist || 'Artista desconocido')}</small></span></label>`).join('')}</div>
    <div class="dlgBtns"><button class="pill acc" value="ok">Entendido</button></div>`);
}
async function askCovers(list) {
  const v = await choose('Portadas de internet', [{ label: 'Solo las que no tienen portada', value: 'missing' }, { label: 'Reemplazar todas (también las que ya tienen)', value: 'all' }]);
  if (v) fetchCovers(list, v === 'all');
}
// Letras
async function fetchLyrics(s) {
  const art = mainArtist(s), tt = cleanTitle(s.title), base = 'https://lrclib.net/api/';
  let d = await getJSON(`${base}get?artist_name=${encodeURIComponent(art)}&track_name=${encodeURIComponent(tt)}${s.duration ? '&duration=' + Math.round(s.duration) : ''}`);
  if (!d || (!d.plainLyrics && !d.instrumental)) {
    const arr = (await getJSON(`${base}search?track_name=${encodeURIComponent(tt)}&artist_name=${encodeURIComponent(art)}`)) || [];
    const good = arr.filter(x => x.plainLyrics || x.instrumental);
    d = good.sort((a, b) => Math.abs((a.duration || 0) - s.duration) - Math.abs((b.duration || 0) - s.duration))[0] || null;
    if (d && s.duration && Math.abs((d.duration || s.duration) - s.duration) > 15 && !norm(d.trackName).includes(norm(tt))) d = null;
  }
  s.lyrics = d ? { plain: d.plainLyrics || '', synced: d.syncedLyrics || '', inst: !!d.instrumental, at: Date.now() } : { none: true, at: Date.now() };
  await DB.put('songs', s); return s.lyrics;
}
const needsLyrics = s => !s.lyrics || (s.lyrics.none && Date.now() - s.lyrics.at > 7 * 864e5);
async function fetchAllLyrics() {
  if (!navigator.onLine) { toast('Necesitas internet para descargar letras'); return; }
  const todo = songs.filter(needsLyrics); let ok = 0;
  if (!todo.length) { toast('Ya tienes todas las letras que encontré'); return; }
  for (let i = 0; i < todo.length; i++) { toast(`Descargando letras: ${i + 1} de ${todo.length}…`, 0);
    try { const l = await fetchLyrics(todo[i]); if (!l.none) ok++; } catch { if (!navigator.onLine) break; } await sleep(250); }
  toast(`Listo: ${ok} letra${ok === 1 ? '' : 's'} guardada${ok === 1 ? '' : 's'}${todo.length - ok ? ` · ${todo.length - ok} sin letra disponible` : ''}`, 4000);
}
/* ---------- idioma de cada canción ---------- */
// Cuenta palabras muy comunes de cada idioma en la letra (o, si no hay letra, en el título).
const ES_W = new Set('de la que el en y los se del las un por con no una su para es al lo como mas o pero sus le ya fue este ha si porque esta son entre cuando muy sin sobre ser tambien me hasta hay donde quien desde todo nos durante todos uno les ni contra otros ese eso ante ellos e esto mi antes algunos que unos yo otro otras otra el tanto esa estos mucho quienes nada muchos cual poco ella estar estas algunas algo nosotros tu te ti tus quiero amor corazon vida mas noche bebe baby tengo eres estoy voy pa mami asi soy dame dime nunca siempre quiero sabes tus besos'.split(' '));
const EN_W = new Set('the and you i to a it me my of in is that on your be for we all no so this love just what with but don\'t like know im i\'m can get got oh yeah when up out never go now one baby feel she he her his they was are were will would want down make time see say let there been this have if from not do at how night heart way back take only it\'s you\'re can\'t won\'t'.split(' '));
function detectLang(text) {
  const w = norm(text).replace(/[^a-z' ]+/g, ' ').split(/\s+/).filter(Boolean); let es = 0, en = 0;
  for (const x of w) { if (ES_W.has(x)) es++; if (EN_W.has(x) || EN_W.has(x.replace(/'/g, ''))) en++; }
  es += ((text || '').match(/[ñáéíóú¿¡]/gi) || []).length * .5;
  const tot = es + en; if (tot < (w.length > 40 ? 8 : 2)) return null;
  return es / tot > .62 ? 'es' : en / tot > .62 ? 'en' : null;
}
const lyricsText = s => s.lyrics ? (s.lyrics.plain || (s.lyrics.synced || '').replace(/\[[\d:.]+\]/g, '')) : '';
function songLang(s) {
  if (s.lang) return s.lang;                                   // lo que elegiste a mano manda
  if (s.lyrics?.inst) return 'inst';
  return detectLang(lyricsText(s)) || (detectLang(s.title + ' ' + s.title) || null);
}
async function langPlaylists() {
  let todo = songs.filter(x => !x.lang && !detectLang(lyricsText(x)) && needsLyrics(x));
  if (todo.length && navigator.onLine) {   // sin letra no hay forma segura de saber el idioma: las bajo primero
    for (let i = 0; i < todo.length; i++) { toast(`Revisando letras: ${i + 1} de ${todo.length}…`, 0);
      try { await fetchLyrics(todo[i]); } catch { if (!navigator.onLine) break; } await sleep(200); }
  }
  const res = new Map(songs.map(x => [x.id, songLang(x)]));
  // si no se supo, usa el idioma que más canta ese artista en tus otras canciones
  const byArt = new Map(); for (const x of songs) { const l = res.get(x.id); if (l !== 'es' && l !== 'en') continue; const k = norm(mainArtist(x)); const o = byArt.get(k) || byArt.set(k, { es: 0, en: 0 }).get(k); o[l]++; }
  for (const x of songs) if (!res.get(x.id)) { const o = byArt.get(norm(mainArtist(x))); if (o && o.es !== o.en) res.set(x.id, o.es > o.en ? 'es' : 'en'); }
  const es = songs.filter(x => res.get(x.id) === 'es'), en = songs.filter(x => res.get(x.id) === 'en'), unk = songs.filter(x => !res.get(x.id));
  const put = async (name, list) => { let p = playlists.find(q => q.auto === name);
    if (!p) { p = { id: uid(), name, items: [], created: Date.now(), auto: name }; playlists.push(p); }
    p.items = list.map(x => ({ songId: x.id, title: x.title, artist: x.artist })); await DB.put('playlists', p); return p; };
  if (es.length) await put('En español', es); if (en.length) await put('En inglés', en);
  render(); toast('', 1);
  await openDialog(`<h3>Playlists por idioma</h3>
    <p><b>En español:</b> ${es.length} canciones<br><b>En inglés:</b> ${en.length} canciones${songs.filter(x => res.get(x.id) === 'inst').length ? `<br>Instrumentales (no entran): ${songs.filter(x => res.get(x.id) === 'inst').length}` : ''}</p>
    ${unk.length ? `<p>No pude saber el idioma de ${unk.length}: ${unk.slice(0, 8).map(x => '«' + esc(x.title) + '»').join(', ')}${unk.length > 8 ? '…' : ''}. Elige su idioma en sus ··· → «Idioma» y vuelve a tocar «Playlists por idioma».</p>` : ''}
    <p>Si alguna quedó en la lista equivocada, cámbiala igual: ··· → «Idioma».</p>
    <div class="dlgBtns"><button class="pill acc" type="button" data-close>Listo</button></div>`);
}

let lyrLines = [], lyrIdx = -1, lyrFor = null, lyrPlain = '';
const LYR_MSG = { loading: 'Buscando letra…', offline: 'Sin internet. La letra se descarga cuando tengas conexión y luego queda guardada.',
  error: 'No pude conectarme. Intenta de nuevo.', inst: 'Canción instrumental: no tiene letra.', none: 'No encontré la letra de esta canción.' };
async function refreshLyrics() {
  const s = cur(); if (!s) return; lyrFor = s.id; lyrLines = []; lyrIdx = -1; lyrPlain = '';
  let st = 'ok';
  if (needsLyrics(s)) {
    if (!navigator.onLine) st = 'offline';
    else { renderLyr('loading'); try { await fetchLyrics(s); } catch { st = 'error'; } if (lyrFor !== s.id) return; }
  }
  if (st === 'ok') { const l = s.lyrics;
    if (l.inst) st = 'inst'; else if (l.none) st = 'none';
    else if (l.synced) lyrLines = l.synced.split('\n').map(x => x.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/)).filter(Boolean).map(m => ({ t: +m[1] * 60 + +m[2], text: m[3] }));
    else lyrPlain = l.plain; }
  renderLyr(st);
}
function renderLyr(st) {
  const box = $('#lyr'), prev = $('#lyrPrev'); $('#lyrCard').classList.toggle('dim', st !== 'ok');
  if (st !== 'ok') { box.innerHTML = `<p class="lyrMsg">${LYR_MSG[st]}</p>`; prev.innerHTML = `<p class="lyrMsg sm">${LYR_MSG[st]}</p>`; return; }
  if (lyrLines.length) {
    const html = lyrLines.map((x, i) => `<p class="ln" data-i="${i}">${esc(x.text) || '♪'}</p>`).join('');
    box.innerHTML = html + '<p class="lyrSrc">Letra: LRCLIB</p>'; prev.innerHTML = html; syncLyrics(true);
  } else {
    box.innerHTML = `<div class="plain">${esc(lyrPlain).replace(/\n/g, '<br>')}</div><p class="lyrSrc">Letra: LRCLIB</p>`;
    prev.innerHTML = `<div class="plain">${esc(lyrPlain.split('\n').slice(0, 10).join('\n')).replace(/\n/g, '<br>')}</div>`;
  }
}
function syncLyrics(force) {
  if (!lyrLines.length || $('#player').hidden) return;
  const t = audio.currentTime + .3; let i = -1; for (let k = 0; k < lyrLines.length && lyrLines[k].t <= t; k++) i = k;
  if (i === lyrIdx && !force) return; lyrIdx = i;
  for (const box of [$('#lyr'), $('#lyrPrev')]) {
    box.querySelector('.ln.on')?.classList.remove('on');
    const el = box.querySelector(`.ln[data-i="${Math.max(i, 0)}"]`); if (!el) continue; if (i >= 0) el.classList.add('on');
    if (box.offsetParent) box.scrollTo({ top: el.offsetTop - box.clientHeight * (box.id === 'lyr' ? .5 : .3) + el.clientHeight / 2, behavior: force ? 'auto' : 'smooth' });
  }
}
/* color de fondo según la portada */
const toneCache = new Map();
function hslOf(r, g, b) { r /= 255; g /= 255; b /= 255; const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2; let h = 0, sa = 0;
  if (mx !== mn) { const d = mx - mn; sa = l > .5 ? d / (2 - mx - mn) : d / (mx + mn);
    h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h *= 60; }
  return [Math.round(h), sa]; }
const tones = (h, sa) => { const S = Math.round(Math.min(sa, .55) * 100); return { top: `hsl(${h} ${S}% 30%)`, mid: `hsl(${h} ${S}% 14%)`, card: `hsl(${h} ${S}% 36%)` }; };
async function coverTones(s) {
  if (!s.cover) { const hex = warmAqua(s.title + s.artist)[0], n = parseInt(hex.slice(1), 16); return tones(...hslOf(n >> 16, n >> 8 & 255, n & 255)); }
  if (toneCache.has(s.cover)) return toneCache.get(s.cover);
  let t = null;
  try { const img = await new Promise((ok, ko) => { const im = new Image(); im.onload = () => ok(im); im.onerror = ko; im.src = coverURL.get(s.id) || URL.createObjectURL(s.cover); });
    const c = document.createElement('canvas'); c.width = c.height = 16; const g = c.getContext('2d'); g.drawImage(img, 0, 0, 16, 16);
    const d = g.getImageData(0, 0, 16, 16).data; let r = 0, gg = 0, b = 0, w = 0;
    for (let i = 0; i < d.length; i += 4) { const wt = 1 + (Math.max(d[i], d[i+1], d[i+2]) - Math.min(d[i], d[i+1], d[i+2])) / 32; r += d[i] * wt; gg += d[i+1] * wt; b += d[i+2] * wt; w += wt; }
    t = tones(...hslOf(r / w, gg / w, b / w)); } catch { t = null; }
  toneCache.set(s.cover, t); return t;
}
async function paintPlayer(s) {
  const t = await coverTones(s); if (!t || cur() !== s) return; const p = $('#player');
  p.style.setProperty('--pcol', t.top); p.style.setProperty('--pmid', t.mid); p.style.setProperty('--pcard', t.card);
}
/* temporizador para dormir */
let sleepAt = 0, sleepEnd = false;
function updateTimerBtn() {
  const b = $('#pTimer'); b.classList.toggle('on', !!(sleepAt || sleepEnd));
  $('#tLeft').textContent = sleepEnd ? 'fin' : sleepAt ? Math.max(1, Math.ceil((sleepAt - Date.now()) / 60000)) + 'm' : '';
}
async function timerMenu() {
  const on = sleepAt || sleepEnd;
  const v = await choose(on ? 'Temporizador: ' + (sleepEnd ? 'al terminar la canción' : `quedan ${Math.ceil((sleepAt - Date.now()) / 60000)} min`) : 'Temporizador para dormir', [
    ...[5, 15, 30, 45, 60].map(m => ({ label: m + ' minutos', value: m })), { label: 'Al terminar esta canción', value: 'end' },
    ...(on ? [{ label: 'Apagar temporizador', value: 'off', danger: true }] : [])]);
  if (v == null) return; sleepAt = 0; sleepEnd = false;
  if (v === 'end') sleepEnd = true; else if (v !== 'off') sleepAt = Date.now() + v * 60000;
  updateTimerBtn(); toast(v === 'off' ? 'Temporizador apagado' : v === 'end' ? 'Se detiene al terminar esta canción' : `La música se detiene en ${v} minutos`);
}
/* a continuación */
async function showQueue() {
  const c = cur(); if (!c) return; const up = [];
  for (let k = P.qi + 1; k < P.order.length && up.length < 150; k++) { const x = byId.get(P.queue[P.order[k]]); if (x) up.push([k, x]); }
  const v = await openDialog(`<h3>A continuación</h3><p>Sonando: <b>${esc(c.title)}</b> · ${esc(c.artist || '')}</p>
    <div class="choices">${up.length ? up.map(([k, x]) => `<button value="${k}">${artFor(x, 'sm')}<span class="txt"><span>${esc(x.title)}</span><small>${esc(x.artist || '')}</small></span></button>`).join('') : '<p>No hay más canciones en la fila.</p>'}</div>
    <div class="dlgBtns">${P.shuffle ? '<button class="pill" value="re">Mezclar de nuevo</button>' : ''}<button class="pill acc" type="button" data-close>Cerrar</button></div>`);
  if (v === 're') { setOrder(P.order[P.qi]); saveState(); toast('Fila mezclada de nuevo'); return showQueue(); }
  if (v !== '' && v != null) { P.qi = +v; loadCurrent(true); }
}
async function addToPlaylist(s) {
  const opts = playlists.map(p => ({ label: p.name, value: p.id })); opts.push({ label: '+ Nueva playlist', value: '_new' });
  let id = await choose('Agregar «' + s.title + '» a…', opts); if (!id) return;
  if (id === '_new') { const n = await askText('Nueva playlist', '', '', 'Crear'); if (!n) return; const p = { id: uid(), name: n, items: [], created: Date.now() }; playlists.push(p); id = p.id; }
  const pl = playlists.find(p => p.id === id); pl.items.push({ songId: s.id, title: s.title, artist: s.artist });
  await DB.put('playlists', pl); toast(`Agregada a ${pl.name}`); render();
}

/* ---------- respaldo ---------- */
// Un archivo .mimusica = encabezado + datos (JSON) + portadas + (opcional) audio. Si es muy grande se parte en varios.
const MAGIC = 'MIMUSICA-RESPALDO-1\n', PART_LIMIT = 400 * 1048576;
const LAST_BK = 'mm-lastBackup';
const mb = n => n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : Math.max(1, Math.round(n / 1048576)) + ' MB';
function packPart(meta, blobs) {
  let off = 0; const index = blobs.map(b => { const len = b.data.byteLength ?? b.data.size, e = { key: b.key, off, len, type: b.type || '' }; off += len; return e; });
  const json = new TextEncoder().encode(JSON.stringify({ ...meta, index }));
  return new Blob([MAGIC, String(json.length).padStart(12, '0'), json, ...blobs.map(b => b.data)], { type: 'application/octet-stream' });
}
async function buildBackup(withAudio) {
  toast('Preparando respaldo…', 0);
  for (const x of songs) if (!x.fp) { const buf = await DB.get('files', x.id); if (buf) { x.fp = await fingerprint(new Blob([buf])); await DB.put('songs', x); } }
  const covers = [], seen = new Map();
  const ref = blob => { if (!blob) return undefined; if (!seen.has(blob)) { const k = 'c' + seen.size; seen.set(blob, k); covers.push({ key: k, data: blob, type: blob.type }); } return seen.get(blob); };
  const metaSongs = songs.map(({ cover, ...m }) => ({ ...m, coverRef: ref(cover) }));
  const metaPls = playlists.map(({ cover, ...p }) => ({ ...p, coverRef: ref(cover) }));
  const day = new Date(), stamp = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  let listens = []; try { listens = await DB.all('listens'); } catch {}
  const base = { v: 1, app: 'Mi Música', created: Date.now(), playlists: metaPls, listens, wrapStart: +localStorage.getItem(WRAP_START) || 0 };
  if (!withAudio) return [{ blob: packPart({ ...base, songs: metaSongs }, covers), name: `MiMusica-respaldo-ligero-${stamp}.mimusica` }];
  const groups = [[]]; let size = 0;      // reparte las canciones en partes de ~400 MB
  for (const m of metaSongs) { if (size + (m.size || 0) > PART_LIMIT && groups.at(-1).length) { groups.push([]); size = 0; } groups.at(-1).push(m); size += m.size || 0; }
  const parts = [];
  for (let g = 0; g < groups.length; g++) {
    const audio = [];
    for (const m of groups[g]) { toast(`Preparando respaldo: ${metaSongs.indexOf(m) + 1} de ${metaSongs.length}…`, 0); const buf = await DB.get('files', m.id); if (buf) audio.push({ key: 'f' + m.id, data: buf, type: m.type }); }
    const ids = new Set(audio.map(a => a.key.slice(1)));
    const ms = metaSongs.map(m => ids.has(m.id) ? { ...m, fileRef: 'f' + m.id } : m);
    parts.push({ blob: packPart({ ...base, part: g + 1, parts: groups.length, songs: ms }, [...covers, ...audio]),
      name: `MiMusica-respaldo-${stamp}${groups.length > 1 ? `-parte${g + 1}de${groups.length}` : ''}.mimusica` });
  }
  return parts;
}
function offerSave(parts, withAudio) {
  $('#toast').hidden = true;
  const total = parts.reduce((t, p) => t + p.blob.size, 0);
  const files = parts.map(p => new File([p.blob], p.name, { type: 'application/octet-stream' }));
  let canShare = false; try { canShare = !!(navigator.canShare && navigator.canShare({ files: [files[0]] })); } catch {}
  return openDialog(`<h3>Tu respaldo está listo</h3>
    <p>${withAudio ? `Incluye ${songs.length} canciones` : 'Respaldo ligero (sin el audio)'}, ${playlists.length} playlist${playlists.length === 1 ? '' : 's'}, portadas y letras · ${mb(total)}.</p>
    <p>Toca <b>Guardar</b> y elige <b>«Guardar en Archivos»</b> → <b>iCloud Drive</b>. Así lo conservas aunque borres la app o cambies de iPhone.</p>
    <div class="choices">${parts.map((p, i) => `<button type="button" data-save="${i}">Guardar${parts.length > 1 ? ` parte ${i + 1} de ${parts.length}` : ''} · ${mb(p.blob.size)}</button>`).join('')}</div>
    <div class="dlgBtns"><button class="pill acc" value="ok">Listo</button></div>`,
    f => { for (const b of f.querySelectorAll('[data-save]')) b.onclick = () => {
      const file = files[+b.dataset.save];
      const done = () => { b.textContent = '✓ Guardado · ' + file.name; try { localStorage.setItem(LAST_BK, Date.now()); } catch {} };
      const download = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; document.body.append(a); a.click(); a.remove(); done(); };
      if (canShare) navigator.share({ files: [file] }).then(done).catch(e => { if (e && e.name !== 'AbortError') download(); });
      else download();
    }; });
}
async function backupMenu() {
  if (!songs.length && !playlists.length) { toast('Aún no hay nada que respaldar'); return; }
  const full = songs.reduce((t, x) => t + (x.size || 0), 0);
  const v = await choose('Hacer respaldo', [
    { label: `Completo, con canciones (~${mb(full)})`, value: 'full' },
    { label: 'Ligero, sin canciones (pesa poco: portadas, letras, playlists y tus cambios)', value: 'light' }]);
  if (!v) return;
  try { const parts = await buildBackup(v === 'full'); await offerSave(parts, v === 'full'); }
  catch (e) { console.error(e); toast('No se pudo preparar el respaldo. Prueba con el ligero o libera espacio.', 4500); }
}
async function readBackup(file) {
  const hl = MAGIC.length + 12, head = await file.slice(0, hl).text();
  if (!head.startsWith(MAGIC)) throw new Error('formato');
  const n = +head.slice(MAGIC.length), meta = JSON.parse(await file.slice(hl, hl + n).text()), base = hl + n;
  const get = key => { const e = key && meta.index.find(i => i.key === key); return e ? file.slice(base + e.off, base + e.off + e.len, e.type) : null; };
  return { meta, get };
}
const KEEP = ['title', 'artist', 'album', 'albumArtist', 'track', 'genre', 'genreAuto', 'lyrics'];
async function restoreBackup(fileList) {
  const files = [...fileList]; if (!files.length) return;
  const touched = new Set(), added = new Set(), missing = new Set(); let pls = 0, bad = 0;
  const idMap = new Map();
  for (const file of files) {
    let bk; try { bk = await readBackup(file); } catch { bad++; continue; }
    const { meta, get } = bk, total = meta.songs.length;
    for (let i = 0; i < total; i++) { const m = meta.songs[i];
      toast(`Restaurando ${i + 1} de ${total}…`, 0);
      const cb = get(m.coverRef), cover = cb ? new Blob([await cb.arrayBuffer()], { type: cb.type || 'image/jpeg' }) : null;
      let t = byId.get(idMap.get(m.id)) || byId.get(m.id) || songs.find(x => isDup(m, x));
      if (t) {                                        // ya la tienes: le regreso portada, letra, álbum, género y nombre
        for (const k of KEEP) if (m[k] !== undefined) t[k] = m[k];
        if (!t.fp && m.fp) t.fp = m.fp; if (!t.q && m.q) t.q = m.q;
        if (cover) { t.cover = cover; setCoverURL(t.id, null); }
        await DB.put('songs', t); idMap.set(m.id, t.id); touched.add(t.id); missing.delete(m.id); continue;
      }
      const fb = get(m.fileRef);
      if (!fb) { if (!idMap.has(m.id)) { missing.add(m.id); const pd = { ...m, cover }; delete pd.coverRef; delete pd.fileRef; pending = pending.filter(x => x.id !== pd.id); pending.push(pd); await DB.put('pending', pd); } continue; }
      const { coverRef, fileRef, ...rest } = m, x = { ...rest, cover };
      if (byId.has(x.id)) x.id = uid();
      await DB.put('files', new Blob([fb], { type: x.type || 'audio/mpeg' }), x.id); await DB.put('songs', x);
      songs.push(x); byId.set(x.id, x); idMap.set(m.id, x.id); added.add(x.id); missing.delete(m.id);
    }
    for (const p of meta.playlists) {
      const items = p.items.map(it => { const nid = it.songId && idMap.get(it.songId); return { ...it, songId: nid && byId.has(nid) ? nid : null }; });
      const cb = get(p.coverRef), cover = cb ? new Blob([await cb.arrayBuffer()], { type: cb.type || 'image/jpeg' }) : null;
      let pl = playlists.find(x => x.id === p.id);
      const { coverRef, ...rest } = p;
      if (pl) Object.assign(pl, rest, { items, cover: cover || pl.cover || null }); else { pl = { ...rest, items, cover }; playlists.push(pl); }
      setCoverURL('pl' + pl.id, null); await DB.put('playlists', pl); pls++;
    }
    if (meta.listens?.length) { for (const l of meta.listens) await DB.put('listens', { ...l, s: idMap.get(l.s) || l.s });
      if (meta.wrapStart && meta.wrapStart < (+localStorage.getItem(WRAP_START) || Infinity)) localStorage.setItem(WRAP_START, meta.wrapStart); }
  }
  sortSongs(); await autoLink(); await inferGenres(); render(); updateNow(); $('#toast').hidden = true;
  if (bad && bad === files.length) { toast('Ese archivo no es un respaldo de Mi Música', 4000); return; }
  const upd = [...touched].filter(id => !added.has(id)).length;
  openDialog(`<h3>Respaldo restaurado</h3><div class="qSum">
    <span><b>${added.size}</b>canciones recuperadas</span><span><b>${upd}</b>canciones actualizadas</span><span><b>${playlists.length}</b>playlists</span></div>
    ${missing.size ? `<p>${missing.size === 1 ? '1 canción' : missing.size + ' canciones'} del respaldo no ${missing.size === 1 ? 'está' : 'están'} en tu teléfono (era un respaldo ligero o falta una parte). En tus playlists quedan marcadas como «Falta»: cuando las vuelvas a agregar, se acomodan solas con su portada y su letra.</p>` : ''}
    ${bad ? `<p>${bad} archivo${bad === 1 ? '' : 's'} no era${bad === 1 ? '' : 'n'} un respaldo de Mi Música.</p>` : ''}
    <div class="dlgBtns"><button class="pill acc" value="ok">Listo</button></div>`);
}

/* ---------- tu año en Mi Música (resumen anual) ---------- */
// Cada vez que escuchas algo se guarda: qué canción, cuándo y cuántos segundos. Empieza a contar el día que llega esta función.
const WRAP_START = 'mm-wrapStart';
if (!localStorage.getItem(WRAP_START)) localStorage.setItem(WRAP_START, Date.now());
let L = null, lastT = null;
function listenTick() {
  const s = cur(); if (audio.paused || !s) { lastT = null; return; }
  const t = audio.currentTime;
  if (lastT != null) { const d = t - lastT;
    if (d > 0 && d < 3) { if (!L || L.s !== s.id) { endListen(false); L = { k: uid(), t: Date.now(), s: s.id, ti: s.title, ar: mainArtist(s), al: s.album || '', ge: s.genre || '', sec: 0, saved: 0, end: false }; }
      L.sec += d; if (L.sec - L.saved >= 15) saveListen(); } }
  lastT = t;
}
function saveListen() { if (!L || L.sec < 5) return; L.saved = L.sec; const { saved, ...r } = L; r.sec = Math.round(r.sec); DB.put('listens', r).catch(() => {}); }
function endListen(done) { if (L) { if (done) L.end = true; saveListen(); } L = null; lastT = null; }
document.addEventListener('visibilitychange', () => { if (document.hidden) saveListen(); });
addEventListener('pagehide', saveListen);

const DAY = 864e5, YEAR = 365 * DAY;
const wrapStart = () => +localStorage.getItem(WRAP_START) || Date.now();
const dFmt = (t, y) => new Date(t).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', ...(y ? { year: 'numeric' } : {}) });
function wrapPeriods() { const st = wrapStart(), out = [];
  for (let a = st; a < Date.now(); a += YEAR) out.push({ from: a, to: a + YEAR, done: a + YEAR <= Date.now() });
  return out.length ? out : [{ from: st, to: st + YEAR, done: false }]; }
const dayKey = t => { const d = new Date(t); return d.getFullYear() * 1e4 + (d.getMonth() + 1) * 100 + d.getDate(); };
const topBy = (m, n = 5) => [...m.entries()].sort((a, b) => b[1].v - a[1].v || b[1].n - a[1].n).slice(0, n);
function bump(m, k, v, extra) { if (!k) return; const o = m.get(k) || m.set(k, { v: 0, n: 0, ...extra }).get(k); o.v += v; o.n++; }
function wrapStats(ls, per) {
  ls = ls.filter(l => l.t >= per.from && l.t < per.to).sort((a, b) => a.t - b.t);
  const St = { per, mins: 0, plays: 0, n: ls.length, span: Math.max(1, Math.ceil((Math.min(Date.now(), per.to) - per.from) / DAY)) };
  if (!ls.length) return St;
  const songsM = new Map(), arts = new Map(), albs = new Map(), gens = new Map(), days = new Map(), hours = new Array(24).fill(0), wd = new Array(7).fill(0), months = new Map(), skips = new Map(), sameDay = new Map(), langs = { es: 0, en: 0 };
  for (const l of ls) { const m = l.sec / 60, played = l.end || l.sec >= 30, s = byId.get(l.s); St.mins += m; if (played) St.plays++;
    const ar = s ? mainArtist(s) : l.ar, al = s?.album || l.al, ge = s?.genre || l.ge, h = new Date(l.t);
    bump(songsM, l.s, played ? 1 : 0, { ti: s?.title || l.ti, ar, mins: 0 }); songsM.get(l.s).mins += m;
    bump(arts, norm(ar), m, { name: ar, sid: l.s }); if (al) bump(albs, norm(al) + '|' + norm(ar), m, { name: al, ar, sid: l.s }); if (ge) bump(gens, ge, m, { name: ge });
    bump(days, dayKey(l.t), m, { t: l.t }); hours[h.getHours()] += m; wd[h.getDay()] += m; bump(months, h.getFullYear() * 100 + h.getMonth(), m, { t: l.t });
    if (!played) bump(skips, l.s, 1, { ti: s?.title || l.ti, ar }); if (played) bump(sameDay, dayKey(l.t) + '|' + l.s, 1, { t: l.t, s: l.s, ti: s?.title || l.ti, ar });
    if (s) { const lg = songLang(s); if (lg === 'es' || lg === 'en') langs[lg] += m; } }
  St.topSongs = topBy(songsM).filter(x => x[1].v > 0).map(([id, o]) => ({ id, ...o }));
  St.topArts = topBy(arts).map(([, o]) => o); St.topAlbs = topBy(albs, 3).map(([, o]) => o); St.topGens = topBy(gens, 5).map(([, o]) => o);
  St.nSongs = songsM.size; St.nArts = arts.size; St.daysOn = days.size;
  const span = Math.max(1, Math.ceil((Math.min(Date.now(), per.to) - per.from) / DAY)); St.span = span;
  const ks = [...days.keys()].sort((a, b) => a - b); let best = 1, run = 1;   // racha de días seguidos
  for (let i = 1; i < ks.length; i++) { const a = new Date(days.get(ks[i - 1]).t), b = new Date(days.get(ks[i]).t); a.setHours(12, 0, 0, 0); b.setHours(12, 0, 0, 0);
    run = Math.round((b - a) / DAY) === 1 ? run + 1 : 1; best = Math.max(best, run); } St.streak = ks.length ? best : 0;
  St.bigDay = topBy(days, 1)[0]?.[1];
  const parts = [['madrugada', 0, 6], ['mañana', 6, 12], ['tarde', 12, 19], ['noche', 19, 24]].map(([n, a, b]) => ({ n, v: hours.slice(a, b).reduce((x, y) => x + y, 0) }));
  St.partOfDay = parts.sort((a, b) => b.v - a.v)[0].n; St.peakHour = hours.indexOf(Math.max(...hours));
  St.weekday = ['domingos', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados'][wd.indexOf(Math.max(...wd))];
  St.topMonth = months.size > 1 ? topBy(months, 1)[0][1] : null;
  St.skip = topBy(skips, 1)[0]?.[1]; if (St.skip && St.skip.v < 3) St.skip = null;
  St.loop = topBy(sameDay, 1)[0]?.[1]; if (St.loop && St.loop.v < 3) St.loop = null;
  St.first = ls[0]; St.firstSong = byId.get(ls[0].s);
  St.newSongs = songs.filter(x => x.added >= per.from && x.added < per.to).length;
  const lt = langs.es + langs.en; St.langEs = lt > 5 ? Math.round(langs.es / lt * 100) : null;
  return St;
}
const PERSONA = { madrugada: ['Alma de madrugada', 'Cuando todos duermen, tú le subes el volumen.'], mañana: ['Arranque musical', 'Tus mañanas empiezan con soundtrack.'],
  tarde: ['Tardes con ritmo', 'Tu música se enciende en la tarde.'], noche: ['Corazón nocturno', 'La noche es cuando más te acompaña tu música.'] };
const nf = n => Math.round(n).toLocaleString('es-MX');
let wrapCache = null;
async function getWrap(pi) { const per = wrapPeriods()[pi]; let ls = []; try { ls = await DB.all('listens'); } catch {} return wrapStats(ls, per); }
function wrapCardHTML() {
  const ps = wrapPeriods(), last = ps.at(-1), prevDone = ps.filter(p => p.done).at(-1);
  const left = Math.max(0, Math.ceil((last.to - Date.now()) / DAY));
  return `<button class="wrapCard" data-act="wrapOpen" data-p="${ps.length - 1}"><span class="wrapGlow"></span>
    <small>Tu año en Mi Música</small><b>${dFmt(last.from)} – ${dFmt(last.to, true)}</b>
    <span>${left ? `Faltan ${left} día${left === 1 ? '' : 's'} para el resumen completo · tócalo para ver cómo vas` : 'Tu resumen está listo'}</span></button>
    ${prevDone && prevDone !== last ? `<button class="pill" data-act="wrapOpen" data-p="${ps.indexOf(prevDone)}" style="margin:0 16px 8px">Ver tu año ${dFmt(prevDone.from)} – ${dFmt(prevDone.to, true)}</button>` : ''}`;
}
/* las diapositivas */
const cov = (id, cls = '') => { const s = byId.get(id); return s ? artFor(s, cls) : `<span class="art ${cls}"></span>`; };
function wrapSlides(St) {
  const P0 = St.per, sl = [], fin = P0.done ? 'tu año' : 'tu año hasta hoy';
  sl.push({ c: 'w1', h: `<small>${dFmt(P0.from, true)} – ${P0.done ? dFmt(P0.to, true) : 'hoy'}</small><h1>Tu año en<br>Mi Música</h1><p>${P0.done ? 'Así sonó tu año.' : `Vas ${St.span} día${St.span === 1 ? '' : 's'} de 365. Así va sonando ${fin}.`}</p><p class="hint">Toca para continuar</p>` });
  if (St.mins < 1) { sl.push({ c: 'w2', h: `<h2>Aún no hay suficiente música</h2><p>Cada canción que escuches desde hoy cuenta. Vuelve en unos días y aquí verás tus canciones, artistas y momentos favoritos.</p>` }); return sl; }
  const hrs = St.mins / 60;
  sl.push({ c: 'w2', h: `<p>Escuchaste</p><div class="big" data-count="${Math.round(St.mins)}">${nf(St.mins)}</div><p>minutos de música</p>
    <p class="sub">${hrs >= 24 ? `Eso es más de ${Math.floor(hrs / 24)} día${hrs >= 48 ? 's' : ''} completo${hrs >= 48 ? 's' : ''} sin parar.` : hrs >= 2 ? `Como ${Math.round(hrs / 2)} película${hrs >= 4 ? 's' : ''} seguidas.` : 'Y apenas vamos empezando.'} ${St.plays} canciones escuchadas, ${St.nSongs} distintas.</p>` });
  if (St.topSongs[0]) { const t = St.topSongs[0];
    sl.push({ c: 'w3', h: `<p>Tu canción del año</p>${cov(t.id, 'wcov')}<h2>${esc(t.ti)}</h2><p>${esc(t.ar)}</p><p class="sub">La escuchaste ${t.v} ${t.v === 1 ? 'vez' : 'veces'} · ${nf(t.mins)} min</p>` }); }
  if (St.topSongs.length > 1) sl.push({ c: 'w4', h: `<p>Tus canciones más escuchadas</p><ol class="wlist">${St.topSongs.map((t, i) => `<li><span class="n">${i + 1}</span>${cov(t.id)}<span class="txt"><b>${esc(t.ti)}</b><small>${esc(t.ar)} · ${t.v} ${t.v === 1 ? 'vez' : 'veces'}</small></span></li>`).join('')}</ol>
    <button class="pill acc" data-w="playTop">▶ Escuchar tu top</button>` });
  if (St.topArts[0]) { const a = St.topArts[0];
    sl.push({ c: 'w5', h: `<p>Tu artista del año</p>${cov(a.sid, 'wcov round')}<h2>${esc(a.name)}</h2><p class="sub">${nf(a.v)} minutos juntos${St.nArts > 1 ? ` · de ${St.nArts} artistas que escuchaste` : ''}</p>` });
    if (St.topArts.length > 1) sl.push({ c: 'w6', h: `<p>Tus artistas favoritos</p><ol class="wlist">${St.topArts.map((a, i) => `<li><span class="n">${i + 1}</span>${cov(a.sid, 'round')}<span class="txt"><b>${esc(a.name)}</b><small>${nf(a.v)} min</small></span></li>`).join('')}</ol>` }); }
  if (St.topGens.length) { const mx = St.topGens[0].v;
    sl.push({ c: 'w7', h: `<p>Tus géneros</p><h2>${esc(St.topGens[0].name)}</h2><div class="wbars">${St.topGens.map(g => `<div><span>${esc(g.name)}</span><i style="--w:${Math.max(6, g.v / mx * 100)}%"></i></div>`).join('')}</div>${St.langEs != null ? `<p class="sub">${St.langEs}% en español · ${100 - St.langEs}% en inglés</p>` : ''}` }); }
  if (St.topAlbs[0]) { const a = St.topAlbs[0]; sl.push({ c: 'w3', h: `<p>Tu álbum del año</p>${cov(a.sid, 'wcov')}<h2>${esc(a.name)}</h2><p>${esc(a.ar)}</p><p class="sub">${nf(a.v)} minutos</p>` }); }
  const pe = PERSONA[St.partOfDay];
  sl.push({ c: 'w8', h: `<p>Tu momento</p><h2>${pe[0]}</h2><p>${pe[1]}</p><p class="sub">Tu hora favorita: ${St.peakHour}:00 · Escuchas más los ${St.weekday}.</p>` });
  sl.push({ c: 'w2', h: `<p>Constancia</p><div class="big" data-count="${St.daysOn}">${St.daysOn}</div><p>día${St.daysOn === 1 ? '' : 's'} con música${St.span > 1 ? ` de ${St.span}` : ''}</p>
    <p class="sub">${St.streak > 1 ? `Tu mejor racha: ${St.streak} días seguidos.` : ''} ${St.bigDay ? `Tu día más musical: ${dFmt(St.bigDay.t)}, con ${nf(St.bigDay.v)} minutos.` : ''}${St.topMonth ? ` Tu mes: ${new Date(St.topMonth.t).toLocaleDateString('es-MX', { month: 'long' })}.` : ''}</p>` });
  const facts = [];
  if (St.loop) facts.push(`Un día escuchaste <b>${esc(St.loop.ti)}</b> ${St.loop.v} veces en un solo día. Se entiende.`);
  if (St.skip) facts.push(`La que más saltaste: <b>${esc(St.skip.ti)}</b> (${St.skip.v} veces). ¿Le damos otra oportunidad?`);
  if (St.newSongs) facts.push(`Agregaste <b>${St.newSongs}</b> canciones nuevas a tu biblioteca.`);
  if (St.firstSong) facts.push(`Todo empezó con <b>${esc(St.firstSong.title)}</b> el ${dFmt(St.first.t)}.`);
  if (facts.length) sl.push({ c: 'w4', h: `<p>Datos curiosos</p><ul class="wfacts">${facts.map(f => `<li>${f}</li>`).join('')}</ul>` });
  sl.push({ c: 'w9', h: `<p>${P0.done ? 'Tu año' : 'Tu año hasta hoy'}</p><canvas id="wShare" width="1080" height="1350"></canvas>
    <div class="wbtns"><button class="pill acc" data-w="share">Compartir</button><button class="pill" data-w="mkpl">Crear playlist con tu top</button></div>` });
  return sl;
}
let W = null;
async function openWrap(pi) {
  const St = await getWrap(pi); const sl = wrapSlides(St); W = { St, sl, i: 0 };
  const el = $('#wrap'); el.hidden = false; document.body.style.overflow = 'hidden';
  el.innerHTML = `<div class="wbar">${sl.map(() => '<i></i>').join('')}</div><button class="icon wclose" data-w="close" aria-label="Cerrar"><svg><use href="#i-x"/></svg></button><div class="wstage"></div>`;
  showSlide(0);
}
function closeWrap() { $('#wrap').hidden = true; $('#wrap').innerHTML = ''; document.body.style.overflow = ''; W = null; }
function showSlide(i) {
  if (!W) return; if (i < 0) i = 0; if (i >= W.sl.length) return closeWrap(); W.i = i;
  const el = $('#wrap'), s = W.sl[i]; el.className = 'wrap ' + s.c;
  el.querySelectorAll('.wbar i').forEach((b, k) => b.className = k < i ? 'on' : k === i ? 'now' : '');
  const st = el.querySelector('.wstage'); st.innerHTML = `<div class="wslide">${s.h}</div>`;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  for (const c of st.querySelectorAll('[data-count]')) { const to = +c.dataset.count; if (reduce || to < 10) continue; const t0 = performance.now();
    const f = now => { const k = Math.min(1, (now - t0) / 1200); c.textContent = nf(to * (1 - Math.pow(1 - k, 3))); if (k < 1 && c.isConnected) requestAnimationFrame(f); }; requestAnimationFrame(f); }
  if (st.querySelector('#wShare')) drawShare(st.querySelector('#wShare'), W.St);
}
function imgOf(id) { const s = byId.get(id); if (!s?.cover) return Promise.resolve(null);
  return new Promise(r => { const im = new Image(); im.onload = () => r(im); im.onerror = () => r(null); im.src = coverURL.get(s.id) || URL.createObjectURL(s.cover); }); }
async function drawShare(c, St) {
  const g = c.getContext('2d'), W0 = c.width, H = c.height;
  const bg = g.createLinearGradient(0, 0, W0, H); bg.addColorStop(0, '#0f5a5c'); bg.addColorStop(.55, '#123a3f'); bg.addColorStop(1, '#5a3a2c'); g.fillStyle = bg; g.fillRect(0, 0, W0, H);
  const glow = g.createRadialGradient(W0 * .85, 120, 20, W0 * .85, 120, 520); glow.addColorStop(0, '#ffbf8f88'); glow.addColorStop(1, '#ffbf8f00'); g.fillStyle = glow; g.fillRect(0, 0, W0, H);
  const font = (w, s) => `${w} ${s}px -apple-system, "SF Pro Display", "Helvetica Neue", Arial, sans-serif`;
  const fit = (t, max) => { let x = t; while (g.measureText(x).width > max && x.length > 1) x = x.slice(0, -2) + '…'; return x; };
  g.fillStyle = '#eefcf9'; g.font = font(600, 34); g.fillText(St.per.done ? 'MI AÑO EN MI MÚSICA' : 'MI AÑO EN MI MÚSICA · HASTA HOY', 72, 110);
  g.font = font(400, 30); g.fillStyle = '#cfe9e4'; g.fillText(`${dFmt(St.per.from, true)} – ${St.per.done ? dFmt(St.per.to, true) : dFmt(Date.now(), true)}`, 72, 156);
  const im = St.topSongs?.[0] ? await imgOf(St.topSongs[0].id) : null; let y = 210;
  if (im) { g.save(); const r = 28, x = 72, s = 420; g.beginPath(); g.roundRect ? g.roundRect(x, y, s, s, r) : g.rect(x, y, s, s); g.clip(); g.drawImage(im, x, y, s, s); g.restore(); }
  else { const gg = g.createLinearGradient(72, y, 492, y + 420); gg.addColorStop(0, '#3fdcc4'); gg.addColorStop(1, '#ffbf8f'); g.fillStyle = gg; g.fillRect(72, y, 420, 420); }
  g.fillStyle = '#eefcf9'; g.font = font(500, 30); g.fillText('Minutos escuchados', 540, y + 50); g.font = font(800, 110); g.fillText(nf(St.mins || 0), 540, y + 160);
  g.font = font(500, 30); g.fillText('Género favorito', 540, y + 250); g.font = font(800, 54); g.fillText(fit(St.topGens?.[0]?.name || '—', 470), 540, y + 315);
  g.font = font(500, 30); g.fillText('Tu momento', 540, y + 375); g.font = font(700, 38); g.fillText(fit(PERSONA[St.partOfDay || 'noche'][0], 470), 540, y + 420);
  y += 520;
  const col = (title, list, x) => { g.fillStyle = '#cfe9e4'; g.font = font(600, 32); g.fillText(title, x, y);
    list.slice(0, 5).forEach((t, i) => { g.fillStyle = '#eefcf9'; g.font = font(800, 40); g.fillText(String(i + 1), x, y + 80 + i * 78); g.font = font(600, 38); g.fillText(fit(t, 400), x + 46, y + 80 + i * 78); }); };
  col('Top canciones', (St.topSongs || []).map(t => t.ti), 72); col('Top artistas', (St.topArts || []).map(a => a.name), 560);
  g.fillStyle = '#9fd8cf'; g.font = font(600, 30); g.fillText('Mi Música', 72, H - 70);
}
async function wrapAction(a) {
  const St = W?.St; if (!St) return;
  if (a === 'close') return closeWrap();
  if (a === 'playTop') { const ids = St.topSongs.map(t => t.id).filter(id => byId.has(id)); if (ids.length) playQueue(ids, 0, 'Tu top del año', false); return; }
  if (a === 'mkpl') { const name = 'Mi top ' + dFmt(St.per.from) + ' – ' + (St.per.done ? dFmt(St.per.to, true) : 'hoy');
    const ls = (await DB.all('listens')).filter(l => l.t >= St.per.from && l.t < St.per.to), m = new Map();
    for (const l of ls) if ((l.end || l.sec >= 30) && byId.has(l.s)) m.set(l.s, (m.get(l.s) || 0) + 1);
    const ids = [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 50).map(x => x[0]); if (!ids.length) return toast('Aún no hay canciones en tu top');
    const p = { id: uid(), name, items: ids.map(id => ({ songId: id, title: byId.get(id).title, artist: byId.get(id).artist })), created: Date.now() };
    playlists.push(p); await DB.put('playlists', p); toast(`Playlist «${name}» creada con ${ids.length} canciones`, 3000); return; }
  if (a === 'share') { const c = $('#wShare'); const blob = await new Promise(r => c.toBlob(r, 'image/png')); const f = new File([blob], 'mi-ano-en-mi-musica.png', { type: 'image/png' });
    if (navigator.canShare?.({ files: [f] })) { try { await navigator.share({ files: [f], title: 'Mi año en Mi Música' }); } catch {} }
    else { const u = URL.createObjectURL(blob), l = document.createElement('a'); l.href = u; l.download = f.name; l.click(); setTimeout(() => URL.revokeObjectURL(u), 4000); } }
}
$('#wrap').addEventListener('click', e => {
  const b = e.target.closest('[data-w]'); if (b) { e.stopPropagation(); return wrapAction(b.dataset.w); }
  if (e.target.closest('canvas')) return;
  const x = e.clientX / innerWidth; showSlide(W.i + (x < .3 ? -1 : 1));
});
addEventListener('keydown', e => { if (!W) return; if (e.key === 'ArrowRight') showSlide(W.i + 1); else if (e.key === 'ArrowLeft') showSlide(W.i - 1); else if (e.key === 'Escape') closeWrap(); });

/* ---------- recomendaciones para comprar ---------- */
// 1. Tu perfil: cada artista pesa por cuántas canciones tienes y cuántas veces las escuchas.
// 2. Deezer da los artistas parecidos a cada uno; un artista sugerido sube si se parece a varios de tus favoritos.
// 3. De esos artistas, sus canciones más escuchadas. De tus artistas, sus éxitos que aún no tienes.
// 4. iTunes: qué canciones le faltan a tus álbumes.
// Se guarda en el teléfono; se actualiza cuando agregas música o tocas «Actualizar».
const REC = 'mm-recs', REC_NO = 'mm-recNo', DZ_IDS = 'mm-dzIds';
const lsGet = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
let recs = lsGet(REC, null), recBusy = false, recNo = new Set(lsGet(REC_NO, []));
let jpN = 0;
function jsonp(url, ms = 12000) {   // Deezer no permite fetch desde otra página, pero sí JSONP
  return new Promise((ok, ko) => {
    const cb = '__dz' + (++jpN) + Date.now().toString(36), sc = document.createElement('script');
    const fin = () => { clearTimeout(t); delete window[cb]; sc.remove(); };
    const t = setTimeout(() => { fin(); ko(new Error('timeout')); }, ms);
    window[cb] = d => { fin(); d && d.error ? ko(new Error(d.error.message || 'deezer')) : ok(d || {}); };
    sc.onerror = () => { fin(); ko(new Error('net')); };
    sc.src = url + (url.includes('?') ? '&' : '?') + 'output=jsonp&callback=' + cb; document.head.appendChild(sc);
  });
}
const dz = async path => { for (let i = 0; i < 3; i++) { try { return await jsonp('https://api.deezer.com' + path); } catch (e) { if (i === 2) throw e; await sleep(1200 * (i + 1)); } } };
async function pool(items, n, fn) { let k = 0; await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (k < items.length) { const it = items[k++]; try { await fn(it); } catch {} } })); }
const tKey = (title, artist) => norm(cleanTitle(title)).replace(/[^a-z0-9]/g, '') + '|' + norm(firstArtist(artist)).replace(/[^a-z0-9]/g, '');
const recTitle = t => cleanTitle(t).replace(/\s*[(\[][^)\]]*\b(remaster(ed)?|version|versión|mono|stereo|edit)\b[^)\]]*[)\]]/ig, '').trim();
const dzTrack = x => ({ dz: x.id, title: recTitle(x.title_short || x.title), artist: x.artist?.name || '', album: x.album?.title || '', cover: x.album?.cover_medium || '', preview: x.preview || '', key: tKey(x.title_short || x.title, x.artist?.name) });
const libSig = () => songs.length + ':' + songs.reduce((t, x) => t + x.id.length, 0);
function recProfile() {
  const own = new Map();
  for (const x of songs) { const a = mainArtist(x); if (!a || /desconocid/i.test(a)) continue; const k = norm(a);
    if (!own.has(k)) own.set(k, { name: a, w: 0, n: 0 }); const o = own.get(k); o.n++; o.w += 1 + Math.min(plays[x.id] || 0, 20) * .3; }
  return own;
}
async function buildRecs(step) {
  const own = recProfile(), ownT = new Set(songs.map(x => tKey(x.title, x.artist)));
  const top = [...own.values()].sort((a, b) => b.w - a.w).slice(0, 14), ids = lsGet(DZ_IDS, {});
  step('Conociendo tus artistas…');
  await pool(top, 3, async a => { const k = norm(a.name);
    if (ids[k] == null) { const r = await dz(`/search/artist?q=${encodeURIComponent(a.name)}&limit=5`);
      const m = (r.data || []).find(x => norm(x.name) === k) || (r.data || []).find(x => norm(x.name).replace(/^the /, '') === k.replace(/^the /, ''));
      ids[k] = m ? m.id : 0; }
    a.id = ids[k]; });
  lsSet(DZ_IDS, ids);
  const known = top.filter(a => a.id); if (!known.length) throw new Error('noartists');
  step('Buscando artistas parecidos…');
  const cand = new Map();
  await pool(known, 3, async a => { const r = await dz(`/artist/${a.id}/related?limit=25`);
    (r.data || []).forEach((x, i) => { const k = norm(x.name); if (own.has(k) || recNo.has('a:' + k)) return;
      if (!cand.has(k)) cand.set(k, { id: x.id, name: x.name, pic: x.picture_medium || '', fans: x.nb_fan || 0, score: 0, because: [] });
      const c = cand.get(k); c.score += a.w * (1 - i / 30); c.because.push(a.name); }); });
  const artists = [...cand.values()].map(c => (c.score *= 1 + .4 * (c.because.length - 1), c)).sort((a, b) => b.score - a.score).slice(0, 12);
  step('Eligiendo canciones…');
  await pool(artists, 3, async c => { const r = await dz(`/artist/${c.id}/top?limit=6`); const seen = new Set();
    c.top = (r.data || []).map(dzTrack).filter(t => !seen.has(t.key) && seen.add(t.key)).slice(0, 5); });
  await pool(known.slice(0, 8), 3, async a => { const r = await dz(`/artist/${a.id}/top?limit=20`); const seen = new Set();
    a.more = (r.data || []).map(dzTrack).filter(t => norm(t.artist) === norm(a.name) || norm(firstArtist(t.artist)) === norm(a.name)).filter(t => !ownT.has(t.key) && !seen.has(t.key) && seen.add(t.key)).slice(0, 3); });
  // mezcla: una de un artista nuevo, una más de los tuyos…
  const fromNew = artists.filter(c => c.top?.length).map(c => ({ ...c.top[0], why: 'Porque escuchas ' + c.because.slice(0, 2).join(' y ') }));
  const fromOwn = known.slice(0, 8).flatMap(a => (a.more || []).map((t, i) => ({ ...t, why: 'Más de ' + a.name, r: i }))).sort((a, b) => a.r - b.r);
  const tracks = [], seenT = new Set(); for (let i = 0; tracks.length < 20 && (i < fromNew.length || i < fromOwn.length); i++)
    for (const t of [fromNew[i], fromOwn[i]]) if (t && !seenT.has(t.key) && !recNo.has('t:' + t.key)) { seenT.add(t.key); tracks.push(t); }
  step('Revisando tus álbumes…');
  const albums = [];
  const myAl = getAlbums().filter(a => a.songs.length >= 1 && !/desconocid|varios/i.test(a.artist)).sort((a, b) => b.songs.length - a.songs.length).slice(0, 10);
  for (const al of myAl) { try {
    const hit = bestMatch(await itunes(al.artist + ' ' + cleanAlbum(al.name), 'album'), { title: '', artist: al.artist, album: al.name }, true); if (!hit) continue;
    const r = (await getJSON(`https://itunes.apple.com/lookup?id=${hit.collectionId}&entity=song&country=MX`))?.results || [];
    const tr = r.filter(x => x.wrapperType === 'track'); const have = new Set(al.songs.map(x => norm(cleanTitle(x.title)).replace(/[^a-z0-9]/g, '')));
    const miss = tr.filter(x => !have.has(norm(cleanTitle(x.trackName)).replace(/[^a-z0-9]/g, '')));
    if (!miss.length || miss.length === tr.length) continue;
    albums.push({ key: al.key, title: al.name, artist: al.artist, cover: (hit.artworkUrl100 || '').replace('100x100bb', '300x300bb'), have: tr.length - miss.length, total: tr.length,
      price: hit.collectionPrice, cur: hit.currency, itunes: hit.collectionViewUrl,
      missing: miss.map(x => ({ title: x.trackName, artist: x.artistName, album: al.name, price: x.trackPrice, cur: x.currency, itunes: x.trackViewUrl, preview: x.previewUrl, key: tKey(x.trackName, x.artistName) })) });
  } catch {} }
  return { at: Date.now(), sig: libSig(), basis: known.slice(0, 5).map(a => a.name), artists, tracks, albums };
}
async function loadRecs(force) {
  if (recBusy) return; if (!navigator.onLine) { toast('Necesitas internet para buscar recomendaciones'); return; }
  recBusy = true; const st = m => { const e = $('#recStep'); if (e) e.textContent = m; };
  if (view.tab === 'recs') render();
  try { recs = await buildRecs(st); lsSet(REC, recs); }
  catch (e) { toast(e.message === 'noartists' ? 'No reconocí a tus artistas. Revisa que tus canciones tengan artista.' : 'No pude conectarme. Intenta de nuevo.'); }
  recBusy = false; if (view.tab === 'recs') render();
}
const money = (p, c) => p > 0 ? new Intl.NumberFormat('es-MX', { style: 'currency', currency: c || 'MXN' }).format(p) : '';
const recCover = (url, cls = '') => `<span class="art ${cls}" style="background-image:url('${esc(url)}')"></span>`;
function recRow(t, i, list) {
  return `<li class="row recRow" data-r="t" data-l="${list}" data-i="${i}">${recCover(t.cover)}
    <span class="txt"><b>${esc(t.title)}</b><small>${esc(t.artist)}${t.why ? ' · ' + esc(t.why) : t.price ? ' · ' + money(t.price, t.cur) : ''}</small></span>
    <button class="icon" data-rb="prev" aria-label="Escuchar 30 segundos"><svg><use href="#i-play"/></svg></button>
    <button class="icon" data-rb="buy" aria-label="Comprar"><svg><use href="#i-cart"/></svg></button></li>`;
}
function recsHTML() {
  if (recBusy) return `<div class="empty"><h2>Buscando música para ti…</h2><p id="recStep">Empezando…</p><div class="spin"></div></div>`;
  if (!songs.length) return `<div class="empty"><h2>Primero agrega música</h2><p>Las recomendaciones salen de las canciones que ya tienes.</p></div>`;
  if (!recs) return `<div class="empty"><h2>Música para comprar</h2><p>Reviso tus artistas y lo que más escuchas, busco artistas parecidos y te digo qué canciones y álbumes te faltan. Necesita internet una vez; luego se queda guardado.</p><button class="pill acc" data-act="recGo">Buscar recomendaciones</button></div>`;
  const old = recs.sig !== libSig();
  return `<p class="count">Basado en ${esc(recs.basis.join(', '))}${recs.basis.length >= 5 ? ' y más' : ''}. Toca ▶ para escuchar 30 segundos.</p>
    ${old ? `<div class="bkCard"><span><b>Agregaste música nueva</b><small>Actualiza para que las sugerencias la tomen en cuenta.</small></span><button class="pill acc" data-act="recGo">Actualizar</button></div>` : ''}
    ${recs.artists.length ? `<h3 class="sec">Artistas que te pueden gustar</h3><div class="recArts">${recs.artists.filter(a => !recNo.has('a:' + norm(a.name))).map((a, i) =>
      `<button class="recArt" data-r="a" data-i="${recs.artists.indexOf(a)}"><span class="art round" style="background-image:url('${esc(a.pic)}')"></span><b>${esc(a.name)}</b><small>Como ${esc(a.because.slice(0, 2).join(' y '))}</small></button>`).join('')}</div>` : ''}
    ${recs.tracks.length ? `<h3 class="sec">Canciones para ti</h3><ul class="list">${recs.tracks.map((t, i) => recNo.has('t:' + t.key) ? '' : recRow(t, i, 'tracks')).join('')}</ul>` : ''}
    ${recs.albums.length ? `<h3 class="sec">Completa tus álbumes</h3><div class="alGrid row1">${recs.albums.map((a, i) =>
      `<button class="recAl" data-r="al" data-i="${i}">${recCover(a.cover)}<b>${esc(a.title)}</b><small>Tienes ${a.have} de ${a.total} · faltan ${a.total - a.have}</small></button>`).join('')}</div>` : ''}
    <p class="count recFoot">Actualizado ${new Date(recs.at).toLocaleDateString('es-MX', { day: 'numeric', month: 'short' })} · Datos: Deezer e iTunes.</p>
    <div class="bar"><button class="pill" data-act="recGo">Actualizar recomendaciones</button>${recNo.size ? '<button class="pill" data-act="recReset">Volver a mostrar descartadas</button>' : ''}</div>`;
}
/* escuchar 30 segundos */
const prevAudio = new Audio(); let prevBtn = null;
function stopPreview() { prevAudio.pause(); if (prevBtn) prevBtn.querySelector('use').setAttribute('href', '#i-play'); prevBtn = null; }
prevAudio.addEventListener('ended', stopPreview);
async function playPreview(t, btn) {
  if (prevBtn === btn) return stopPreview(); stopPreview();
  if (!navigator.onLine) return toast('Necesitas internet para escuchar la muestra');
  if (!audio.paused) userPause();
  prevBtn = btn; btn.querySelector('use').setAttribute('href', '#i-pause');
  const go = async url => { prevAudio.src = url; await prevAudio.play(); };
  try { if (!t.preview) throw 0; await go(t.preview); }
  catch { try {   // las muestras de Deezer caducan: pido una nueva
    let url = '';
    if (t.dz) url = (await dz('/track/' + t.dz)).preview;
    if (!url) url = bestMatch(await itunes(t.artist + ' ' + t.title, 'song'), { title: t.title, artist: t.artist, album: '' })?.previewUrl;
    if (!url) throw 0; t.preview = url; if (prevBtn === btn) await go(url);
  } catch { if (prevBtn === btn) { stopPreview(); toast('No hay muestra para esta canción'); } } }
}
/* dónde comprar */
async function buyDialog(t, isAlbum) {
  const q = encodeURIComponent(`${t.artist} ${t.title}`);
  const v = await openDialog(`<h3>Comprar «${esc(t.title)}»</h3><p>${esc(t.artist)}${isAlbum ? ' · álbum completo' : ''}</p>
    <div class="buy">
      <a class="buyOpt" href="https://bandcamp.com/search?q=${q}&item_type=${isAlbum ? 'a' : 't'}" target="_blank" rel="noopener"><b>Bandcamp</b><small>Te da el archivo (MP3 o FLAC) para subirlo a Mi Música. La mayor parte del dinero va al artista.</small></a>
      <a class="buyOpt" href="https://www.qobuz.com/us-en/search?q=${q}" target="_blank" rel="noopener"><b>Qobuz</b><small>Descarga en alta calidad (FLAC/MP3) que puedes guardar en Archivos.</small></a>
      <a class="buyOpt" id="buyIt" href="https://music.apple.com/mx/search?term=${q}" target="_blank" rel="noopener"><b>iTunes Store <span id="buyPrice"></span></b><small>Ojo: lo que compras ahí se queda en la app Música; no se puede pasar a Mi Música.</small></a>
    </div>
    <div class="dlgBtns">${isAlbum ? '' : '<button class="pill danger" value="no">No me interesa</button>'}<button class="pill acc" type="button" data-close>Cerrar</button></div>`,
    async f => { // el enlace directo de iTunes con su precio
      let url = t.itunes, price = t.price, cur = t.cur;
      if (!url && navigator.onLine) try { const h = bestMatch(await itunes(t.artist + ' ' + t.title, 'song'), { title: t.title, artist: t.artist, album: t.album || '' }); if (h) { url = t.itunes = h.trackViewUrl; price = t.price = h.trackPrice; cur = t.cur = h.currency; } } catch {}
      const a = f.querySelector('#buyIt'); if (url && a) a.href = url.replace(/[?&]uo=\d+/, '') + (url.includes('?') ? '&' : '?') + 'app=itunes';
      const pe = f.querySelector('#buyPrice'); if (pe && price > 0) pe.textContent = '· ' + money(price, cur);
    });
  if (v === 'no') { recNo.add('t:' + t.key); lsSet(REC_NO, [...recNo]); render(); toast('Listo, no la vuelvo a sugerir'); }
}
async function artistDialog(a) {
  stopPreview();
  const v = await openDialog(`<h3>${esc(a.name)}</h3><p>Se parece a ${esc(a.because.join(', '))}${a.fans ? ` · ${a.fans.toLocaleString('es-MX')} fans` : ''}</p>
    <ul class="list dlgList">${(a.top || []).map((t, i) => recRow(t, i, 'x')).join('') || '<p>Sin canciones disponibles.</p>'}</ul>
    <div class="dlgBtns"><button class="pill danger" value="no">No me interesa</button><button class="pill acc" type="button" data-close>Cerrar</button></div>`,
    f => f.addEventListener('click', e => recClick(e, a.top || [])));
  stopPreview();
  if (v === 'no') { recNo.add('a:' + norm(a.name)); lsSet(REC_NO, [...recNo]); render(); toast('Listo, no lo vuelvo a sugerir'); }
}
async function albumRecDialog(al) {
  stopPreview();
  await openDialog(`<h3>${esc(al.title)}</h3><p>${esc(al.artist)} · tienes ${al.have} de ${al.total} canciones${al.price > 0 ? ` · álbum completo ${money(al.price, al.cur)}` : ''}</p>
    <ul class="list dlgList">${al.missing.map((t, i) => recRow(t, i, 'x')).join('')}</ul>
    <div class="dlgBtns"><button class="pill" type="button" id="buyAl">Comprar álbum</button><button class="pill acc" type="button" data-close>Cerrar</button></div>`,
    (f, d) => { f.addEventListener('click', e => recClick(e, al.missing));
      f.querySelector('#buyAl').onclick = () => { d.close(''); setTimeout(() => buyDialog({ title: al.title, artist: al.artist, itunes: al.itunes, price: al.price, cur: al.cur }, true), 50); }; });
  stopPreview();
}
function recClick(e, list) {
  const row = e.target.closest('[data-r]'); if (!row) return false;
  const i = +row.dataset.i, b = e.target.closest('[data-rb]');
  if (row.dataset.r === 'a') { artistDialog(recs.artists[i]); return true; }
  if (row.dataset.r === 'al') { albumRecDialog(recs.albums[i]); return true; }
  const t = (list || recs.tracks)[i]; if (!t) return true; e.preventDefault();
  if (b?.dataset.rb === 'buy') { if (e.target.closest('dialog')) { e.target.closest('dialog').close(''); setTimeout(() => buyDialog(t), 50); } else buyDialog(t); }
  else playPreview(t, row.querySelector('[data-rb=prev]'));
  return true;
}

/* ---------- importar canciones ---------- */
async function importFiles(files) {
  files = [...files]; if (!files.length) return;
  try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch {}
  let added = 0; const dups = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    toast(`Guardando ${i + 1} de ${files.length}…`, 0);
    try {
      const tags = await readTags(f), fn = fromFilename(f.name);
      const title = tags.title || fn.title, artist = tags.artist || fn.artist;
      const type = f.type || (/\.m4a$/i.test(f.name) ? 'audio/mp4' : 'audio/mpeg');
      const probe = { title, artist, fp: await fingerprint(f), duration: await getDuration(f) };
      const twin = songs.find(x => isDup(probe, x));
      if (twin) { dups.push([f.name, twin]); continue; }       // ya la tienes: no se sube
      const song = { id: uid(), fp: probe.fp, title, artist, album: tags.album || '', albumArtist: tags.albumArtist || '', track: parseInt(tags.track) || 0, genre: cleanGenre(tags.genre), cover: tags.cover || null, size: f.size, type,
        duration: probe.duration, added: Date.now() };
      song.q = await audioInfo(f, song.duration, song.cover ? song.cover.size : 0);
      await DB.put('files', new Blob([f], { type: song.type || f.type || 'audio/mpeg' }), song.id);
      await DB.put('songs', song);
      const pd = pending.find(x => isDup(x, song));        // ¿venía en un respaldo ligero? le regreso sus datos
      if (pd) { for (const k of KEEP) if (pd[k] !== undefined) song[k] = pd[k]; if (pd.cover) song.cover = pd.cover;
        for (const pl of playlists) { let ch = false; for (const it of pl.items) if (!it.songId && pl.items && (it.title === pd.title)) { it.songId = song.id; ch = true; } if (ch) await DB.put('playlists', pl); }
        await DB.put('songs', song); pending = pending.filter(x => x !== pd); await DB.del('pending', pd.id); }
      songs.push(song); byId.set(song.id, song); added++;
    } catch (e) { console.error(e); toast(`No se pudo guardar "${f.name}". ¿Te quedaste sin espacio?`, 4000); await new Promise(r => setTimeout(r, 1500)); }
  }
  sortSongs();
  for (const x of songs) if (!x.cover && x.album) { const y = sameAlbum(x).find(z => z.cover); if (y) { x.cover = y.cover; await DB.put('songs', x); } }
  const linked = await autoLink();
  await inferGenres();
  render();
  toast((added === 1 ? '1 canción agregada' : `${added} canciones agregadas`) + (linked ? `. ${linked} acomodada${linked === 1 ? '' : 's'} en tus playlists` : ''), 3500);
  if (dups.length) openDialog(`<h3>${dups.length === 1 ? 'Esta ya la tenías' : `Estas ${dups.length} ya las tenías`}</h3><p>No se subieron para que no haya repetidas.</p>
    <div class="choices">${dups.map(([n, t]) => `<label>${artFor(t, 'sm')}<span class="txt"><span>${esc(t.title)}</span><small>${esc(t.artist || '')} · archivo: ${esc(n)}</small></span></label>`).join('')}</div>
    <div class="dlgBtns"><button class="pill acc" value="ok">Entendido</button></div>`);
}

/* ---------- listas importadas (Spotify / Exportify / texto) ---------- */
function parseDelim(t, sep) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < t.length; i++) { const c = t[i];
    if (q) { if (c === '"') { if (t[i+1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"' && f === '') q = true;
    else if (c === sep) { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i+1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += c; }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim()));
}
function parseTrackList(text) {
  text = text.replace(/^﻿/, '').trim(); if (!text) return [];
  const first = text.split(/\r?\n/)[0];
  const sep = first.includes('\t') ? '\t' : (first.split(',').length > 2 || /track name|canci|artist/i.test(first)) && first.includes(',') ? ',' : first.includes(';') && /canci|artist|title/i.test(first) ? ';' : null;
  if (sep) {
    const rows = parseDelim(text, sep), head = rows[0].map(h => h.toLowerCase().trim());
    const find = (...res) => { for (const re of res) { const i = head.findIndex(h => re.test(h)); if (i > -1) return i; } return -1; };
    let ti = find(/track name/, /canci[oó]n/, /t[ií]tulo/, /^title$/, /^name$|nombre/), ai = find(/artist/), al = find(/album name/, /[aá]lbum/), di = find(/duraci/, /duration/);
    let body = rows.slice(1);
    if (ti < 0) { body = rows; const numFirst = /^\d+$/.test((rows[0][0] || '').trim()); ti = numFirst ? 1 : 0; ai = ti + 1; al = ti + 2; }
    const toSec = v => { v = (v || '').trim(); if (/^\d+:\d{2}$/.test(v)) { const [m, s2] = v.split(':'); return +m * 60 + +s2; } return /^\d{5,}$/.test(v) ? Math.round(v / 1000) : 0; };
    return body.map(r => ({ title: (r[ti] || '').trim(), artist: (r[ai] || '').split(/\s*[;,]\s*/)[0].trim(), album: (r[al] || '').trim(), dur: di > -1 ? toSec(r[di]) : 0 })).filter(x => x.title);
  }
  return text.split(/\r?\n/).map(l => l.replace(/^\s*\d{1,4}\s*[.)\-:]\s*/, '').trim()).filter(Boolean).map(l => {
    const p = l.split(/\s+[-–—]\s+/);
    return p.length > 1 ? { artist: p[0].trim(), title: p.slice(1).join(' - ').trim(), album: '' } : { title: l, artist: '', album: '' };
  });
}
function matches(s, it) {
  const st = norm(s.title), sa = norm(s.artist), t = norm(it.title), a = norm(it.artist);
  if (!t) return false;
  const artistOk = x => !a || !x || x.includes(a) || a.includes(x);
  if (st === t && artistOk(sa)) return true;
  if (a && st === a && (!sa || sa.includes(t) || t.includes(sa))) return true;          // invertido "Canción - Artista"
  const full = st + ' ' + sa;
  return t.length >= 4 && full.includes(t) && (!a || full.includes(a));
}
function findSong(it, used) { return songs.find(s => !used.has(s.id) && matches(s, it)) || songs.find(s => matches(s, it)); }
async function autoLink(onlyPl) {
  let n = 0;
  for (const pl of onlyPl ? [onlyPl] : playlists) {
    const used = new Set(pl.items.filter(x => x.songId).map(x => x.songId)); let ch = false;
    for (const it of pl.items) if (!it.songId) { const s = findSong(it, used); if (s) { it.songId = s.id; used.add(s.id); n++; ch = true;
      if ((!s.album && it.album) || (!s.artist && it.artist)) { s.album = s.album || it.album || ''; s.artist = s.artist || it.artist; await DB.put('songs', s); } } }
    if (ch) await DB.put('playlists', pl);
  }
  return n;
}
async function importListDialog(target) {
  let text = '';
  const v = await openDialog(`<h3>${target ? 'Agregar lista a «' + esc(target.name) + '»' : 'Importar lista de canciones'}</h3>
    <p>Pega tu lista (una canción por línea, como <b>Artista - Canción</b>) o elige el archivo .csv de Exportify o el que te preparé.</p>
    ${target ? '' : '<input type="text" name="n" placeholder="Nombre de la playlist" autocomplete="off">'}
    <textarea name="t" placeholder="Bad Bunny - Tití Me Preguntó&#10;Karol G - Provenza&#10;…"></textarea>
    <div class="dlgBtns"><button class="pill" type="button" id="fileBtn">Elegir archivo</button><span style="flex:1"></span>
    <button class="pill" type="button" data-close>Cancelar</button><button class="pill acc" value="ok">Importar</button></div>`,
    f => {
      f.t.oninput = () => text = f.t.value;
      f.querySelector('#fileBtn').onclick = () => { const lp = $('#listPick'); lp.value = '';
        lp.onchange = async () => { const file = lp.files[0]; if (!file) return; f.t.value = text = await file.text();
          if (f.n && !f.n.value) f.n.value = file.name.replace(/\.(csv|txt)$/i, '').replace(/_/g, ' '); };
        lp.click(); };
      f.onsubmit = () => { text = f.t.value; };
    });
  if (v !== 'ok') return;
  const name = target ? '' : ($('#dlgForm').n.value.trim() || 'Playlist importada');
  const items = parseTrackList(text).map(x => ({ songId: null, title: x.title, artist: x.artist, album: x.album, dur: x.dur || 0 }));
  if (!items.length) { toast('No encontré canciones en ese texto'); return; }
  let pl = target;
  if (!pl) { pl = { id: uid(), name, items: [], created: Date.now() }; playlists.push(pl); }
  pl.items.push(...items);
  await DB.put('playlists', pl); await autoLink(pl);
  const have = pl.items.filter(x => x.songId).length;
  toast(`${items.length === 1 ? '1 canción' : items.length + ' canciones'} en la lista · ya tienes ${have}`, 3500);
  view = { tab: 'playlist', id: pl.id }; render();
}

/* ---------- reproductor ---------- */
const SILENT = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';
let unlocked = false;
document.addEventListener('touchend', unlock, true); document.addEventListener('click', unlock, true);
function unlock() {
  if (unlocked) return; unlocked = true;
  if (!audio.src && !cur()) { audio.src = SILENT; audio.play().then(() => { if (audio.src === SILENT) audio.pause(); }).catch(() => {}); }
}
const cur = () => byId.get(P.queue[P.order[P.qi]]);
/* historial: lo que sonó hace poco se manda al final del aleatorio */
const RECENT = 'mm-recent';
let recent = (() => { try { return JSON.parse(localStorage.getItem(RECENT)) || []; } catch { return []; } })();
const PLAYS = 'mm-plays';
let plays = (() => { try { return JSON.parse(localStorage.getItem(PLAYS)) || {}; } catch { return {}; } })(), countedFor = null;
function countPlay(s) { if (countedFor === s.id) return; countedFor = s.id; plays[s.id] = (plays[s.id] || 0) + 1; try { localStorage.setItem(PLAYS, JSON.stringify(plays)); } catch {} }
function markPlayed(id) { countedFor = null; recent = recent.filter(x => x !== id); recent.push(id); if (recent.length > 300) recent = recent.slice(-300);
  try { localStorage.setItem(RECENT, JSON.stringify(recent)); } catch {} }
const rnd = n => { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] % n; };
function smartShuffle(idx, first) {
  const n = idx.length, win = recent.slice(-Math.floor(n * .6)), age = new Map(win.map((id, k) => [id, k]));
  for (let i = n - 1; i > 0; i--) { const j = rnd(i + 1); [idx[i], idx[j]] = [idx[j], idx[i]]; }
  // primero las que no han sonado; luego las recientes, de la más vieja a la más nueva
  const fresh = idx.filter(i => !age.has(P.queue[i])), old = idx.filter(i => age.has(P.queue[i])).sort((a, b) => age.get(P.queue[a]) - age.get(P.queue[b]));
  const out = [...fresh, ...old];
  if (first != null) { out.splice(out.indexOf(first), 1); out.unshift(first); }
  // evitar el mismo artista dos veces seguidas
  const art = i => mainArtist(byId.get(P.queue[i]) || {}).toLowerCase();
  for (let k = 1; k < out.length; k++) if (art(out[k]) && art(out[k]) === art(out[k - 1])) {
    const m = out.findIndex((x, q) => q > k && art(x) !== art(out[k - 1])); if (m > 0) [out[k], out[m]] = [out[m], out[k]]; }
  return out;
}
function setOrder(keepId) { setTimeout(preloadNext, 300);
  P.order = P.queue.map((_, i) => i);
  if (P.shuffle) P.order = smartShuffle(P.order, keepId);
  P.qi = keepId != null ? P.order.indexOf(keepId) : 0;
}
function playQueue(ids, start, label, shuffle) {
  ids = ids.filter(id => byId.has(id)); if (!ids.length) { toast('No hay canciones para reproducir'); return; }
  P.queue = ids; P.label = label || '';
  if (shuffle != null) P.shuffle = shuffle;
  setOrder(start ?? (P.shuffle ? Math.floor(Math.random() * ids.length) : 0));
  loadCurrent(true);
}
/* Las canciones se guardan como archivo (Blob): iOS las lee directo del almacenamiento mientras suenan,
   sin cargarlas completas en memoria. Las que se guardaron antes como datos sueltos se convierten poco a poco. */
async function fileBlob(id) {
  const v = await DB.get('files', id); if (!v) return null;
  if (v instanceof Blob) return v;
  const b = new Blob([v], { type: byId.get(id)?.type || 'audio/mpeg' });
  DB.put('files', b, id).catch(() => {});
  return b;
}
let migrating = false;
async function migrateFiles() {
  if (migrating) return; migrating = true; let n = 0;
  for (const x of [...songs]) {
    while (!audio.paused || document.hidden) await sleep(5000);     // solo mientras no suena nada
    try { const v = await DB.get('files', x.id); if (v && !(v instanceof Blob)) { await DB.put('files', new Blob([v], { type: x.type || 'audio/mpeg' }), x.id); n++; } } catch {}
    await sleep(150);
  }
  migrating = false; if (n) mmLog(`Convertí ${n === 1 ? '1 canción' : n + ' canciones'} al formato que no gasta memoria`);
}
/* registro para entender cortes */
const LOG = 'mm-log', ALIVE = 'mm-alive';
function mmLog(msg) { try { const l = JSON.parse(localStorage.getItem(LOG) || '[]'); l.push([Date.now(), msg]); localStorage.setItem(LOG, JSON.stringify(l.slice(-80))); } catch {} }
(() => { try { const a = JSON.parse(localStorage.getItem(ALIVE) || 'null');
  if (a && a.playing) { const ago = Math.round((Date.now() - a.t) / 60e3);
    mmLog(`La app se cerró mientras sonaba «${a.title}» (en ${a.at})${ago >= 1 ? `, hace unos ${ago} min` : ''}. La cerró iOS (no fue una pausa).`); }
  mmLog('App abierta'); } catch {} })();
setInterval(() => { try { localStorage.setItem(ALIVE, JSON.stringify({ t: Date.now(), playing: !audio.paused, title: cur()?.title || '', at: fmt(audio.currentTime) })); } catch {} }, 4000);
addEventListener('pagehide', () => { try { localStorage.setItem(ALIVE, JSON.stringify({ t: Date.now(), playing: false })); } catch {} });
/* que la música no se corte:
   - la siguiente canción se deja lista desde antes, así al terminar una se cambia al instante
     (si hay que esperar a leerla, el iPhone puede dormir la app con la pantalla bloqueada)
   - la música es la prioridad: suena aunque el celular esté en silencio, y vuelve sola
     después de una llamada, alarma, Siri o un sonido de otra app */
let wantPlay = false, wasInterrupted = false, resumeT = 0;
const playNow = () => { wantPlay = true; return audio.play(); };
const userPause = () => { wantPlay = false; audio.pause(); };
if (navigator.audioSession) try { navigator.audioSession.type = 'playback'; } catch {}
function tryResume(tries = 6) {
  clearTimeout(resumeT);
  if (!wantPlay || !audio.paused || audio.ended || !cur()) return;
  audio.play().catch(() => { if (tries > 1) resumeT = setTimeout(() => tryResume(tries - 1), 1500); });
}
if (navigator.audioSession) navigator.audioSession.addEventListener?.('statechange', () => {
  const st = navigator.audioSession.state;
  if (st) mmLog('Sesión de audio: ' + ({ interrupted: 'interrumpida (llamada, alarma, Siri u otra app)', active: 'activa', inactive: 'inactiva' }[st] || st));
  if (st === 'interrupted') { if (wantPlay) wasInterrupted = true; }
  else if (wasInterrupted) { wasInterrupted = false; setTimeout(tryResume, 400); }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && wasInterrupted) { wasInterrupted = false; tryResume(); } });
function nextIndex() { return P.qi + 1 < P.order.length ? P.qi + 1 : (P.repeat === 'all' && !P.shuffle ? 0 : -1); }
async function preloadNext() {
  const k = nextIndex(), id = k >= 0 ? P.queue[P.order[k]] : null;
  if (P.pre && P.pre.id === id) return;
  if (P.pre) { URL.revokeObjectURL(P.pre.url); P.pre = null; }
  if (!id || !byId.has(id)) return;
  let blob; try { blob = await fileBlob(id); } catch { return; } if (!blob || nextIndex() !== k || P.queue[P.order[k]] !== id) return;
  if (P.pre) URL.revokeObjectURL(P.pre.url);
  P.pre = { id, url: URL.createObjectURL(blob) };
}
/* Con la pantalla bloqueada, iOS no deja arrancar una canción nueva si la anterior ya terminó del todo.
   Por eso, con la pantalla bloqueada, se cambia a la siguiente un instante antes del final (sin dejar que el audio se detenga),
   y si aun así no arranca, se vuelve a intentar. */
let earlyDone = false, wdT = 0;
function earlySwap(t, d) {
  if (earlyDone || !document.hidden || !wantPlay || audio.paused || !d || d < 8 || d - t > 1.2) return;
  if (P.repeat === 'one' || sleepEnd || sleepAt && Date.now() >= sleepAt) return;
  const k = nextIndex(); if (k < 0 || !P.pre || P.pre.id !== P.queue[P.order[k]]) return;
  earlyDone = true; mmLog(`Terminó «${cur().title}» (cambio anticipado, pantalla bloqueada)`); endListen(true); next(true);
}
function watchStart(s, url) {
  clearTimeout(wdT); let tries = 0;
  const chk = () => { if (audio.src !== url || !wantPlay || cur() !== s) return;
    if (!audio.paused && audio.currentTime > 0.2) return;            // ya está sonando
    if (++tries > 3) { mmLog(`«${s.title}» no arrancó después de 3 intentos`); return; }
    mmLog(`«${s.title}» no arrancó; reintento ${tries}${document.hidden ? ' (pantalla bloqueada)' : ''}`);
    try { if (tries > 1) audio.load(); } catch {} audio.play().catch(() => {}); wdT = setTimeout(chk, 3000); };
  wdT = setTimeout(chk, 3000);
}
async function loadCurrent(play, at = 0) {
  const s = cur(); if (!s) return; P.needLoad = false; endListen(false); earlyDone = false;
  let url;
  if (P.pre && P.pre.id === s.id) { url = P.pre.url; P.pre = null; }       // ya estaba lista: cambio inmediato
  else { let buf;
    try { buf = await fileBlob(s.id); }
    catch { toast('No pude abrir la canción. Toca ▶ otra vez.'); P.needLoad = true; P.resumeAt = at; updateNow(); return; }
    if (!buf) { toast(`Falta el archivo de "${s.title}"`); if (play && P.queue.length > 1) setTimeout(() => next(true), 800); return; }
    if (cur() !== s) return; url = URL.createObjectURL(buf); }
  if (P.url) URL.revokeObjectURL(P.url);
  P.url = url; audio.src = url;
  if (at) audio.addEventListener('loadedmetadata', () => { audio.currentTime = at; }, { once: true });
  if (play) { playNow().catch(() => { if (document.hidden) wasInterrupted = true; else toast('Toca ▶ para reproducir'); }); watchStart(s, url); }
  else wantPlay = false;
  markPlayed(s.id); updateNow(); saveState(); setMediaHandlers();
  setTimeout(preloadNext, 1500);
}
function next(auto) {
  if (!P.queue.length) return;
  if (P.qi + 1 < P.order.length) { P.qi++; return loadCurrent(true); }
  if (P.repeat === 'all') { if (P.shuffle) setOrder(); P.qi = 0; return loadCurrent(true); }
  // se acabó la lista: sigue con el resto de tu música en vez de quedarse parada
  const inQ = new Set(P.queue), rest = songs.map(x => x.id).filter(id => !inQ.has(id));
  if (rest.length) { const base = P.queue.length; P.queue.push(...rest);
    P.order.push(...smartShuffle(rest.map((_, i) => base + i))); P.label = 'Más de tu música';
    P.qi++; toast('Se acabó la lista: sigo con más de tu música'); return loadCurrent(true); }
  // ya sonó toda tu música: vuelve a empezar (mezclada otra vez si está en aleatorio)
  if (P.shuffle) setOrder(); P.qi = 0; return loadCurrent(!auto);
}
function prev() {
  if (audio.currentTime > 3 || P.qi <= 0) { audio.currentTime = 0; return; }
  P.qi--; loadCurrent(true);
}
const startPlay = () => { if (P.needLoad) { P.needLoad = false; return loadCurrent(true, P.resumeAt); } return playNow().catch(() => {}); };
const toggle = () => { if (!cur()) { if (songs.length) playQueue(songs.map(s => s.id), 0, 'Canciones'); return; } audio.paused ? startPlay() : userPause(); };
audio.addEventListener('ended', () => { if (earlyDone) return; if (cur()) mmLog(`Terminó «${cur().title}»${document.hidden ? ' (pantalla bloqueada)' : ''}`); endListen(true);  if (sleepEnd) { sleepEnd = false; wantPlay = false; updateTimerBtn(); toast('Buenas noches'); return; } if (P.repeat === 'one') { audio.currentTime = 0; playNow(); } else next(true); });
audio.addEventListener('pause', () => { if (!audio.ended && cur()) mmLog((wantPlay ? 'Se pausó sola' : 'Pausa tuya') + ` en «${cur().title}» ${fmt(audio.currentTime)}${document.hidden ? ' (pantalla bloqueada)' : ''}${navigator.audioSession?.state ? ' · sesión: ' + navigator.audioSession.state : ''}`); });
for (const ev of ['stalled', 'waiting']) audio.addEventListener(ev, () => { if (cur() && wantPlay && audio.currentTime > 1) mmLog(`Audio ${ev === 'stalled' ? 'atorado' : 'esperando datos'} en «${cur().title}» ${fmt(audio.currentTime)}`); });
let loggedSong = null;
audio.addEventListener('playing', () => { const s = cur(); if (s && loggedSong !== s.id) { loggedSong = s.id; mmLog(`Sonando «${s.title}»${document.hidden ? ' (pantalla bloqueada)' : ''}`); } });
document.addEventListener('visibilitychange', () => mmLog(document.hidden ? `App en segundo plano / pantalla bloqueada${audio.paused ? '' : ' (sonando)'}` : `Volviste a la app${cur() ? (audio.paused ? ' (música en pausa)' : ' (música sonando)') : ''}`));
audio.addEventListener('error', () => { if (cur() && audio.src !== SILENT) mmLog(`Error de audio ${audio.error?.code || ''} en «${cur().title}»`); });
audio.addEventListener('error', () => { if (!audio.src || audio.src === SILENT || !cur()) return;
  toast(`No pude reproducir "${cur().title}". Paso a la siguiente.`, 3000); if (P.queue.length > 1 && wantPlay) setTimeout(() => next(true), 600); });
audio.addEventListener('play', updatePlayIcons); audio.addEventListener('pause', () => { updatePlayIcons(); saveState(); });
let lastSave = 0;
audio.addEventListener('timeupdate', () => {
  const d = audio.duration || cur()?.duration || 0, t = audio.currentTime;
  $('#miniProg').style.width = d ? (t / d * 100) + '%' : 0;
  if (!$('#player').hidden && !seeking) { $('#seek').value = d ? t / d * 1000 : 0; $('#tCur').textContent = fmt(t); $('#tDur').textContent = fmt(d); }
  if (t > 30 && cur()) countPlay(cur());
  syncLyrics(); seek.style.setProperty('--p', (d ? t / d * 100 : 0) + '%');
  if (sleepAt) { if (Date.now() >= sleepAt) { sleepAt = 0; userPause(); toast('Buenas noches'); } updateTimerBtn(); }
  listenTick(); earlySwap(t, d);
  if (Date.now() - lastSave > 5000) { lastSave = Date.now(); saveState(); }
  if ('mediaSession' in navigator && d && navigator.mediaSession.setPositionState) try { navigator.mediaSession.setPositionState({ duration: d, position: Math.min(t, d), playbackRate: 1 }); } catch {}
});
function updatePlayIcons() {
  const ic = audio.paused ? '#i-play' : '#i-pause';
  $('#miniPlay use').setAttribute('href', ic); $('#pPlay use').setAttribute('href', ic);
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
}
function updateNow() {
  const s = cur(); $('#mini').hidden = !s; if (!s) return;
  $('#miniArt').outerHTML = artFor(s, 'sm').replace('<span class="art', '<span id="miniArt" class="art');
  $('#miniTitle').textContent = s.title; $('#miniArtist').textContent = s.artist || 'Artista desconocido';
  $('#pArt').outerHTML = artFor(s, 'xl').replace('<span class="art', '<span id="pArt" class="art');
  $('#pTitle').textContent = s.title; $('#pArtist').textContent = s.artist || 'Artista desconocido';
  paintPlayer(s);
  $('#tDur').textContent = fmt(s.duration);
  if (!$('#player').hidden && lyrFor !== s.id) refreshLyrics();
  $('#queueInfo').textContent = `${P.label || 'Tu biblioteca'} · ${P.qi + 1} de ${P.order.length}`;
  $('#pShuffle').classList.toggle('on', P.shuffle);
  $('#pRepeat').classList.toggle('on', P.repeat !== 'off'); $('#pRepeat').classList.toggle('one', P.repeat === 'one');
  updatePlayIcons();
  for (const r of document.querySelectorAll('.row[data-id]')) r.classList.toggle('now', r.dataset.id === s.id);
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: s.title, artist: s.artist || '', album: s.album || P.label || '',
      artwork: s.cover ? [{ src: coverURL.get(s.id) || (coverURL.set(s.id, URL.createObjectURL(s.cover)), coverURL.get(s.id)), sizes: '512x512', type: s.cover.type || 'image/jpeg' }] : [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' }] });
  }
}
/* pantalla bloqueada: anterior/siguiente en vez de ±10 segundos */
function setMediaHandlers() {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession, set = (a, f) => { try { ms.setActionHandler(a, f); } catch {} };
  set('play', () => startPlay()); set('pause', () => userPause());
  set('seekbackward', null); set('seekforward', null);
  set('previoustrack', prev); set('nexttrack', () => next(false));
  set('seekto', e => { audio.currentTime = e.seekTime; });
}
setMediaHandlers();
function saveState() {
  try { localStorage.setItem('mm-player', JSON.stringify({ queue: P.queue, order: P.order, qi: P.qi, shuffle: P.shuffle, repeat: P.repeat, label: P.label, t: audio.currentTime || 0 })); } catch {}
}
function restoreState() {
  try { const s = JSON.parse(localStorage.getItem('mm-player') || 'null'); if (!s || !s.queue?.length) return;
    if (!s.queue.every(id => byId.has(id))) return;
    Object.assign(P, { queue: s.queue, order: s.order, qi: s.qi, shuffle: s.shuffle, repeat: s.repeat, label: s.label });
    // no leo el archivo todavía (eso hacía lento el arranque): solo muestro la canción; se carga al tocar ▶
    P.needLoad = true; P.resumeAt = s.t || 0; updateNow();
    const d = cur()?.duration; if (d) $('#miniProg').style.width = (P.resumeAt / d * 100) + '%'; } catch {}
}

/* controles */
$('#miniPlay').onclick = $('#pPlay').onclick = toggle;
$('#miniNext').onclick = $('#pNext').onclick = () => next(false);
$('#miniPrev').onclick = $('#pPrev').onclick = prev;
$('#miniOpen').onclick = () => { $('#player').hidden = false; updateNow(); };
$('#playerClose').onclick = () => { $('#player').hidden = true; };
$('#pLyrics').onclick = $('#lyrCard').onclick = () => { const p = $('#player'), on = p.classList.toggle('showLyr'); $('#pLyrics').classList.toggle('on', on);
  if (on) p.scrollTo({ top: 0, behavior: 'smooth' }); if (lyrFor !== cur()?.id) refreshLyrics(); else syncLyrics(true); };
$('#pTimer').onclick = timerMenu; $('#pQueue').onclick = showQueue;
$('#pAdd').onclick = () => { if (cur()) addToPlaylist(cur()); };
$('#pMore').onclick = () => { if (cur()) songMenu(cur()); };
$('#lyr').onclick = e => { const ln = e.target.closest('.ln'); if (ln && lyrLines[+ln.dataset.i]) { audio.currentTime = lyrLines[+ln.dataset.i].t; syncLyrics(true); } };
$('#pShuffle').onclick = () => { const id = P.order[P.qi]; P.shuffle = !P.shuffle; setOrder(id); updateNow(); saveState(); toast(P.shuffle ? 'Aleatorio activado' : 'Aleatorio desactivado', 1200); };
$('#pRepeat').onclick = () => { P.repeat = { off: 'all', all: 'one', one: 'off' }[P.repeat]; updateNow(); saveState();
  toast({ off: 'Sin repetir', all: 'Repetir todo', one: 'Repetir esta canción' }[P.repeat], 1200); };
let seeking = false; const seek = $('#seek');
seek.oninput = () => { seeking = true; seek.style.setProperty('--p', seek.value / 10 + '%'); const d = audio.duration || cur()?.duration || 0; $('#tCur').textContent = fmt(seek.value / 1000 * d); };
seek.onchange = () => { if (P.needLoad) { const d0 = cur()?.duration || 0; P.resumeAt = seek.value / 1000 * d0; seeking = false; return; } const d = audio.duration || 0; if (d) audio.currentTime = seek.value / 1000 * d; seeking = false; };

/* ---------- acciones ---------- */
async function songMenu(s) {
  const a = await choose(s.title, [
    { label: 'Agregar a una playlist', value: 'add' }, { label: 'Reproducir después', value: 'next' },
    ...(s.album ? [{ label: 'Ir al álbum «' + s.album + '»', value: 'goal' }] : [{ label: 'Crear álbum con esta canción', value: 'mkal' }]),
    { label: 'Ir al artista ' + mainArtist(s), value: 'goar' },
    { label: s.cover ? 'Cambiar portada (desde Fotos)' : 'Poner portada (desde Fotos)', value: 'cover', photo: true },
    ...(s.cover ? [{ label: 'Quitar portada', value: 'nocover' }] : []),
    { label: 'Ver letra', value: 'lyr' },
    { label: 'Buscar portada en internet', value: 'net' },
    { label: 'Calidad: ' + (grade(s) ? grade(s).label + (s.q.kbps ? ' (' + s.q.kbps + ' kbps)' : '') : 'ver detalles'), value: 'qual' },
    { label: 'Género: ' + (s.genre || 'sin género') + ' → cambiar', value: 'genre' },
    { label: 'Idioma: ' + ({ es: 'español', en: 'inglés', otro: 'otro', inst: 'instrumental' }[songLang(s)] || 'no sé') + ' → cambiar', value: 'lang' },
    { label: 'Editar nombre y artista', value: 'edit' }, { label: 'Eliminar del teléfono', value: 'del', danger: true }]);
  if (a === 'lyr') { if (cur() !== s) playQueue([s.id], 0, ''); $('#player').hidden = false; updateNow(); if (!$('#player').classList.contains('showLyr')) $('#pLyrics').click(); return; }
  if (a === 'lang') { const l = await choose('Idioma de «' + s.title + '»', [{ label: 'Español', value: 'es' }, { label: 'Inglés', value: 'en' }, { label: 'Otro idioma', value: 'otro' }]);
    if (l) { s.lang = l; await DB.put('songs', s); if (playlists.some(p => p.auto)) langPlaylists(); else toast('Listo'); } return; }
  if (a === 'net') return fetchCovers(s.album ? sameAlbum(s) : [s], true);
  if (a === 'qual') { if (!s.q) { const buf = await DB.get('files', s.id); if (buf) { s.q = await audioInfo(new Blob([buf]), s.duration, s.cover ? s.cover.size : 0); await DB.put('songs', s); } } return qualityDialog(s); }
  if (a === 'genre') return setGenre([s], await pickGenre('Género de «' + s.title + '»', s.genre));
  if (a === 'goal') { view = { tab: 'album', key: albumKey(s), back: 'albums' }; $('#player').hidden = true; render(); scrollTo(0, 0); return; }
  if (a === 'goar') { view = { tab: 'artist', key: norm(mainArtist(s)) || mainArtist(s) }; $('#player').hidden = true; render(); scrollTo(0, 0); return; }
  if (a === 'mkal') return createAlbum([s]);
  if (a === 'cover') { const b = await waitImage(); if (b) await setSongCover(s, b); return; }
  if (a === 'nocover') { await setSongCover(s, null); return; }
  if (a === 'add') { await addToPlaylist(s);
  } else if (a === 'next') {
    if (!cur()) return playQueue([s.id], 0, '');
    P.queue.push(s.id); P.order.splice(P.qi + 1, 0, P.queue.length - 1); updateNow(); saveState(); toast('Sonará después de esta');
  } else if (a === 'edit') {
    const t = await askText('Nombre de la canción', '', s.title); if (!t) return;
    const ar = await askText('Artista', '', s.artist); s.title = t; if (ar != null) s.artist = ar;
    const al = await askText('Álbum', 'Las canciones con el mismo álbum pueden compartir portada.', s.album || ''); if (al != null) s.album = al;
    await DB.put('songs', s); sortSongs(); await autoLink(); render(); if (cur() === s) updateNow();
  } else if (a === 'del') {
    if (!await confirmBox('¿Eliminar canción?', `"${s.title}" se borrará de este teléfono. En tus playlists quedará marcada como faltante.`)) return;
    await DB.del('files', s.id); await DB.del('songs', s.id);
    songs = songs.filter(x => x !== s); byId.delete(s.id);
    for (const p of playlists) { let ch = false; for (const it of p.items) if (it.songId === s.id) { it.songId = null; ch = true; } if (ch) await DB.put('playlists', p); }
    render();
  }
}
async function missingMenu(pl, it) {
  const a = await choose(it.title, [{ label: 'Copiar para buscarla', value: 'copy' }, { label: 'Elegir de mi biblioteca', value: 'link' }, { label: 'Quitar de la playlist', value: 'rm', danger: true }]);
  if (a === 'copy') showCopy('Búscala así', 'Copia el texto y búscala donde la vayas a comprar o descargar legalmente.', [it.artist, it.title].filter(Boolean).join(' - '));
  else if (a === 'link') { const ids = await pickSongs('¿Cuál es «' + it.title + '»?'); if (ids[0]) { it.songId = ids[0]; await DB.put('playlists', pl); render(); } }
  else if (a === 'rm') { pl.items.splice(pl.items.indexOf(it), 1); await DB.put('playlists', pl); render(); }
}
async function playlistMenu(pl) {
  const miss = pl.items.filter(x => !x.songId);
  const a = await choose(pl.name, [
    { label: editMode ? 'Terminar de ordenar' : 'Ordenar y quitar canciones', value: 'edit' },
    { label: 'Pegar o importar más canciones', value: 'imp' },
    ...(miss.length ? [{ label: `Copiar lista de faltantes (${miss.length})`, value: 'miss' }] : []),
    { label: 'Copiar lista completa', value: 'all' },
    { label: pl.cover ? 'Cambiar portada (desde Fotos)' : 'Poner portada (desde Fotos)', value: 'cover', photo: true },
    ...(pl.cover ? [{ label: 'Quitar portada', value: 'nocover' }] : []),
    { label: 'Cambiar nombre', value: 'ren' }, { label: 'Eliminar playlist', value: 'del', danger: true }]);
  if (a === 'cover' || a === 'nocover') { const b = a === 'cover' ? await waitImage() : null; if (a === 'cover' && !b) return;
    pl.cover = b; setCoverURL('pl' + pl.id, null); await DB.put('playlists', pl); render(); toast(b ? 'Portada lista' : 'Portada quitada'); return; }
  const lines = arr => arr.map((x, i) => `${i + 1}. ${[x.artist, x.title].filter(Boolean).join(' - ')}`).join('\n');
  if (a === 'edit') { editMode = !editMode; render(); }
  else if (a === 'imp') importListDialog(pl);
  else if (a === 'miss') showCopy('Canciones que te faltan', 'En el orden de la playlist.', lines(miss));
  else if (a === 'all') showCopy(pl.name, `${pl.items.length} canciones en orden.`, lines(pl.items));
  else if (a === 'ren') { const n = await askText('Cambiar nombre', '', pl.name); if (n) { pl.name = n; await DB.put('playlists', pl); render(); } }
  else if (a === 'del') { if (await confirmBox('¿Eliminar playlist?', `Se borra la lista "${pl.name}". Tus canciones se quedan en la biblioteca.`)) {
    await DB.del('playlists', pl.id); playlists = playlists.filter(p => p !== pl); view = { tab: 'playlists' }; render(); } }
}
async function newPlaylist() {
  const n = await askText('Nueva playlist', '', '', 'Crear'); if (!n) return;
  const p = { id: uid(), name: n, items: [], created: Date.now() }; playlists.push(p); await DB.put('playlists', p);
  view = { tab: 'playlist', id: p.id }; render();
}

/* ---------- vistas ---------- */
const songRow = (s, i, extra = '') => `<li class="row${cur() === s ? ' now' : ''}" data-id="${s.id}" data-i="${i}">${extra}${artFor(s)}
  <span class="txt"><b>${esc(s.title)}</b><small>${esc(s.artist || 'Artista desconocido')}</small></span>
  ${(g => g && g.lv <= 1 ? `<span class="qTag lv${g.lv}">${g.lv ? 'Mejorable' : esc(g.label)}</span>` : '')(grade(s))}<span class="dur">${fmt(s.duration)}</span><button class="icon more" aria-label="Opciones"><svg><use href="#i-more"/></svg></button></li>`;
const addBtn = '<button class="pill acc" data-act="addSongs"><svg><use href="#i-plus"/></svg>Agregar canciones</button>';

function renderSongs() {
  const q = norm(query), list = q ? songs.filter(s => norm(s.title + ' ' + s.artist + ' ' + s.album).includes(q)) : songs;
  $('#songList').innerHTML = list.map((s, i) => songRow(s, i)).join('');
  $('#songCount').textContent = q ? `${list.length} de ${songs.length} canciones` : `${songs.length} canciones · ${fmt(songs.reduce((t, s) => t + (s.duration || 0), 0) / 60).replace(':', ' h ')} min`;
  $('#songList')._ids = list.map(s => s.id); $('#songList')._label = 'Canciones';
}
function render() {
  const main = $('#main'), top = $('#topActions');
  const tabOf = { playlist: 'playlists', album: view.back || 'albums', artist: 'artists', genre: 'genres', help: 'songs' }[view.tab] || view.tab;
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('on', b.dataset.tab === tabOf);
  const backBtn = t => `<button class="icon" data-act="back" aria-label="Atrás" style="margin-left:-12px;vertical-align:middle"><svg><use href="#i-back"/></svg></button>${esc(t)}`;
  const songList = (list, label, num) => { setTimeout(() => { const l = $('#songList'); if (l) { l._ids = list.map(x => x.id); l._label = label; } });
    return `<ul class="list" id="songList">${list.map((x, i) => songRow(x, i, num ? `<span class="num">${i + 1}</span>` : '')).join('')}</ul>`; };
  const playBar = `<div class="bar"><button class="pill acc" data-act="listPlay"><svg><use href="#i-play"/></svg>Reproducir</button><button class="pill" data-act="listShuffle"><svg><use href="#i-shuffle"/></svg>Aleatorio</button></div>`;
  top.innerHTML = '';
  if (view.tab === 'songs') {
    $('#viewTitle').textContent = 'Canciones';
    if (!songs.length) { top.innerHTML = '<button class="icon" data-act="help" aria-label="Ayuda"><svg><use href="#i-help"/></svg></button>';
      main.innerHTML = `<div class="empty"><h2>Tu biblioteca está vacía</h2><p>Elige tus archivos de música desde la app Archivos del iPhone. Se guardan aquí y suenan sin internet.</p>${addBtn}</div>`; return; }
    top.innerHTML = '<button class="icon" data-act="help" aria-label="Ayuda"><svg><use href="#i-help"/></svg></button><button class="icon" data-act="addSongs" aria-label="Agregar canciones"><svg><use href="#i-plus"/></svg></button>';
    const lastBk = +(localStorage.getItem(LAST_BK) || 0), oldBk = Date.now() - lastBk > 14 * 864e5;
    main.innerHTML = (oldBk && songs.length >= 3 ? `<div class="bkCard"><span><b>${lastBk ? 'Tu último respaldo tiene más de 2 semanas' : 'Aún no tienes respaldo'}</b><small>Si borras la app, tu música se borra con ella.</small></span><button class="pill acc" data-act="backup">Respaldar</button></div>` : '') +
      `<label class="search"><svg><use href="#i-search"/></svg><input type="text" id="q" placeholder="Buscar canción, artista o álbum" value="${esc(query)}"></label>
      <div class="bar"><button class="pill acc" data-act="playAll"><svg><use href="#i-play"/></svg>Reproducir</button><button class="pill" data-act="shuffleAll"><svg><use href="#i-shuffle"/></svg>Aleatorio</button></div>
      <p class="count" id="songCount"></p><ul class="list" id="songList"></ul>`;
    $('#q').oninput = e => { query = e.target.value; renderSongs(); };
    renderSongs();
  } else if (view.tab === 'recs') {
    $('#viewTitle').textContent = 'Para ti';
    if (recs && !recBusy) top.innerHTML = '<button class="icon" data-act="recGo" aria-label="Actualizar"><svg><use href="#i-refresh"/></svg></button>';
    main.innerHTML = wrapCardHTML() + recsHTML();
    if (navigator.onLine && !recBusy && recs && (recs.sig !== libSig() && Date.now() - recs.at > 864e5 || Date.now() - recs.at > 7 * 864e5)) setTimeout(() => loadRecs(), 300);
  } else if (view.tab === 'albums') {
    $('#viewTitle').textContent = 'Álbumes';
    top.innerHTML = '<button class="icon" data-act="newAl" aria-label="Crear álbum"><svg><use href="#i-plus"/></svg></button>';
    const al = getAlbums(), loose = songs.filter(x => !x.album).length;
    main.innerHTML = `<div class="bar"><button class="pill acc" data-act="newAl"><svg><use href="#i-plus"/></svg>Crear álbum</button><button class="pill" data-act="netCovers">Buscar portadas en internet</button></div>
      ${loose && songs.length ? `<p class="count">${loose === 1 ? '1 canción' : loose + ' canciones'} sin álbum. Toca sus ··· → «Crear álbum con esta canción», o usa Crear álbum.</p>` : ''}
      ${al.length ? `<div class="alGrid">${al.map(albumCard).join('')}</div>` : `<div class="empty"><h2>Aún no hay álbumes</h2><p>Se crean solos cuando tus canciones traen el nombre del álbum. También puedes armarlos tú con Crear álbum.</p></div>`}`;
  } else if (view.tab === 'album') {
    const al = getAlbums().find(a => a.key === view.key); if (!al) { view = { tab: 'albums' }; return render(); }
    $('#viewTitle').innerHTML = backBtn(al.name);
    top.innerHTML = '<button class="icon" data-act="alMenu" aria-label="Opciones"><svg><use href="#i-more"/></svg></button>';
    main.innerHTML = `<div class="plHead">${artFor(al.cover || { title: al.name, artist: al.artist })}<div><p><b class="link" data-act="toArtist" data-k="${esc(norm(al.artist) || al.artist)}">${esc(al.artist)}</b></p>
      <p>${al.songs.length} canciones · ${Math.round(al.songs.reduce((t, x) => t + (x.duration || 0), 0) / 60)} min</p></div></div>${playBar}${songList(al.songs, al.name, true)}`;
  } else if (view.tab === 'artists') {
    $('#viewTitle').textContent = 'Artistas';
    const ar = getArtists();
    main.innerHTML = ar.length ? `<ul class="list">${ar.map(a => `<li class="row" data-ar="${esc(a.key)}">${artFor(a.cover || { title: a.name, artist: '' }, 'round')}
      <span class="txt"><b>${esc(a.name)}</b><small>${a.albums ? a.albums + ' álbum' + (a.albums === 1 ? '' : 'es') + ' · ' : ''}${a.songs.length} canci${a.songs.length === 1 ? 'ón' : 'ones'}</small></span>
      <svg style="color:var(--mute);transform:rotate(180deg)"><use href="#i-back"/></svg></li>`).join('')}</ul>`
      : `<div class="empty"><h2>Aún no hay artistas</h2><p>Aparecen solos cuando agregas canciones.</p>${addBtn}</div>`;
  } else if (view.tab === 'artist') {
    const ar = getArtists().find(a => a.key === view.key); if (!ar) { view = { tab: 'artists' }; return render(); }
    $('#viewTitle').innerHTML = backBtn(ar.name);
    top.innerHTML = '<button class="icon" data-act="arMenu" aria-label="Opciones"><svg><use href="#i-more"/></svg></button>';
    const als = getAlbums().filter(a => (norm(a.artist) || a.artist) === ar.key || a.songs.some(x => ar.songs.includes(x))), list = ar.songs.slice().sort((a, b) => a.title.localeCompare(b.title, 'es'));
    main.innerHTML = `<div class="plHead">${artFor(ar.cover || { title: ar.name, artist: '' }, 'round')}<div><p>${ar.songs.length} canciones${als.length ? ' · ' + als.length + ' álbum' + (als.length === 1 ? '' : 'es') : ''}</p></div></div>${playBar}
      ${als.length ? `<h2 class="sub">Álbumes</h2><div class="alGrid row1">${als.map(albumCard).join('')}</div>` : ''}<h2 class="sub">Canciones</h2>${songList(list, ar.name)}`;
  } else if (view.tab === 'genres') {
    $('#viewTitle').textContent = 'Géneros';
    const gs = getGenres();
    main.innerHTML = gs.length ? `<p class="count">Se clasifican solos según el archivo o el artista. Toca los ··· de una canción, álbum o artista para cambiarlo.</p>
      <div class="gGrid">${gs.map(g => { const [g1, g2] = warmAqua(g.key), c = g.songs.find(x => x.cover);
        return `<button class="gTile${g.key === '_none' ? ' none' : ''}" data-g="${esc(g.key)}" style="--g1:${g1};--g2:${g2}"><b>${esc(g.name)}</b><small>${g.songs.length} canci${g.songs.length === 1 ? 'ón' : 'ones'} · ${g.artists} artista${g.artists === 1 ? '' : 's'}</small>
        ${c ? artFor(c).replace('class="art ', 'class="art tilt ') : ''}</button>`; }).join('')}</div>`
      : `<div class="empty"><h2>Aún no hay géneros</h2><p>Aparecen solos cuando agregas canciones.</p>${addBtn}</div>`;
  } else if (view.tab === 'genre') {
    const g = getGenres().find(x => x.key === view.key); if (!g) { view = { tab: 'genres' }; return render(); }
    $('#viewTitle').innerHTML = backBtn(g.name);
    top.innerHTML = g.key === '_none' ? '' : '<button class="icon" data-act="gMenu" aria-label="Opciones"><svg><use href="#i-more"/></svg></button>';
    const arts = getArtists().filter(a => a.songs.some(x => g.songs.includes(x)));
    main.innerHTML = `<p class="count">${g.songs.length} canciones · ${arts.length} artista${arts.length === 1 ? '' : 's'}${g.key === '_none' ? ' · toca los ··· de cada canción para darle género' : ''}</p>${playBar}
      <div class="chips">${arts.map(a => `<button class="chip" data-act="toArtist" data-k="${esc(a.key)}">${artFor(a.cover || { title: a.name, artist: '' }, 'round sm')}${esc(a.name)}</button>`).join('')}</div>
      ${songList(g.songs.slice().sort((a, b) => mainArtist(a).localeCompare(mainArtist(b), 'es') || a.title.localeCompare(b.title, 'es')), g.name)}`;
  } else if (view.tab === 'playlists') {
    $('#viewTitle').textContent = 'Playlists';
    top.innerHTML = '<button class="icon" data-act="newPl" aria-label="Nueva playlist"><svg><use href="#i-plus"/></svg></button>';
    main.innerHTML = `<div class="bar"><button class="pill acc" data-act="newPl"><svg><use href="#i-plus"/></svg>Nueva playlist</button><button class="pill" data-act="importList">Importar lista de Spotify</button><button class="pill" data-act="langPl">Playlists por idioma</button></div>` +
      (playlists.length ? `<ul class="list">${playlists.map(p => { const have = p.items.filter(x => x.songId).length, miss = p.items.length - have;
        return `<li class="row" data-pl="${p.id}">${plArt(p, 'lg')}<span class="txt"><b>${esc(p.name)}</b>
          <small>${p.items.length} canciones${miss ? ` · faltan ${miss}` : ''}</small></span><svg style="color:var(--mute);transform:rotate(180deg)"><use href="#i-back"/></svg></li>`; }).join('')}</ul>`
      : `<div class="empty"><h2>Aún no tienes playlists</h2><p>Crea una desde cero, o pega la lista de canciones de tu playlist de Spotify para saber cuáles te faltan.</p></div>`);
  } else if (view.tab === 'playlist') {
    const pl = playlists.find(p => p.id === view.id); if (!pl) { view = { tab: 'playlists' }; return render(); }
    $('#viewTitle').innerHTML = backBtn(pl.name);
    top.innerHTML = '<button class="icon" data-act="plMenu" aria-label="Opciones"><svg><use href="#i-more"/></svg></button>';
    const have = pl.items.filter(x => x.songId && byId.has(x.songId));
    const dur = have.reduce((t, x) => t + (byId.get(x.songId).duration || 0), 0);
    main.innerHTML = `<div class="plHead">${plArt(pl)}<div>
      <p>${pl.items.length} canciones · ${Math.round(dur / 60)} min</p>${pl.items.length - have.length ? `<p>Te faltan ${pl.items.length - have.length}</p>` : ''}</div></div>
      <div class="bar">${editMode ? '<button class="pill acc" data-act="doneEdit">Listo</button>' : `<button class="pill acc" data-act="plPlay"><svg><use href="#i-play"/></svg>Reproducir</button>
      <button class="pill" data-act="plShuffle"><svg><use href="#i-shuffle"/></svg>Aleatorio</button>`}<button class="pill" data-act="plAdd"><svg><use href="#i-plus"/></svg>Agregar</button></div>
      <ul class="list">${pl.items.map((it, i) => {
        const s = it.songId && byId.get(it.songId), n = `<span class="num">${i + 1}</span>`;
        const ed = editMode ? `<button class="icon" data-mv="-1" aria-label="Subir"><svg><use href="#i-up"/></svg></button><button class="icon" data-mv="1" aria-label="Bajar"><svg><use href="#i-down"/></svg></button><button class="icon" data-rm aria-label="Quitar"><svg><use href="#i-x"/></svg></button>` : '';
        if (s) return songRow(s, i, n).replace('<li class="row', `<li data-k="${i}" class="row`).replace(/<button class="icon more"[\s\S]*?<\/button>/, ed || '$&');
        return `<li class="row missing" data-k="${i}">${n}${artFor(null)}<span class="txt"><b>${esc(it.title)}</b><small>${esc(it.artist || '')}</small></span>${ed || '<span class="tag">Falta</span>'}</li>`;
      }).join('')}</ul>
      ${pl.items.length ? '' : `<div class="empty"><h2>Playlist vacía</h2><p>Agrega canciones de tu biblioteca o pega una lista.</p></div>`}`;
  } else {
    $('#viewTitle').innerHTML = backBtn('Ayuda');
    main.innerHTML = helpHTML();
    storageInfo();
  }
}
function helpHTML() {
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  return `<div class="help">
  ${standalone ? '' : `<div class="card"><b>Instálala en tu iPhone</b><ol><li>Abre esta página en <b>Safari</b>.</li><li>Toca <b>Compartir</b> (el cuadro con la flecha hacia arriba).</li><li>Elige <b>Agregar a pantalla de inicio</b> y luego <b>Agregar</b>.</li><li>Abre <b>Mi Música</b> desde su ícono. Desde ahí funciona sin internet.</li></ol></div>`}
  <h2>Cómo agregar tu música</h2>
  <ol><li>Guarda tus canciones (MP3 o M4A) en la app <b>Archivos</b>, por ejemplo en una carpeta "Música" de iCloud Drive o "En mi iPhone".</li>
  <li>Aquí toca <b>Agregar canciones</b> y selecciónalas (puedes elegir varias a la vez).</li>
  <li>Se copian dentro de la app: ya puedes borrarlas de Archivos si quieres liberar espacio.</li></ol>
  <h2>Álbumes y artistas</h2>
  <p>Se arman solos con los datos de cada canción. Si una canción no trae álbum, toca sus <b>···</b> → <b>Crear álbum con esta canción</b>, o en Álbumes toca <b>Crear álbum</b> y elige varias canciones. Desde los <b>···</b> de un álbum puedes cambiarle nombre, artista y portada a todas sus canciones a la vez.</p>
  <h2>Géneros</h2>
  <p>Cada canción toma el género que trae el archivo. Si no trae, lo copia de otras canciones del mismo álbum o artista, y si tampoco hay, usa el género conocido del artista (ya vienen los de tu Metal Mix). Para cambiarlo: <b>···</b> de una canción, de un álbum o de un artista → <b>Cambiar género</b>. Lo que elijas tú tiene prioridad y se copia a las demás canciones de ese artista.</p>
  <h2>Portadas</h2>
  <p>Si tu canción ya trae portada, aparece sola. Si no, toca los <b>···</b> de la canción y elige <b>Poner portada</b> para escoger una foto o captura de tu galería. Si la canción tiene álbum, puedes ponerla a todo el álbum de una vez. Las playlists también: <b>···</b> arriba a la derecha → <b>Poner portada</b>.</p>
  <h2>Tus playlists de Spotify</h2>
  <p>En Playlists toca <b>Importar lista de Spotify</b> y pega la lista de canciones (o el archivo .csv de exportify.net). Las canciones que ya tengas se acomodan solas; las que falten quedan marcadas para que las consigas. Cuando las agregues, entran solas en su lugar.</p>
  <h2>Respaldo</h2>
  <p>Guarda tu biblioteca en un archivo dentro de Archivos o iCloud Drive. Si borras la app, cambias el ícono o cambias de iPhone, con <b>Restaurar</b> recuperas todo.</p>
  <ul><li><b>Completo:</b> incluye tus canciones. Pesa lo mismo que tu música; si es muy grande se parte en varios archivos.</li>
  <li><b>Ligero:</b> sin el audio; pesa poco. Guarda portadas, letras, álbumes, géneros, playlists y tus cambios. Después de volver a agregar tus canciones, restáuralo y todo se reacomoda.</li></ul>
  <p class="count" style="padding:0">${(t => t ? 'Último respaldo: ' + new Date(t).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' }) : 'Aún no has hecho ningún respaldo.')(+(localStorage.getItem(LAST_BK) || 0))}</p>
  <div class="bar" style="padding:0"><button class="pill acc" data-act="backup">Hacer respaldo</button><button class="pill" data-act="restore">Restaurar respaldo</button></div>
  <h2>Canciones repetidas</h2>
  <p>La app no deja subir una canción que ya tienes, aunque el archivo tenga otro nombre o diga «Remastered». Si quieres revisar tu biblioteca:</p>
  <button class="pill acc" data-act="findDups">Buscar y borrar repetidas</button>
  <h2>Calidad del audio</h2>
  <p>La app estima la calidad de cada canción con los datos del archivo (formato, kbps, frecuencia y canales) y detecta si viene recortada. Las que conviene volver a conseguir aparecen marcadas en la lista. Para ver el detalle de una: <b>···</b> → <b>Calidad</b>.</p>
  <p class="count" style="padding:0">Guía rápida para MP3: 320 kbps excelente · 192–256 muy buena · 160 buena · 128 aceptable · menos de 128 baja. Un AAC (M4A) suena igual con menos kbps. Si alguien convirtió una canción mala a 320 kbps, el archivo no lo delata.</p>
  <button class="pill acc" data-act="qReport">Revisar calidad de mi biblioteca</button>
  <h2>Portadas y letras de internet</h2>
  <p>Con internet, la app busca las portadas en iTunes y las letras en LRCLIB, y las guarda en tu teléfono para usarlas sin datos. Si una canción no trae álbum o género, también se lo completa. En el reproductor toca <b>Letra</b>: si la letra viene sincronizada, avanza sola con la canción y puedes tocar una línea para saltar ahí.</p>
  <div class="bar" style="padding:0"><button class="pill acc" data-act="netCovers">Buscar portadas</button><button class="pill" data-act="netLyrics">Descargar todas las letras</button></div>
  <h2>Para ti: música para comprar</h2>
  <p>La pestaña <b>Para ti</b> mira qué artistas tienes y cuáles escuchas más, busca artistas parecidos (con Deezer) y te sugiere canciones y los álbumes que tienes a medias (con iTunes). Toca ▶ para oír 30 segundos y 🛒 para ver dónde comprar. Para usarla en esta app conviene <b>Bandcamp</b> o <b>Qobuz</b>, que te dan el archivo; lo que compras en iTunes se queda en la app Música. Si algo no te gusta, ábrelo y toca «No me interesa».</p>
  <h2>Playlists por idioma</h2>
  <p>En Playlists toca <b>Playlists por idioma</b>: la app revisa la letra de cada canción y arma «En español» y «En inglés». Si una queda mal, cámbiala en sus ··· → «Idioma». Al volver a tocarlo, las dos listas se actualizan con tu música nueva.</p>
  <h2>Tu año en Mi Música</h2>
  <p>Desde el día que llegó esta función, la app anota lo que escuchas (solo en tu teléfono). En <b>Para ti</b> toca <b>Tu año en Mi Música</b> para ver tus minutos, tu canción, artista, álbum y género del año, tu momento del día, tus rachas y datos curiosos. Puedes verlo cuando quieras para saber cómo vas; al cumplirse el año queda tu resumen completo y empieza uno nuevo. La última pantalla se puede compartir como imagen. Tu historial se guarda también en los respaldos.</p>
  <h2>Si la música se corta</h2>
  <p>La app anota cuándo y por qué se detiene la música. Si te pasa, toca el botón y mándame lo que sale.</p>
  <div class="bar" style="padding:0"><button class="pill" data-act="diag">Ver registro de cortes</button></div>
  <h2>Espacio</h2><div id="stor"><p>Calculando…</p></div>
  <h2>Importante</h2>
  <ul><li>Tu música vive solo en este teléfono, dentro de la app. Si la borras de la pantalla de inicio, se borra también.</li>
  <li>Usa siempre la app desde su ícono, no desde Safari: son espacios separados.</li></ul>
  </div>`;
}
async function storageInfo() {
  const el = $('#stor'); if (!el) return;
  const used = songs.reduce((t, s) => t + (s.size || 0), 0), mb = b => (b / 1048576).toFixed(0) + ' MB';
  let html = `<p>${songs.length} canciones ocupan <b>${mb(used)}</b>.</p>`;
  try { const e = await navigator.storage.estimate(); if (e.quota) html += `<div class="meter"><i style="width:${Math.min(100, e.usage / e.quota * 100)}%"></i></div><p>Disponible para la app: ${(e.quota / 1073741824).toFixed(1)} GB.</p>`;
    const p = navigator.storage.persisted && await navigator.storage.persisted(); html += `<p>${p ? 'Guardado permanente activado.' : 'Al agregar canciones, la app pide guardado permanente al sistema.'}</p>`; } catch {}
  el.innerHTML = html;
}

/* ---------- eventos ---------- */
$('.tabs').onclick = e => { const b = e.target.closest('button'); if (!b) return; stopPreview(); view = { tab: b.dataset.tab }; editMode = false; query = ''; render(); scrollTo(0, 0); };
$('#filePick').onchange = e => { importFiles(e.target.files); e.target.value = ''; };
$('#bkPick').onchange = e => { const f = [...e.target.files]; e.target.value = ''; restoreBackup(f); };
document.addEventListener('click', async e => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  const pl = view.tab === 'playlist' && playlists.find(p => p.id === view.id);
  if (act) {
    if (act === 'addSongs') $('#filePick').click();
    else if (act === 'playAll') playQueue(songs.map(s => s.id), 0, 'Canciones', false);
    else if (act === 'shuffleAll') playQueue(songs.map(s => s.id), null, 'Canciones', true);
    else if (act === 'newPl') newPlaylist();
    else if (act === 'importList') importListDialog();
    else if (act === 'back') { view = view.from ? view.from : { tab: { playlist: 'playlists', artist: 'artists', genre: 'genres', help: 'songs' }[view.tab] || (view.back === 'artist' ? 'artist' : 'albums'), key: view.artistKey }; editMode = false; render(); scrollTo(0, 0); }
    else if (act === 'newAl') createAlbum();
    else if (act === 'alMenu') { const al = getAlbums().find(a => a.key === view.key); if (al) albumMenu(al); }
    else if (act === 'findDups') findDuplicates();
    else if (act === 'qReport') qualityReport();
    else if (act === 'netCovers') askCovers(songs);
    else if (act === 'netLyrics') fetchAllLyrics();
    else if (act === 'backup') backupMenu();
    else if (act === 'restore') { const i = $('#bkPick'); i.value = ''; i.click(); }
    else if (act === 'recGo') loadRecs(true);
    else if (act === 'diag') { const l = JSON.parse(localStorage.getItem(LOG) || '[]').slice(-40).reverse();
      showCopy('Registro de cortes', 'Lo más reciente va primero. Cópialo y mándamelo.', l.map(([t, m]) => new Date(t).toLocaleString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + ' — ' + m).join('\n') || 'Sin registros todavía.'); }
    else if (act === 'wrapOpen') openWrap(+e.target.closest('[data-act]').dataset.p);
    else if (act === 'langPl') { if (songs.length) langPlaylists(); else toast('Primero agrega canciones'); }
    else if (act === 'recReset') { recNo.clear(); lsSet(REC_NO, []); render(); }
    else if (act === 'help') { view = { tab: 'help' }; render(); scrollTo(0, 0); }
    else if (act === 'gMenu') { const g = getGenres().find(x => x.key === view.key); if (!g) return;
      const a = await choose(g.name, [{ label: 'Cambiar nombre del género', value: 'ren' }, { label: 'Crear playlist con este género', value: 'pl' }, { label: 'Quitar este género (volver a automático)', value: 'auto', danger: true }]);
      if (a === 'ren') { const n = await askText('Nombre del género', 'Todas sus canciones cambian a este nombre.', g.name); if (n) { await setGenre(g.songs, n); view.key = genreKey(n); render(); } }
      else if (a === 'pl') { const p = { id: uid(), name: g.name, items: g.songs.map(x => ({ songId: x.id, title: x.title, artist: x.artist })), created: Date.now() }; playlists.push(p); await DB.put('playlists', p); toast('Playlist creada'); }
      else if (a === 'auto') { await setGenre(g.songs, '_auto'); } }
    else if (act === 'arMenu') { const ar = getArtists().find(x => x.key === view.key); if (!ar) return;
      const a = await choose(ar.name, [{ label: 'Cambiar género del artista', value: 'genre' }, { label: 'Crear playlist con este artista', value: 'pl' }]);
      if (a === 'genre') setGenre(ar.songs, await pickGenre('Género de ' + ar.name, ar.songs[0].genre));
      else if (a === 'pl') { const p = { id: uid(), name: ar.name, items: ar.songs.map(x => ({ songId: x.id, title: x.title, artist: x.artist })), created: Date.now() }; playlists.push(p); await DB.put('playlists', p); toast('Playlist creada'); } }
    else if (act === 'toArtist') { view = { tab: 'artist', key: e.target.closest('[data-k]').dataset.k, from: view.tab === 'genre' ? { ...view } : null }; render(); scrollTo(0, 0); }
    else if (act === 'listPlay' || act === 'listShuffle') { const l = $('#songList'); if (l) playQueue(l._ids, null, l._label, act === 'listShuffle'); }
    else if (act === 'plMenu') playlistMenu(pl);
    else if (act === 'doneEdit') { editMode = false; render(); }
    else if (act === 'plPlay' || act === 'plShuffle') playQueue(pl.items.map(x => x.songId).filter(Boolean), null, pl.name, act === 'plShuffle');
    else if (act === 'plAdd') { const ids = await pickSongs('Agregar a ' + pl.name); if (ids.length) { pl.items.push(...ids.map(id => ({ songId: id, title: byId.get(id).title, artist: byId.get(id).artist }))); await DB.put('playlists', pl); render(); } }
    return;
  }
  if (view.tab === 'recs' && !e.target.closest('dialog') && recClick(e)) return;
  const card = e.target.closest('.alCard');
  if (card && !e.target.closest('dialog')) { view = view.tab === 'artist' ? { tab: 'album', key: card.dataset.al, back: 'artist', artistKey: view.key } : { tab: 'album', key: card.dataset.al, back: 'albums' }; render(); scrollTo(0, 0); return; }
  const gt0 = e.target.closest('.gTile'); if (gt0 && !e.target.closest('dialog')) { view = { tab: 'genre', key: gt0.dataset.g }; render(); scrollTo(0, 0); return; }
  const row = e.target.closest('.row'); if (!row || e.target.closest('dialog')) return;
  const gt = e.target.closest('.gTile'); if (gt && !e.target.closest('dialog')) { view = { tab: 'genre', key: gt.dataset.g }; render(); scrollTo(0, 0); return; }
  if (row.dataset.ar) { view = { tab: 'artist', key: row.dataset.ar }; render(); scrollTo(0, 0); return; }
  if (row.dataset.pl) { view = { tab: 'playlist', id: row.dataset.pl }; render(); scrollTo(0, 0); return; }
  if (pl && row.dataset.k != null) {
    const k = +row.dataset.k, it = pl.items[k], mv = e.target.closest('[data-mv]');
    if (mv) { const j = k + +mv.dataset.mv; if (j >= 0 && j < pl.items.length) { [pl.items[k], pl.items[j]] = [pl.items[j], pl.items[k]]; await DB.put('playlists', pl); render(); } return; }
    if (e.target.closest('[data-rm]')) { pl.items.splice(k, 1); await DB.put('playlists', pl); render(); return; }
    if (editMode) return;
    if (!it.songId || !byId.has(it.songId)) return missingMenu(pl, it);
    const ids = pl.items.map(x => x.songId).filter(id => id && byId.has(id));
    const before = pl.items.slice(0, k).filter(x => x.songId && byId.has(x.songId)).length;
    if (e.target.closest('.more')) return songMenu(byId.get(it.songId));
    playQueue(ids, before, pl.name); return;
  }
  const s = byId.get(row.dataset.id); if (!s) return;
  if (e.target.closest('.more')) return songMenu(s);
  const ids = $('#songList')?._ids || songs.map(x => x.id);
  playQueue(ids, ids.indexOf(s.id), $('#songList')?._label || 'Canciones');
});

/* ---------- inicio ---------- */
(async () => {
  try {
    songs = await DB.all('songs'); pending = await DB.all('pending'); playlists = (await DB.all('playlists')).sort((a, b) => a.created - b.created);
    for (const s of songs) byId.set(s.id, s); sortSongs();
  } catch (e) { $('#main').innerHTML = '<div class="empty"><h2>No se pudo abrir tu biblioteca</h2><p>Abre la app desde su ícono en la pantalla de inicio, no en modo privado.</p></div>'; return; }
  await inferGenres(); render(); restoreState();
  setTimeout(backfillQuality, 1500); setTimeout(migrateFiles, 4000);
  if ('serviceWorker' in navigator) {
    const hadSW = !!navigator.serviceWorker.controller; let waitingReload = false;
    navigator.serviceWorker.register('sw.js').then(reg => {
      document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
    }).catch(() => {});
    // llegó una versión nueva: recarga sola si no está sonando nada (si está sonando, espera a la pausa)
    const apply = () => { if (audio.paused && !wantPlay && !$('#dlg').open && !W) { mmLog('Actualización aplicada'); location.reload(); } else waitingReload = true; };
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadSW) apply(); });
    audio.addEventListener('pause', () => { if (waitingReload && !wantPlay) setTimeout(() => { if (audio.paused && !wantPlay) apply(); }, 1500); });
  }
})();
}
