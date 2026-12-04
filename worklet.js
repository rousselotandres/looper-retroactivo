// Captura de audio: junta bloques de 128 muestras y los manda al hilo principal.
class RecProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.channel = (options.processorOptions && options.processorOptions.channel) || 'mix';
    this.size = 2048;
    this.buf = new Float32Array(this.size);
    this.n = 0;
    this.port.onmessage = (e) => { if (e.data && e.data.channel) this.channel = e.data.channel; };
  }
  process(inputs) {
    const inp = inputs[0];
    if (!inp || !inp.length) return true;
    const L = inp[0], R = inp[1] || inp[0], N = L.length, ch = this.channel;
    for (let i = 0; i < N; i++) {
      this.buf[this.n++] = ch === 'L' ? L[i] : ch === 'R' ? R[i] : (L[i] + R[i]) * 0.5;
      if (this.n === this.size) {
        this.port.postMessage(this.buf, [this.buf.buffer]);
        this.buf = new Float32Array(this.size);
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor('rec', RecProcessor);
