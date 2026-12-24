// Cut24 Studio fast render engine.
// The video file is read straight from disk, its frames are decoded and encoded by the
// browser's hardware video engine (WebCodecs), and each frame is put together on the GPU
// (WebGL). Nothing is played back, so the export does not run at playback speed.
import { openMedia, pickDecoder, loadMuxer, copyAudio, nextFree } from './media.js?v=25';

// Yield without timers, so a hidden tab is not slowed to one step per second.
const tick = () => new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = () => r(); c.port2.postMessage(0); });

export function webCodecsAvailable() {
  return typeof VideoDecoder !== 'undefined' && typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined' && typeof OffscreenCanvas !== 'undefined';
}

async function pickEncoder(W, H, fps, bitrate) {
  const codecs = ['avc1.640034', 'avc1.640033', 'avc1.640032', 'avc1.64002a', 'avc1.640028', 'avc1.4d0034', 'avc1.4d0028', 'avc1.42e034', 'avc1.42e028'];
  for (const hw of ['prefer-hardware', 'no-preference']) {
    for (const codec of codecs) {
      const cfg = { codec, width: W, height: H, bitrate, framerate: fps, hardwareAcceleration: hw, latencyMode: 'quality', avc: { format: 'avc' } };
      try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) return cfg; } catch (e) { }
    }
  }
  throw Error('this browser cannot encode H.264 at ' + W + 'x' + H);
}
async function pickAudioEncoder(ch, sr) {
  for (const [codec, mux] of [['mp4a.40.2', 'aac'], ['opus', 'opus']]) {
    for (const bitrate of [256000, 192000, 128000]) {
      const cfg = { codec, sampleRate: sr, numberOfChannels: ch, bitrate };
      try { if ((await AudioEncoder.isConfigSupported(cfg)).supported) return { cfg, mux }; } catch (e) { }
    }
  }
  return null;
}

/* ---------- GPU compositor ---------- */
const VS = `#version 300 es
in vec2 p; uniform vec4 r; uniform mat2 m; out vec2 uv;
void main(){ vec2 q=p*0.5+0.5; uv=m*(q-0.5)+0.5; vec2 xy=r.xy+q*r.zw; gl_Position=vec4(xy*2.0-1.0,0,1); gl_Position.y=-gl_Position.y; }`;
const FS = `#version 300 es
precision mediump float; in vec2 uv; uniform sampler2D t; uniform float dark; uniform vec2 px; uniform int blur; out vec4 o;
void main(){
 if(blur==1){ vec4 s=vec4(0); for(int i=-2;i<=2;i++)for(int j=-2;j<=2;j++){ s+=texture(t,uv+vec2(float(i),float(j))*px*1.5); } o=s/25.0; }
 else o=texture(t,uv);
 o.rgb*=dark; }`;

export class Compositor {
  constructor(W, H) {
    this.W = W; this.H = H;
    this.cv = new OffscreenCanvas(W, H);
    const gl = this.gl = this.cv.getContext('webgl2', { alpha: false, antialias: false, premultipliedAlpha: true, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
    if (!gl) throw Error('WebGL2 is not available');
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(s)); return s; };
    const pr = this.pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(pr));
    gl.useProgram(pr);
    const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(pr, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.u = {}; for (const n of ['r', 'm', 't', 'dark', 'px', 'blur']) this.u[n] = gl.getUniformLocation(pr, n);
    const mk = () => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v); return t; };
    this.tv = mk(); this.to = mk(); this.ts = mk();
    // small render target for the blurred background
    this.fb = gl.createFramebuffer(); this.sw = 96; this.shh = 96;
    gl.bindTexture(gl.TEXTURE_2D, this.ts); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 96, 96, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.ts, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.uniform1i(this.u.t, 0);
    // overlay layer (captions and headline), drawn with the normal 2D text engine
    this.ol = new OffscreenCanvas(W, H); this.og = this.ol.getContext('2d');
    this.olEmpty = true;
  }
  // rect in 0..1 output space, rot = clockwise degrees to apply to the source
  quad(tex, rect, rot, dark = 1, blur = 0, px = [0, 0]) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform4f(this.u.r, rect[0], rect[1], rect[2], rect[3]);
    const R = { 0: [1, 0, 0, 1], 90: [0, -1, 1, 0], 180: [-1, 0, 0, -1], 270: [0, 1, -1, 0] }[rot] || [1, 0, 0, 1];
    // output y and texture v both run top to bottom, so only the rotation is needed
    gl.uniformMatrix2fv(this.u.m, false, new Float32Array(R));
    gl.uniform1f(this.u.dark, dark); gl.uniform1i(this.u.blur, blur); gl.uniform2f(this.u.px, px[0], px[1]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  // frame: VideoFrame (or any image), dw/dh: size as displayed (after rotation)
  draw(frame, dw, dh, rot, fit, green, paintOverlay) {
    const gl = this.gl, W = this.W, H = this.H;
    gl.disable(gl.BLEND);
    gl.viewport(0, 0, W, H);
    if (green) { gl.clearColor(0, 1, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); }
    else {
      gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bindTexture(gl.TEXTURE_2D, this.tv);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      const sF = Math.max(W / dw, H / dh), sT = Math.min(W / dw, H / dh);
      if (fit === 'blur' && sF / sT > 1.01) {
        const sw = this.sw, shh = Math.max(8, Math.round(96 * Math.min(4, dh / dw)));
        if (shh !== this.shh) { this.shh = shh; gl.bindTexture(gl.TEXTURE_2D, this.ts); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, sw, shh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null); }
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.fb); gl.viewport(0, 0, sw, shh);
        this.quad(this.tv, [0, 0, 1, 1], rot);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H);
        const cw = dw * sF / W, ch = dh * sF / H;
        this.quad(this.ts, [(1 - cw * 1.1) / 2, (1 - ch * 1.1) / 2, cw * 1.1, ch * 1.1], 0, 0.8, 1, [1 / sw, 1 / shh]);
        gl.bindTexture(gl.TEXTURE_2D, this.tv);
      }
      const s = fit === 'fill' ? sF : sT, w = dw * s / W, h = dh * s / H;
      this.quad(this.tv, [(1 - w) / 2, (1 - h) / 2, w, h], rot);
    }
    // captions / headline layer
    const g = this.og;
    const had = !this.olEmpty;
    g.clearRect(0, 0, W, H);
    const drew = paintOverlay ? paintOverlay(g, W, H) : false;
    this.olEmpty = !drew;
    if (drew) {
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.bindTexture(gl.TEXTURE_2D, this.to);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.ol);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      this.quad(this.to, [0, 0, 1, 1], 0);
    }
    return had;
  }
}

// Same job on the 2D canvas, for devices whose WebGL runs in software.
export class Compositor2D {
  constructor(W, H) {
    this.W = W; this.H = H; this.cv = new OffscreenCanvas(W, H);
    this.g = this.cv.getContext('2d', { alpha: false });
    this.sm = new OffscreenCanvas(64, 64); this.sg = this.sm.getContext('2d');
  }
  draw(frame, dw, dh, rot, fit, green, paintOverlay) {
    const g = this.g, W = this.W, H = this.H;
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (green) { g.fillStyle = '#00FF00'; g.fillRect(0, 0, W, H); }
    else {
      g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
      const sF = Math.max(W / dw, H / dh), sT = Math.min(W / dw, H / dh);
      const put = (ctx, x, y, w, h) => { ctx.save(); ctx.translate(x + w / 2, y + h / 2); ctx.rotate(rot * Math.PI / 180); const rw = rot % 180 ? h : w, rh = rot % 180 ? w : h; ctx.drawImage(frame, -rw / 2, -rh / 2, rw, rh); ctx.restore(); };
      if (fit === 'blur' && sF / sT > 1.01) {
        const sw = 64, shh = Math.max(8, Math.round(64 * dh / dw)); if (this.sm.height !== shh) this.sm.height = shh;
        put(this.sg, 0, 0, sw, shh); g.filter = 'blur(' + Math.round(W / 60) + 'px) brightness(0.8)';
        const w = dw * sF * 1.1, h = dh * sF * 1.1; g.drawImage(this.sm, (W - w) / 2, (H - h) / 2, w, h); g.filter = 'none';
      }
      const s = fit === 'fill' ? sF : sT, w = dw * s, h = dh * s;
      put(g, (W - w) / 2, (H - h) / 2, w, h);
    }
    if (paintOverlay) { g.save(); paintOverlay(g, W, H); g.restore(); }
  }
}
function makeCompositor(W, H) {
  let soft = false;
  try { const c = new OffscreenCanvas(1, 1).getContext('webgl2'); const e = c && c.getExtension('WEBGL_debug_renderer_info'); const r = c ? String(c.getParameter(e ? e.UNMASKED_RENDERER_WEBGL : c.RENDERER)) : ''; soft = !c || /swiftshader|llvmpipe|software|basic render/i.test(r); } catch (e) { soft = true; }
  if (!soft) { try { return { c: new Compositor(W, H), kind: 'gpu' }; } catch (e) { console.warn('WebGL compositor failed', e); } }
  return { c: new Compositor2D(W, H), kind: '2d' };
}

/* ---------- export ---------- */
// opts: file, segs [{s,e}] in source seconds, W, H, bitrate, fit, green,
//       paint(g,W,H,t) -> true if it drew anything, audio {channels:[Float32Array], rate} for cut videos,
//       onProgress(fraction, text), signal {cancel}
export async function fastExport(opts) {
  if (!webCodecsAvailable()) throw Error('fast export needs a newer browser');
  const { file, segs, W, H, onProgress = () => { } } = opts;
  const t0 = performance.now();
  onProgress(0, 'Reading video');
  const m = await openMedia(file), { rot, dw, dh, vs, as } = m, at = m.hasAudio;
  const fps = Math.max(1, Math.min(120, m.fps)) || 30;

  // which source frames survive the cuts
  const S = segs.map(x => ({ s: x.s, e: x.e }));
  const offs = []; { let a = 0; for (const g of S) { offs.push(a); a += g.e - g.s; } }
  const total = S.reduce((a, g) => a + g.e - g.s, 0);
  const segOf = t => { for (let i = 0; i < S.length; i++) if (t >= S[i].s - 0.0005 && t < S[i].e) return i; return -1; };
  // group samples into keyframe groups and keep only groups that hold a wanted frame
  const gops = []; let cur = null;
  vs.forEach((x, i) => { if (x.key || !cur) { cur = { a: i, b: i, need: false }; gops.push(cur); } cur.b = i; if (segOf(x.t) >= 0) cur.need = true; });
  const feed = [];
  for (const g of gops) if (g.need) for (let i = g.a; i <= g.b; i++) feed.push(i);
  const wanted = vs.reduce((a, x) => a + (segOf(x.t) >= 0 ? 1 : 0), 0) || 1;

  const decCfg = await pickDecoder(m);
  const encCfg = await pickEncoder(W, H, Math.round(fps), opts.bitrate);
  const { Muxer, StreamTarget } = await loadMuxer();

  // audio: copy the original when nothing was cut, otherwise re-encode in stereo
  const uncut = S.length === 1 && S[0].s <= 0.02 && S[0].e >= m.dur - 0.1;
  let audioMode = 'none', aMux = null, aEnc = null;
  const canCopy = m.aac && as.length, copyMux = { codec: 'aac', numberOfChannels: m.ach, sampleRate: m.arate };
  if (uncut && canCopy) { audioMode = 'copy'; aMux = copyMux; }
  else if (opts.audio && opts.audio.channels && opts.audio.channels.length && typeof AudioEncoder !== 'undefined') {
    const nch = Math.min(2, opts.audio.channels.length);
    aEnc = await pickAudioEncoder(nch, opts.audio.rate);
    if (aEnc) { audioMode = 'encode'; aMux = { codec: aEnc.mux, numberOfChannels: nch, sampleRate: opts.audio.rate }; }
  }
  if (audioMode === 'none' && canCopy) { audioMode = 'copy'; aMux = copyMux; }
  if (at && audioMode === 'none') throw Error('this browser cannot write the audio here');

  // finished parts go into Blobs as we go, so long 4K exports do not fill the memory
  const parts = []; let end = 0;
  const target = new StreamTarget({ chunked: true, chunkSize: 4 * 1024 * 1024, onData: (data, position) => {
    if (position === end) { parts.push({ p: position, b: new Blob([data]), n: data.byteLength }); end += data.byteLength; return; }
    let at0 = position, rest = data.slice();
    for (const q of parts) { if (!rest.length) break; if (at0 >= q.p && at0 < q.p + q.n) { const k = at0 - q.p, l = Math.min(rest.length, q.n - k); q.b = new Blob([q.b.slice(0, k), rest.subarray(0, l), q.b.slice(k + l)]); rest = rest.subarray(l); at0 += l; } }
    if (rest.length) { parts.push({ p: at0, b: new Blob([rest]), n: rest.length }); end = Math.max(end, at0 + rest.length); }
  } });
  const muxer = new Muxer({ target, fastStart: false, firstTimestampBehavior: 'offset', video: { codec: 'avc', width: W, height: H, frameRate: Math.round(fps) }, ...(aMux ? { audio: aMux } : {}) });

  let fail = null;
  // audio first, it is quick
  if (audioMode === 'copy') {
    await copyAudio(m, muxer, S);
  } else if (audioMode === 'encode') {
    onProgress(0.05, 'Preparing audio');
    const enc = new AudioEncoder({ output: (c, m) => muxer.addAudioChunk(c, m), error: e => fail = fail || e });
    enc.configure(aEnc.cfg);
    const sr = opts.audio.rate, chs = opts.audio.channels.slice(0, aMux.numberOfChannels), N = 4096, fade = Math.round(sr * 0.004);
    let pos = 0;
    for (const g of S) {
      const a = Math.max(0, Math.floor(g.s * sr)), b = Math.min(chs[0].length, Math.floor(g.e * sr)), len = b - a;
      for (let i = 0; i < len; i += N) {
        const n = Math.min(N, len - i), buf = new Float32Array(n * chs.length);
        chs.forEach((c, ci) => {
          buf.set(c.subarray(a + i, a + i + n), ci * n);
          for (let j = 0; j < n; j++) { const q = i + j, f = Math.min(1, q / fade, (len - 1 - q) / fade); if (f < 1) buf[ci * n + j] *= Math.max(0, f); }
        });
        const ad = new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: n, numberOfChannels: chs.length, timestamp: Math.round(pos / sr * 1e6), data: buf });
        enc.encode(ad); ad.close(); pos += n;
        if (enc.encodeQueueSize > 32) await tick();
      }
    }
    await enc.flush(); enc.close();
  }

  // video
  let { c: comp, kind: compKind } = makeCompositor(W, H);
  // try both ways of putting frames together on the first frames and keep the faster one
  let probe = compKind === 'gpu' ? { n: 0, gpu: 0, d2: 0, alt: null } : null;
  const stats = { draw: 0 };
  let done = 0, lastOut = -1, lastKey = -1e12, lastUI = 0;
  const enc = new VideoEncoder({ output: (c, i) => { const u = new Uint8Array(c.byteLength); c.copyTo(u); muxer.addVideoChunkRaw(u, c.type, c.timestamp, c.duration || frameDur, i); }, error: e => fail = fail || e });
  enc.configure(encCfg);
  const frameDur = Math.round(1e6 / fps);
  const dec = new VideoDecoder({
    output: frame => {
      try {
        if (fail) return;
        const t = frame.timestamp / 1e6, si = segOf(t);
        if (si < 0) return;
        const out = Math.round((offs[si] + t - S[si].s) * 1e6);
        if (out <= lastOut) return;
        lastOut = out;
        let use = comp;
        if (probe) { probe.n++; if (probe.n > 12 && probe.n <= 24) use = probe.alt || (probe.alt = new Compositor2D(W, H)); }
        const q0 = performance.now();
        use.draw(frame, dw, dh, rot, opts.fit, opts.green, (g, w, h) => opts.paint(g, w, h, t));
        const vf = new VideoFrame(use.cv, { timestamp: out, duration: frameDur });
        const dt = performance.now() - q0; stats.draw += dt;
        if (probe) {
          if (probe.n > 2 && probe.n <= 12) probe.gpu += dt; else if (probe.n > 14 && probe.n <= 24) probe.d2 += dt;
          if (probe.n === 24) { if (probe.d2 < probe.gpu * 0.8) { comp = probe.alt; compKind = '2d (faster here)'; } probe = null; }
        }
        const key = out - lastKey >= 2e6;
        if (key) lastKey = out;
        enc.encode(vf, { keyFrame: key }); vf.close();
        done++;
        const now = performance.now();
        if (now - lastUI > 120) { lastUI = now; onProgress(0.06 + 0.92 * Math.min(1, done / wanted), 'Exporting'); }
      } catch (e) { fail = fail || e; }
      finally { frame.close(); }
    },
    error: e => fail = fail || e
  });
  dec.configure(decCfg);
  const rd = m.reader();
  for (const i of feed) {
    if (fail) break;
    if (opts.signal && opts.signal.cancel) throw Error('export cancelled');
    const x = vs[i];
    dec.decode(new EncodedVideoChunk({ type: x.key ? 'key' : 'delta', timestamp: Math.round(x.t * 1e6), duration: Math.round(x.d * 1e6), data: await rd(x) }));
    while (!fail && (dec.decodeQueueSize > 4 || enc.encodeQueueSize > 4)) await nextFree(dec, enc);
  }
  if (!fail) await dec.flush();
  dec.close();
  if (!fail) await enc.flush();
  try { enc.close(); } catch (e) { }
  if (fail) throw (fail instanceof Error ? fail : Error(String(fail)));
  if (!done) throw Error('no frames were exported');
  onProgress(0.99, 'Saving file');
  muxer.finalize();
  return { blob: new Blob(parts.map(q => q.b), { type: 'video/mp4' }), secs: (performance.now() - t0) / 1000, frames: done, audio: audioMode, rot, total, drawMs: Math.round(stats.draw), comp: compKind, hw: encCfg.hardwareAcceleration, codec: encCfg.codec };
}
