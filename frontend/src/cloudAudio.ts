import type { Coach } from "./coach";
import { apiBaseUrl } from "./services/api";

export function cloudAudio(coach: Coach, command: (text:string)=>void, failed:()=>void, connected = () => {}) {
  const previous = coach.stream;
  const context = new AudioContext({sampleRate:16000});
  let lastVoice = 0;
  let stream: MediaStream | undefined;
  let socket: WebSocket | undefined;
  let closed = false, ready = false, attempts = 0, timer = 0, watchdog = 0;
  const url = new URL(apiBaseUrl + "/api/voice/listen", location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  function hearing(text = "") {
    coach.hearInput(text);
    clearTimeout(watchdog);
    watchdog = window.setTimeout(() => coach.hearing(false), 2000);
  }
  function connect() {
    const ws = socket = new WebSocket(url);
    timer = window.setTimeout(() => ws.close(), 6000);
    ws.onmessage = event => {
      if (closed) return;
      const data = JSON.parse(event.data);
      if (data.type === "ready") {
        ready = true;
        connected();
        clearTimeout(timer);
        timer = window.setTimeout(() => { attempts = 0; }, 15000);
      } else if (data.type === "final") {
        clearTimeout(watchdog);
        if (coach.hearInput(data.text || "",true)) {
          coach.receivedSpeech(lastVoice || performance.now());
          lastVoice = 0;
          command(data.text);
        }
      } else hearing(data.text);
    };
    ws.onclose = () => {
      clearTimeout(timer);
      ready = false;
      if (closed) return;
      coach.hearing(false);
      if (++attempts > 3) failed();
      else timer = window.setTimeout(connect, 250 * 2**attempts);
    };
  }
  async function start() {
    await context.resume();
    if (closed) return;
    await context.audioWorklet.addModule(import.meta.env.BASE_URL+"voice-capture.js");
    if (closed) return;
    stream = await navigator.mediaDevices.getUserMedia({audio:{
      channelCount:1, echoCancellation:true, noiseSuppression:true, autoGainControl:true
    }});
    if (closed) { stream.getTracks().forEach(t=>t.stop()); return; }
    stream.getAudioTracks()[0].onended = () => { if (!closed) failed(); };
    const capture = new AudioWorkletNode(context,"capture");
    capture.port.onmessage = ({data}) => {
      if (closed || !ready || socket?.readyState !== WebSocket.OPEN) return;
      if (data.loud) lastVoice = performance.now();
      if (data.speech) hearing();
      if (socket.bufferedAmount > 32000) socket.close();
      else socket.send(data.pcm);
    };
    context.createMediaStreamSource(stream).connect(capture).connect(context.destination);
    coach.stream ??= (text,start,end,fallback) => playStream(context,text,start,end,fallback);
    connect();
  }
  void start().catch(() => { if (!closed) failed(); });
  return () => {
    closed = true;
    clearTimeout(timer);
    clearTimeout(watchdog);
    socket?.close();
    stream?.getTracks().forEach(t=>t.stop());
    coach.stream = previous;
    coach.stopConversation();
    coach.hearing(false);
    void context.close();
  };
}

// A playback-only context keeps spoken coaching independent of microphone access.
export function attachOutput(coach:Coach) {
  let context:AudioContext | undefined;
  coach.stream = (text,start,end,fallback) => {
    try {
      context ??= new AudioContext();
      if (context.state !== "running") {
        void context.resume().catch(()=>{});
        queueMicrotask(fallback);
        return ()=>{};
      }
      return playStream(context,text,start,end,fallback);
    } catch { queueMicrotask(fallback); return ()=>{}; }
  };
  return () => {
    coach.clear();
    coach.stream = undefined;
    void context?.close();
  };
}

function playStream(context: AudioContext, text:string, start:()=>void, end:()=>void, fallback:()=>void) {
  const controller = new AbortController();
  const sources = new Set<AudioBufferSourceNode>();
  let next = 0, stopped = false, done = false;
  const timer = window.setTimeout(() => controller.abort(), 2500);
  async function play() {
    const response = await fetch(apiBaseUrl+"/api/voice/speak", {
      method:"POST", credentials:"include", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({text}), signal:controller.signal
    });
    if (!response.ok || !response.body) throw Error();
    const reader = response.body.getReader();
    let carry = new Uint8Array();
    while (!stopped) {
      const chunk = await reader.read();
      if (chunk.done || stopped) break;
      const bytes = new Uint8Array(carry.length+chunk.value.length);
      bytes.set(carry); bytes.set(chunk.value,carry.length);
      carry = bytes.slice(bytes.length - bytes.length%2);
      const samples = new Int16Array(bytes.buffer,0,Math.floor(bytes.length/2));
      if (!samples.length) continue;
      const buffer = context.createBuffer(1,samples.length,24000);
      const channel = buffer.getChannelData(0);
      for (let i=0;i<samples.length;i++) channel[i] = samples[i]/32768;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      sources.add(source);
      source.onended = () => {
        sources.delete(source);
        if (!stopped && done && !sources.size) end();
      };
      if (!next) { clearTimeout(timer); start(); }
      next = Math.max(context.currentTime+0.015,next);
      source.start(next);
      next += buffer.duration;
    }
  }
  void play().catch(()=>{
    // If transport breaks after playback begins, stop queued fragments and
    // replay the complete response locally. Never restart a cancelled turn.
    if (stopped) return;
    stopped = true;
    for (const source of sources) source.stop();
    fallback();
  }).finally(()=>{
    clearTimeout(timer);
    done = true;
    if (!stopped && !next) fallback();
    else if (!stopped && !sources.size) end();
  });
  return () => {
    stopped = true;
    controller.abort();
    for (const source of sources) source.stop();
  };
}
