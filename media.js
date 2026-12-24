// Reads a video file without loading it all into memory: only the index is parsed, and
// samples are read from disk when needed. Shared by the export and the preview maker.
const ROOT = new URL('./', import.meta.url).href;
let boxP = null;
function loadBox() {
  if (self.MP4Box) return Promise.resolve();
  return boxP || (boxP = (async () => {
    if (typeof document !== 'undefined') await new Promise((res, rej) => { const s = document.createElement('script'); s.src = ROOT + 'vendor/mp4box.all.min.js'; s.onload = res; s.onerror = () => rej(Error('the video reader could not load')); document.head.appendChild(s); });
    else { const t = await (await fetch(ROOT + 'vendor/mp4box.all.min.js')).text(); (0, eval)(t + '\n;self.MP4Box=MP4Box;self.DataStream=DataStream;'); }
  })().catch(e => { boxP = null; throw e; }));
}
export const loadMuxer = () => import(ROOT + 'vendor/mp4-muxer.mjs');

function makeReader(file) {
  let buf = null, a = 0, b = 0; const BLOCK = 4 * 1024 * 1024;
  return async s => {
    if (s.data) return s.data;
    if (!buf || s.o < a || s.o + s.z > b) { a = s.o; const u = await file.slice(a, a + Math.max(s.z, BLOCK)).arrayBuffer(); buf = new Uint8Array(u); b = a + u.byteLength; }
    return buf.subarray(s.o - a, s.o - a + s.z);
  };
}
function vdesc(trak) {
  for (const e of trak.mdia.minf.stbl.stsd.entries) {
    const box = e.avcC || e.hvcC || e.vpcC || e.av1C;
    if (box) { const s = new DataStream(undefined, 0, DataStream.BIG_ENDIAN); box.write(s); return new Uint8Array(s.buffer, 8); }
  }
}
const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
// AAC setup bytes. QuickTime (.mov) files hide them inside a 'wave' box, so look for them in the raw bytes too.
async function aacConfig(file, trak, track) {
  const st = trak.mdia.minf.stbl.stsd;
  try { const d = st.entries[0].esds.esd.descs[0].descs[0]; if (d && d.data && d.data.length >= 2) return new Uint8Array(d.data); } catch (e) { }
  try {
    const u = new Uint8Array(await file.slice(st.start, st.start + st.size).arrayBuffer());
    for (let i = 0; i < u.length - 8; i++) if (u[i] === 101 && u[i + 1] === 115 && u[i + 2] === 100 && u[i + 3] === 115) {
      for (let j = i + 8; j < u.length - 3; j++) if (u[j] === 5) { let k = j + 1, n = 0, c; do { c = u[k++]; n = (n << 7) | (c & 127); } while (c & 128); if (n >= 2 && n <= 64 && k + n <= u.length) return u.slice(k, k + n); }
    }
  } catch (e) { }
  const ri = RATES.indexOf(track.audio.sample_rate), ch = track.audio.channel_count; if (ri < 0) return null;
  return new Uint8Array([(2 << 3) | (ri >> 1), ((ri & 1) << 7) | (ch << 3)]);
}
function rotation(track) {
  const m = track.matrix; if (!m) return 0;
  const d = (Math.round(Math.atan2(m[1] / 65536, m[0] / 65536) * 180 / Math.PI) + 360) % 360;
  return [0, 90, 180, 270].reduce((p, c) => Math.abs(c - d) < Math.abs(p - d) ? c : p, 0);
}
// Seconds to add so sample times match what a video player shows (edit list).
function editShift(trak, movieTS, ts) {
  let s = 0; const es = trak.edts && trak.edts.elst && trak.edts.elst.entries || [];
  for (const e of es) { if (e.media_time < 0) s += e.segment_duration / movieTS; else { s -= e.media_time / ts; break; } }
  return s;
}
export async function openMedia(file) {
  await loadBox();
  const mp4 = MP4Box.createFile(); let info = null, err = null;
  mp4.onError = e => err = e; mp4.onReady = i => info = i;
  const CH = 1024 * 1024; let off = 0, guard = 0;
  while (!info && !err && off < file.size && guard++ < 4000) {
    const b = await file.slice(off, off + CH).arrayBuffer(); b.fileStart = off;
    const nx = mp4.appendBuffer(b); off = nx > off ? nx : off + b.byteLength;
  }
  if (err || !info) throw Error('this file type cannot be read directly');
  const vt = info.videoTracks[0]; if (!vt) throw Error('no video track found');
  const at = info.audioTracks.find(t => /^mp4a/.test(t.codec)) || info.audioTracks[0] || null;
  const vk = mp4.getTrackById(vt.id), ak = at && mp4.getTrackById(at.id);
  let vsRaw = vk.samples || [], asRaw = ak ? ak.samples || [] : [];
  if (!vsRaw.length || vsRaw.length < vt.nb_samples) { // fragmented file: read it all
    const o = await readAll(file, vt.id, at && at.id); vsRaw = o.v; asRaw = o.a;
  }
  const conv = (l, trak) => { const sh = editShift(trak, info.timescale, trak.mdia.mdhd.timescale); return l.map(x => ({ o: x.offset, z: x.size, data: x.data || null, t: x.cts / x.timescale + sh, d: x.duration / x.timescale, key: !!x.is_sync })); };
  const vs = conv(vsRaw, vk), as = ak ? conv(asRaw, ak) : [];
  const rot = rotation(vt), cw = vt.video.width, ch = vt.video.height;
  let vcodec = vt.codec; if (vcodec.startsWith('vp08')) vcodec = 'vp8';
  const span = vs.length ? vs.reduce((m, x) => Math.max(m, x.t + x.d), 0) : 1;
  return { file, vs, as, rot, cw, ch, dw: rot % 180 ? ch : cw, dh: rot % 180 ? cw : ch, vcodec, desc: vdesc(vk), fps: vs.length / (span || 1), dur: span,
    aac: !!at && /^mp4a/.test(at.codec) ? await aacConfig(file, ak, at) : null, hasAudio: !!at, ach: at ? at.audio.channel_count : 0, arate: at ? at.audio.sample_rate : 0, reader: () => makeReader(file) };
}
async function readAll(file, vid, aid) {
  const mp4 = MP4Box.createFile(), out = { v: [], a: [] };
  mp4.onReady = () => { mp4.setExtractionOptions(vid, 'v', { nbSamples: 1e9 }); if (aid) mp4.setExtractionOptions(aid, 'a', { nbSamples: 1e9 }); mp4.start(); };
  mp4.onSamples = (_i, u, s) => out[u].push(...s);
  for (let o = 0; o < file.size; o += 8388608) { const b = await file.slice(o, o + 8388608).arrayBuffer(); b.fileStart = o; mp4.appendBuffer(b); }
  mp4.flush(); return out;
}
export async function pickDecoder(m) {
  const base = { codec: m.vcodec, codedWidth: m.cw, codedHeight: m.ch, description: m.desc };
  for (const hw of ['prefer-hardware', 'no-preference']) { const c = { ...base, hardwareAcceleration: hw }; try { if ((await VideoDecoder.isConfigSupported(c)).supported) return c; } catch (e) { } }
  throw Error('this browser cannot decode ' + m.vcodec.split('.')[0] + ' video here');
}
export const audioMeta = m => ({ decoderConfig: { codec: 'mp4a.40.2', numberOfChannels: m.ach, sampleRate: m.arate, description: m.aac } });
// Copies the original sound, packet by packet, for the kept parts. Stays in step with the picture across cuts.
export async function copyAudio(m, muxer, segs) {
  const rd = m.reader(); let pos = 0, target = 0, first = true;
  for (const g of segs) {
    const end = target + g.e - g.s, from = g.s + (pos - target);
    let i = m.as.findIndex(x => x.t + x.d / 2 >= from); if (i < 0) { target = end; continue; }
    for (; i < m.as.length && pos + m.as[i].d / 2 < end; i++) {
      const x = m.as[i];
      muxer.addAudioChunkRaw((await rd(x)).slice(), 'key', Math.round(pos * 1e6), Math.round(x.d * 1e6), first ? audioMeta(m) : undefined); first = false; pos += x.d;
    }
    target = end;
  }
  return !first;
}
// Only the sound, as a small .m4a, so the browser can decode it without touching the picture.
export async function audioOnly(m) {
  if (!m.aac || !m.as.length) return null;
  const { Muxer, ArrayBufferTarget } = await loadMuxer(), target = new ArrayBufferTarget();
  const mx = new Muxer({ target, fastStart: 'in-memory', firstTimestampBehavior: 'offset', audio: { codec: 'aac', numberOfChannels: m.ach, sampleRate: m.arate } });
  await copyAudio(m, mx, [{ s: 0, e: m.dur + 1 }]); mx.finalize(); return target.buffer;
}
export const nextFree = (...cs) => new Promise(r => {
  let done = false; const ev = cs.some(c => 'ondequeue' in c);
  const fin = () => { if (done) return; done = true; cs.forEach(c => c.removeEventListener && c.removeEventListener('dequeue', fin)); r(); };
  cs.forEach(c => c.addEventListener && c.addEventListener('dequeue', fin)); setTimeout(fin, ev ? 40 : 6);
});
