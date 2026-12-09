// 녹음 파일 → 16kHz 모노 PCM → 6분 WAV 조각
// m4a(워치·휴대폰 음성 녹음)는 파일을 조금씩 읽어 풀기 때문에 1시간 넘는 녹음도 메모리를 적게 씀
// (mp4box로 꺼내고 WebCodecs로 풂). 그 밖의 형식이나 WebCodecs가 없는 브라우저는 통째로 풂
import { createFile, MP4BoxBuffer } from 'mp4box';

export const RATE = 16000;        // Gemini가 음성을 16kHz로 낮춰 듣기 때문에 그 이상은 필요 없음
export const CHUNK_SEC = 360;     // 조각 1개 6분 = WAV 약 11.5MB (요청 한도 20MB 안)
const TAIL_MERGE_SEC = 45;        // 마지막 조각이 이보다 짧으면 앞 조각에 붙임
const READ_STEP = 2 * 1024 * 1024;

/** 오디오 길이(초) — 재생 정보만 읽음 */
export function probeDuration(file) {
  return new Promise((res) => {
    const a = document.createElement('audio');
    const url = URL.createObjectURL(file);
    const done = (v) => { URL.revokeObjectURL(url); res(Number.isFinite(v) ? v : 0); };
    a.preload = 'metadata';
    a.onloadedmetadata = () => done(a.duration);
    a.onerror = () => done(0);
    a.src = url;
  });
}

/* ───────── 샘플링 낮추기 (구간 평균) ───────── */
class Downsampler {
  constructor(inRate, estSec) {
    this.step = inRate / RATE;
    this.out = new Int16Array(Math.ceil((estSec + 5) * RATE));
    this.n = 0;          // 만든 출력 샘플 수
    this.pos = 0;        // 지금까지 받은 입력 샘플 수
    this.acc = 0; this.cnt = 0;
  }
  push(mono) {
    for (let i = 0; i < mono.length; i++) {
      this.acc += mono[i]; this.cnt++;
      this.pos++;
      if (this.pos >= (this.n + 1) * this.step) this.emit();
    }
  }
  emit() {
    if (!this.cnt) return;
    if (this.n >= this.out.length) { const b = new Int16Array(Math.ceil(this.out.length * 1.25)); b.set(this.out); this.out = b; }
    const v = Math.max(-1, Math.min(1, this.acc / this.cnt));
    this.out[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
    this.acc = 0; this.cnt = 0;
  }
  end() { this.emit(); return this.out.subarray(0, this.n); }
}

/** AudioData(또는 AudioBuffer)의 채널들을 하나로 섞기 */
function monoOfAudioData(ad) {
  const n = ad.numberOfFrames, ch = ad.numberOfChannels;
  const mono = new Float32Array(n);
  const tmp = new Float32Array(n);
  for (let c = 0; c < ch; c++) {
    ad.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
    for (let i = 0; i < n; i++) mono[i] += tmp[i] / ch;
  }
  return mono;
}

/* ───────── m4a(MP4 상자) 길: 조금씩 읽어 풀기 ───────── */
/** 맨 바깥 상자 목록 [{type, pos, size}] — 머리 16바이트씩만 읽음 */
async function topBoxes(file) {
  const out = [];
  let pos = 0;
  while (pos + 8 <= file.size && out.length < 64) {
    const dv = new DataView(await file.slice(pos, pos + 16).arrayBuffer());
    let size = dv.getUint32(0);
    const type = String.fromCharCode(dv.getUint8(4), dv.getUint8(5), dv.getUint8(6), dv.getUint8(7));
    let hdr = 8;
    if (size === 1 && dv.byteLength >= 16) { size = Number(dv.getBigUint64(8)); hdr = 16; } else if (size === 0) size = file.size - pos;
    if (size < hdr) break;
    out.push({ type, pos, size });
    pos += size;
  }
  return out;
}

/** 상자 정보(moov)만 읽어 오디오 트랙과 샘플 위치 목록 얻기 */
async function readMovie(file) {
  const boxes = await topBoxes(file);
  const ftyp = boxes.find((b) => b.type === 'ftyp');
  const moov = boxes.find((b) => b.type === 'moov');
  if (!ftyp || !moov) throw new Error('MP4 정보 상자 없음');
  const ab = await new Blob([file.slice(ftyp.pos, ftyp.pos + ftyp.size), file.slice(moov.pos, moov.pos + moov.size)]).arrayBuffer();
  const mp4 = createFile();
  let movie = null;
  mp4.onReady = (m) => { movie = m; };
  mp4.onError = (m, msg) => console.warn('[YB-Receipt] mp4box', m, msg);
  mp4.appendBuffer(MP4BoxBuffer.fromArrayBuffer(ab, 0), true);
  mp4.flush();
  const track = movie?.audioTracks?.[0];
  if (!track) throw new Error('오디오 트랙 없음');
  const trak = mp4.getTrackById(track.id);
  const entry = trak?.mdia?.minf?.stbl?.stsd?.entries?.[0];
  const dsi = entry?.esds?.esd?.descs?.[0]?.descs?.[0]?.data;
  const codec = track.codec === 'mp4a' ? 'mp4a.40.2' : track.codec;
  const config = { codec, sampleRate: track.audio.sample_rate, numberOfChannels: track.audio.channel_count };
  if (dsi?.length) config.description = new Uint8Array(dsi);
  return { config, samples: trak.samples || [], total: track.duration / track.timescale || 0 };
}

async function decodeMp4(file, onProgress) {
  const { config, samples, total } = await readMovie(file);
  if (!samples.length) throw new Error('샘플 없음');
  const sup = await AudioDecoder.isConfigSupported(config).catch(() => null);
  if (!sup?.supported) throw new Error(`풀 수 없는 형식 ${config.codec}`);

  let ds = null, decErr = null;
  const dec = new AudioDecoder({
    output: (ad) => {
      try { ds ||= new Downsampler(ad.sampleRate, total); ds.push(monoOfAudioData(ad)); } finally { ad.close(); }
    },
    error: (e) => { decErr = e; },
  });
  dec.configure(config);

  // 이어진 샘플을 약 2MB씩 묶어 한 번에 읽음
  for (let i = 0; i < samples.length;) {
    const base = samples[i].offset;
    let j = i;
    while (j < samples.length && samples[j].offset + samples[j].size - base <= READ_STEP && samples[j].offset >= base) j++;
    if (j === i) j = i + 1;
    const end = Math.max(...samples.slice(i, j).map((s) => s.offset + s.size));
    const bytes = new Uint8Array(await file.slice(base, end).arrayBuffer());
    for (let k = i; k < j; k++) {
      const s = samples[k];
      dec.decode(new EncodedAudioChunk({
        type: 'key', timestamp: Math.round((1e6 * s.cts) / s.timescale), duration: Math.round((1e6 * s.duration) / s.timescale),
        data: bytes.subarray(s.offset - base, s.offset - base + s.size),
      }));
    }
    i = j;
    if (decErr) throw decErr;
    while (dec.decodeQueueSize > 200) await new Promise((r) => setTimeout(r, 10));
    onProgress?.(Math.min(i / samples.length, 0.99));
  }
  await dec.flush();
  dec.close();
  if (decErr) throw decErr;
  if (!ds) throw new Error('소리를 꺼내지 못함');
  onProgress?.(1);
  return ds.end();
}

/* ───────── 그 밖의 형식: 통째로 풀기 ───────── */
async function decodeWhole(file, onProgress) {
  onProgress?.(0.1);
  const buf = await file.arrayBuffer();
  const ctx = new OfflineAudioContext(1, RATE, RATE);
  const ab = await ctx.decodeAudioData(buf); // 16kHz로 바뀌어 나옴
  const ch = ab.numberOfChannels, n = ab.length;
  const out = new Int16Array(n);
  const data = Array.from({ length: ch }, (_, c) => ab.getChannelData(c));
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (let c = 0; c < ch; c++) v += data[c][i];
    v = Math.max(-1, Math.min(1, v / ch));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  onProgress?.(1);
  return out;
}

/**
 * 녹음 파일을 16kHz 모노 PCM(Int16)으로
 * @returns {Promise<Int16Array>}
 */
export async function decodeToPcm(file, onProgress) {
  const mp4ish = /\.(m4a|mp4|aac|3gp|m4b|mov)$/i.test(file.name || '') || /mp4|m4a|aac|3gpp/i.test(file.type || '');
  if (mp4ish && typeof AudioDecoder === 'function') {
    try { return await decodeMp4(file, onProgress); } catch (e) { console.warn('[YB-Receipt] 조금씩 풀기 실패, 통째로 풂', e); }
  }
  return decodeWhole(file, onProgress);
}

/** 조각 경계 [시작, 끝) 샘플 번호 목록 */
export function chunkRanges(len) {
  const size = CHUNK_SEC * RATE;
  const r = [];
  for (let s = 0; s < len; s += size) r.push([s, Math.min(s + size, len)]);
  if (r.length > 1 && r[r.length - 1][1] - r[r.length - 1][0] < TAIL_MERGE_SEC * RATE) {
    const last = r.pop();
    r[r.length - 1][1] = last[1];
  }
  return r;
}

/** PCM 일부 → WAV Blob */
export function wavBlob(pcm, start, end) {
  const n = end - start;
  const h = new DataView(new ArrayBuffer(44));
  const w = (o, s) => [...s].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); h.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, RATE, true); h.setUint32(28, RATE * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true);
  w(36, 'data'); h.setUint32(40, n * 2, true);
  return new Blob([h.buffer, pcm.slice(start, end).buffer], { type: 'audio/wav' });
}
