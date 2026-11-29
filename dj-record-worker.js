// Slightly Epic Radio DJ: recording encoder (Web Worker).
// Messages in:  {type:'start', format:'mp3'|'wav', sampleRate}
//               {type:'pcm', l: Float32Array, r: Float32Array}
//               {type:'stop'}
// Messages out: {type:'progress', bytes}
//               {type:'done', blob}
//               {type:'error', message}
'use strict';

var MP3_KBPS = 192;
var format = null, rate = 48000, encoder = null, chunks = [], bytes = 0, lastReport = 0;

function toInt16(f32) {
  var out = new Int16Array(f32.length);
  for (var i = 0; i < f32.length; i++) {
    var s = f32[i];
    s = s < -1 ? -1 : s > 1 ? 1 : s;
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function interleave(l, r) {
  var out = new Int16Array(l.length * 2);
  for (var i = 0, j = 0; i < l.length; i++) {
    var a = l[i], b = r[i];
    a = a < -1 ? -1 : a > 1 ? 1 : a;
    b = b < -1 ? -1 : b > 1 ? 1 : b;
    out[j++] = a < 0 ? a * 0x8000 : a * 0x7fff;
    out[j++] = b < 0 ? b * 0x8000 : b * 0x7fff;
  }
  return out;
}

function wavHeader(dataBytes, sampleRate) {
  var h = new DataView(new ArrayBuffer(44));
  var str = function (o, s) { for (var i = 0; i < s.length; i++) h.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); h.setUint32(4, 36 + dataBytes, true); str(8, 'WAVE');
  str(12, 'fmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); // PCM
  h.setUint16(22, 2, true); h.setUint32(24, sampleRate, true);
  h.setUint32(28, sampleRate * 4, true); h.setUint16(32, 4, true); h.setUint16(34, 16, true);
  str(36, 'data'); h.setUint32(40, dataBytes, true);
  return h.buffer;
}

function push(part) {
  if (!part || !part.length) return;
  chunks.push(part);
  bytes += part.byteLength;
}

function report() {
  var now = Date.now();
  if (now - lastReport > 500) { lastReport = now; postMessage({ type: 'progress', bytes: bytes }); }
}

onmessage = function (e) {
  var m = e.data;
  try {
    if (m.type === 'start') {
      format = m.format === 'wav' ? 'wav' : 'mp3';
      rate = m.sampleRate;
      chunks = []; bytes = 0; lastReport = 0;
      if (format === 'mp3') {
        if (typeof lamejs === 'undefined') importScripts('vendor/lame.min.js');
        encoder = new lamejs.Mp3Encoder(2, rate, MP3_KBPS);
      }
    } else if (m.type === 'pcm') {
      if (!format) return;
      if (format === 'mp3') push(encoder.encodeBuffer(toInt16(m.l), toInt16(m.r)));
      else push(interleave(m.l, m.r));
      report();
    } else if (m.type === 'stop') {
      if (!format) return;
      var blob;
      if (format === 'mp3') {
        push(encoder.flush());
        blob = new Blob(chunks, { type: 'audio/mpeg' });
      } else {
        blob = new Blob([wavHeader(bytes, rate)].concat(chunks), { type: 'audio/wav' });
      }
      chunks = []; encoder = null; format = null;
      postMessage({ type: 'done', blob: blob });
    }
  } catch (err) {
    chunks = []; encoder = null; format = null;
    postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};
