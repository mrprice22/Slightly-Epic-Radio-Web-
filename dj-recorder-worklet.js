// Slightly Epic Radio DJ: recorder tap (AudioWorklet).
// Sits on the mix bus. While recording it collects stereo blocks of the mix
// and posts them to the main thread, which hands them to dj-record-worker.js.
const BLOCK = 8192; // frames per message (~0.17s at 48 kHz)

class RecorderTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.alloc();
    this.port.onmessage = (e) => {
      if (e.data === 'start') { this.alloc(); this.on = true; }
      else if (e.data === 'stop') {
        this.on = false;
        this.flush();
        this.port.postMessage({ type: 'stopped' });
      }
    };
  }

  alloc() {
    this.l = new Float32Array(BLOCK);
    this.r = new Float32Array(BLOCK);
    this.n = 0;
  }

  flush() {
    if (!this.n) return;
    const l = this.l.slice(0, this.n), r = this.r.slice(0, this.n);
    this.port.postMessage({ type: 'pcm', l, r }, [l.buffer, r.buffer]);
    this.alloc();
  }

  process(inputs) {
    if (!this.on) return true;
    const input = inputs[0] || [];
    const frames = input[0] ? input[0].length : 128;
    const inL = input[0], inR = input[1] || input[0];
    for (let i = 0; i < frames; i++) {
      // No channels means nothing is connected: record silence so the
      // recording's timeline still matches real time.
      this.l[this.n] = inL ? inL[i] : 0;
      this.r[this.n] = inR ? inR[i] : 0;
      if (++this.n === BLOCK) {
        const l = this.l, r = this.r;
        this.port.postMessage({ type: 'pcm', l, r }, [l.buffer, r.buffer]);
        this.alloc();
      }
    }
    return true;
  }
}

registerProcessor('recorder-tap', RecorderTap);
