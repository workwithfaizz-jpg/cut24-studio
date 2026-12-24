// Makes timeline thumbnails and a light copy of the video for smooth editing. The export never uses this copy.
import { openMedia, pickDecoder, loadMuxer, copyAudio, nextFree } from './media.js?v=25';
const draw = (g, f, rot, W, H) => { g.save(); g.translate(W / 2, H / 2); g.rotate(rot * Math.PI / 180); const w = rot % 180 ? H : W, h = rot % 180 ? W : H; g.drawImage(f, -w / 2, -h / 2, w, h); g.restore(); };
async function thumbs(m, step, id) {
  const cfg = await pickDecoder(m), keys = m.vs.filter(x => x.key), rd = m.reader(), need = [];
  for (let t = 0, i = 0; t < m.dur; t += step, i++) { let k = keys[0]; for (const x of keys) { if (x.t <= t + 0.05) k = x; else break; } if (!need.length || need[need.length - 1].k !== k) need.push({ k, idx: [i] }); else need[need.length - 1].idx.push(i); }
  const H = 64, W = Math.max(20, Math.round(64 * m.dw / m.dh)); let n = 0, err = null;
  const dec = new VideoDecoder({ output: f => { const c = new OffscreenCanvas(W, H); draw(c.getContext('2d'), f, m.rot, W, H); f.close(); const b = c.transferToImageBitmap(); const q = need[n++]; if (q) postMessage({ id, thumb: b, idx: q.idx }, [b]); else b.close(); }, error: e => err = e });
  dec.configure(cfg);
  for (const q of need) { if (err) break; dec.decode(new EncodedVideoChunk({ type: 'key', timestamp: Math.round(q.k.t * 1e6), data: await rd(q.k) })); while (!err && dec.decodeQueueSize > 2) await nextFree(dec); }
  if (!err) await dec.flush(); try { dec.close(); } catch (e) { }
}
async function light(m, short, id) {
  if (m.hasAudio && !m.aac) throw Error('sound cannot be copied');
  const s = Math.min(1, short / Math.min(m.dw, m.dh)), W = Math.round(m.dw * s / 2) * 2, H = Math.round(m.dh * s / 2) * 2;
  const dcfg = await pickDecoder(m); let ecfg = null;
  for (const hw of ['prefer-hardware', 'no-preference']) for (const codec of ['avc1.4d0028', 'avc1.42e028', 'avc1.42e01f']) { if (ecfg) break; const c = { codec, width: W, height: H, bitrate: 3500000, framerate: 30, hardwareAcceleration: hw, latencyMode: 'realtime', avc: { format: 'avc' } }; try { if ((await VideoEncoder.isConfigSupported(c)).supported) ecfg = c; } catch (e) { } }
  if (!ecfg) throw Error('no encoder');
  const { Muxer, ArrayBufferTarget } = await loadMuxer(), target = new ArrayBufferTarget();
  const mx = new Muxer({ target, fastStart: 'in-memory', firstTimestampBehavior: 'offset', video: { codec: 'avc', width: W, height: H }, ...(m.aac ? { audio: { codec: 'aac', numberOfChannels: m.ach, sampleRate: m.arate } } : {}) });
  if (m.aac) await copyAudio(m, mx, [{ s: 0, e: m.dur }]);
  const cv = new OffscreenCanvas(W, H), g = cv.getContext('2d', { alpha: false }); let err = null, last = -1, lastKey = -9, n = 0;
  const enc = new VideoEncoder({ output: (c, i) => { const u = new Uint8Array(c.byteLength); c.copyTo(u); mx.addVideoChunkRaw(u, c.type, c.timestamp, c.duration || 33333, i); }, error: e => err = err || e }); enc.configure(ecfg);
  const dec = new VideoDecoder({ output: f => { try { const t = f.timestamp / 1e6; n++; if (err || t < -0.001 || t - last < 1 / 31) return; last = t; draw(g, f, m.rot, W, H); const v = new VideoFrame(cv, { timestamp: Math.max(0, f.timestamp), duration: 33333 }); const key = t - lastKey >= 0.5; if (key) lastKey = t; enc.encode(v, { keyFrame: key }); v.close(); } catch (e) { err = err || e; } finally { f.close(); } }, error: e => err = err || e });
  dec.configure(dcfg); const rd = m.reader(); let lp = -1;
  for (let i = 0; i < m.vs.length && !err; i++) {
    const x = m.vs[i]; dec.decode(new EncodedVideoChunk({ type: x.key ? 'key' : 'delta', timestamp: Math.round(x.t * 1e6), data: await rd(x) }));
    while (!err && (dec.decodeQueueSize > 4 || enc.encodeQueueSize > 4)) await nextFree(dec, enc);
    const p = Math.round(i / m.vs.length * 100); if (p !== lp) { lp = p; postMessage({ id, progress: p }); }
  }
  if (!err) await dec.flush(); if (!err) await enc.flush(); try { dec.close(); enc.close(); } catch (e) { } if (err) throw err; if (!n) throw Error('no frames');
  mx.finalize(); return new Blob([target.buffer], { type: 'video/mp4' });
}
onmessage = async e => { const { id, file, step, short } = e.data;
  try { const m = await openMedia(file); try { await thumbs(m, step, id); } catch (x) { console.warn('thumbs', x); } postMessage({ id, thumbsDone: true });
    postMessage({ id, done: true, blob: short ? await light(m, short, id) : null }); }
  catch (x) { postMessage({ id, error: String(x && x.message || x) }); } };
