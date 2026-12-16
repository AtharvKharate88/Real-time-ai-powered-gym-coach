class Capture extends AudioWorkletProcessor {
  buffer = new Int16Array(800);
  index = 0;
  power = 0;
  floor = 0.004;
  voiced = 0;
  process(inputs) {
    const samples = inputs[0]?.[0];
    if (!samples) return true;
    for (const sample of samples) {
      this.buffer[this.index++] = Math.max(-1, Math.min(1, sample)) * 32767;
      this.power += sample * sample;
      if (this.index === this.buffer.length) {
        const rms = Math.sqrt(this.power / this.index);
        const loud = rms > Math.max(0.012, this.floor * 3);
        if (!loud) this.floor = this.floor * 0.95 + rms * 0.05;
        this.voiced = loud ? this.voiced + 1 : 0;
        this.port.postMessage({pcm: this.buffer, loud, speech: this.voiced === 2});
        this.index = this.power = 0;
      }
    }
    return true;
  }
}
registerProcessor("capture", Capture);
