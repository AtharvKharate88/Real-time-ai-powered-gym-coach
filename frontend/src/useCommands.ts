import { attachOutput, cloudAudio } from "./cloudAudio";
import { useEffect, useRef, useState } from "react";
import type { Coach } from "./coach";

interface Recognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  abort(): void;
  onspeechstart(): void;
  onspeechend(): void;
  onresult(event: {resultIndex:number, results:ArrayLike<{isFinal:boolean, 0:{transcript:string}}> }): void;
  onerror(event: {error:string}): void;
  onend(): void;
}
type Browser = Window & { SpeechRecognition?: new()=>Recognition, webkitSpeechRecognition?: new()=>Recognition };

export function useCommands(coach: Coach, ended: boolean, command: (text:string)=>void) {
  const browser = window as Browser;
  const Engine = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
  const latest = useRef(command);
  latest.current = command;
  const [cloud,setCloud] = useState(true);
  const [ready,setReady] = useState(false);
  useEffect(()=>attachOutput(coach),[coach]);
  const [mic,setMic] = useState(false);
  const [notice,setNotice] = useState("");
  useEffect(() => {
    if (!mic || ended) return;
    if (cloud) {
      const hide = () => { if (document.hidden) setMic(false); };
      document.addEventListener("visibilitychange",hide);
      let stop: () => void;
      function fallback() {
        setReady(false);
        if (Engine) {
          setCloud(false);
          setNotice("Using browser recognition.");
        } else {
          setNotice("Mic unavailable. Check access and connection.");
          setMic(false);
        }
      }
      try {
        stop = cloudAudio(coach,text => latest.current(text),fallback,()=>setReady(true));
      } catch {
        document.removeEventListener("visibilitychange",hide);
        fallback();
        return;
      }
      return () => {
        document.removeEventListener("visibilitychange",hide);
        stop();
      };
    }
    if (!Engine) return;
    let closed = false, retries = 0, timer = 0;
    const recognition = new Engine();
    setReady(true);
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = "en-US";
    function fail() {
      setNotice("Voice input unavailable. Check microphone access and connection.");
      setMic(false);
    }
    function start() {
      try { recognition.start(); } catch { fail(); }
    }
    recognition.onspeechstart = () => { if (!closed) coach.hearing(true); };
    recognition.onspeechend = () => { if (!closed) coach.hearing(false); };
    recognition.onresult = event => {
      if (closed) return;
      retries = 0;
      for (let i=event.resultIndex; i<event.results.length; i++) {
        const result = event.results[i];
        coach.hearing(!result.isFinal);
        if (result.isFinal && !coach.isEcho(result[0].transcript)) latest.current(result[0].transcript);
      }
    };
    recognition.onerror = ({error}) => {
      if (closed || error === "no-speech") return;
      if (error !== "network" || ++retries > 3) fail();
    };
    recognition.onend = () => {
      if (closed) return;
      coach.hearing(false);
      timer = window.setTimeout(start, 300 * 2**retries);
    };
    function hide() { if (document.hidden) setMic(false); }
    document.addEventListener("visibilitychange",hide);
    start();
    return () => {
      closed = true;
      coach.stopConversation();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange",hide);
      recognition.abort();
      coach.hearing(false);
    };
  }, [Engine,coach,mic,ended,cloud]);
  return {mic, ready, notice, toggle() {
    setNotice("");
    setReady(false);
    setCloud(true);
    setMic(!mic);
  }};
}
