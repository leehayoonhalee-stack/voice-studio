// mp3-worker.js — offline MP3 encoding with lamejs (vendor/lamejs, LGPL). Engine owner.
// Module worker: { id, samples: Int16Array (mono), sampleRate, kbps } → { id, ok, result: Uint8Array[] }
// Also importable on the main thread as a fallback (encodeMp3).
import { Mp3Encoder } from '../../vendor/lamejs/lamejs.js';

export async function encodeMp3(samples, sampleRate, kbps = 128) {
  const enc = new Mp3Encoder(1, sampleRate, kbps);
  const out = [];
  const BLOCK = 1152 * 20;
  for (let i = 0; i < samples.length; i += BLOCK) {
    const buf = enc.encodeBuffer(samples.subarray(i, i + BLOCK));
    if (buf.length) out.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.length).slice());
  }
  const end = enc.flush();
  if (end.length) out.push(new Uint8Array(end.buffer, end.byteOffset, end.length).slice());
  return out;
}

const isWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;
if (isWorker) {
  self.onmessage = async (e) => {
    const { id, samples, sampleRate, kbps } = e.data;
    try {
      const chunks = await encodeMp3(samples, sampleRate, kbps);
      self.postMessage({ id, ok: true, result: chunks }, chunks.map((c) => c.buffer));
    } catch (err) {
      self.postMessage({ id, ok: false, error: String(err?.message || err) });
    }
  };
}
