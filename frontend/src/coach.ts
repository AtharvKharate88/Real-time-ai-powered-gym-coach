import type { Exercise } from "./services/api";

type Cue = { kind: "tip" | "rep" | "set" | "form" | "answer" | "safety", text: string, at: number };
const priority = { tip: 1, rep: 1, set: 2, form: 3, answer: 4, safety: 5 };

export class Coach {
  private pending = new Map<Cue["kind"], Cue>();
  private current?: Cue;
  private spoken = new Map<string, number>();
  private candidate = "";
  private since = 0;
  private observed = -Infinity;
  private lastCorrection = "";
  private detail = "";
  private reminderSent = false;
  private visibleSince?: number;
  private positive = "";
  private positiveSince = 0;
  private nextPositive = 0;
  private lastTip = -Infinity;
  private setup = "";
  private frameHint = "Step back until your working joints are visible.";

  begin(setup:string, frameHint:string) {
    this.setup = setup;
    this.frameHint = frameHint;
    this.reminderSent = false;
    this.nextPositive = performance.now()+4500;
    this.say("tip",setup);
  }
  private repIssue = "";
  private recentIssues: string[] = [];
  completedRep() {
    this.recentIssues = [...this.recentIssues,this.repIssue].slice(-2);
    this.repIssue = "";
  }
  private listening = false;
  private recentOutput = "";
  private echoUntil = -Infinity;
  private outputActive = false;

  isEcho(raw: string) {
    if (!this.outputActive && performance.now() > this.echoUntil) return false;
    const words = echoText(raw);
    if (!words || !this.recentOutput) return false;
    // A final transcript can contain just one sentence from a longer spoken reply.
    if (words === this.recentOutput) return true;
    if (/^(stop|pause|resume|start|end|confirm)$/.test(words)) return false;
    const output = " " + this.recentOutput + " ";
    if (output.includes(" " + words + " ")) return true;
    if (intent(raw) === "safety") return false;
    const tokens = words.split(" ");
    if (tokens.length < 4) return false;
    const spoken = new Set(this.recentOutput.split(" "));
    return tokens.filter(word=>spoken.has(word)).length / tokens.length >= 0.8;
  }

  // Noise, breathing and provider speech-start events are not proof of a new
  // turn. During playback wait for recognized words before cancelling.
  hearInput(raw = "", final = false) {
    const text = normalize(raw);
    if (text && this.isEcho(text)) {
      if (final) this.hearing(false);
      return false;
    }
    // Ignore short filler sounds even when the recognizer marks them final.
    if (this.current && /^(uh|um|ah|oh|hmm|yeah|okay|ok|the|and|you)$/.test(text)) return false;
    if (this.current && !final && !/^(pause|stop|resume|start|end|hey coach|how|what|why|when|can you|could you|change|switch)\b/.test(text)
        && intent(text) !== "safety") return false;
    if (text || (!final && !this.current)) this.hearing(true);
    if (final) this.hearing(false);
    return final && !!text;
  }

  private finishOutput() {
    if (this.outputActive) this.echoUntil = performance.now()+1600;
    this.outputActive = false;
  }
  cooldown = 7000;
  private proactive = true;
  private nextTip = 0;
  private tipRequest?: AbortController;
  get enabled() { return this.proactive; }
  set enabled(on: boolean) {
    this.proactive = on;
    if (on) return;
    this.stopTip();
    for (const kind of ["rep","set","form"] as const) this.pending.delete(kind);
    if (this.current && !["answer","safety"].includes(this.current.kind)) this.cancel();
  }
  private stopTip() {
    this.tipRequest?.abort();
    this.tipRequest = undefined;
    this.pending.delete("tip");
    if (this.current?.kind === "tip") this.cancel();
  }
  async coachRep(base:string,exercise:Exercise,reps:number,sets:number,perSet:number,seconds:number) {
    const now = performance.now();
    const issue = this.recentIssues[this.recentIssues.length-1] || "";
    const rep = reps % perSet;
    if (!this.enabled || this.listening || now < this.nextTip || reps >= sets*perSet ||
        (!issue && rep !== 1 && rep !== 0 && rep !== Math.ceil(perSet/2))) return;
    if (this.tipRequest) return;
    this.nextTip = now + 20000;
    const controller = this.tipRequest = new AbortController();
    const timer = setTimeout(()=>controller.abort(),1800);
    let delivered = false;
    try {
      const response = await fetch(base+"/api/voice/turn", {
        method:"POST",credentials:"include",signal:controller.signal,
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({exercise,proactive:true,
          text:issue ? "Give one short tip for the last rep's form issue." :
            "Give one short pacing or technique cue for the next rep, or encourage a break between sets.",
          context:{phase:"running",reps,target_sets:sets,reps_per_set:perSet,
            elapsed_seconds:seconds,form_issue:issue}})
      });
      if (!response.ok) return;
      const tool = await response.json();
      if (controller.signal.aborted || this.listening || !this.enabled ||
          !["explain","encourage"].includes(tool.name) || typeof tool.reply !== "string") return;
      const tip = tool.reply.trim();
      if (tip && tip.length <= 160 && !/\d/.test(tip)) {
        delivered = true;
        this.say("tip",tip,now);
      }
    } catch { /* Local counts and corrections continue if Groq is unavailable. */ }
    finally {
      clearTimeout(timer);
      if (this.tipRequest === controller) {
        this.tipRequest = undefined;
        if (!delivered && this.setup && !this.candidate && performance.now()-this.lastTip > 12000)
          this.say("tip",this.setup);
      }
    }
  }
  private responseAt?: number;
  receivedSpeech(at = performance.now()) {
    this.responseAt = at;
  }

  stream?: (text:string, start:()=>void, end:()=>void, fallback:()=>void)=>()=>void;
  private stopStream?: ()=>void;
  interrupt?: ()=>void;

  private cancel() {
    const active = this.current;
    this.finishOutput();
    this.current = undefined;
    if (this.stopStream) { this.stopStream(); this.stopStream = undefined; }
    else if (active) window.speechSynthesis?.cancel();
  }
  stopConversation() {
    this.interrupt?.();
    this.pending.delete("answer");
    if (this.current?.kind === "answer") this.cancel();
  }
  clear() {
    this.stopTip();
    this.interrupt?.();
    this.pending.clear();
    this.cancel();
    this.repIssue = "";
    this.candidate = "";
    this.observed = -Infinity;
    this.visibleSince = undefined;
    this.positive = "";
    this.detail = "";
  }
  hearing(value: boolean) {
    this.listening = value;
    if (value) {
      this.stopTip();
      this.interrupt?.();
      this.pending.clear();
      this.cancel();
    } else this.play();
  }
  say(kind: Cue["kind"], text: string, at = performance.now()) {
    if (kind === "answer" || kind === "safety") this.stopTip();
    else if (!this.enabled) return;
    if ((!window.speechSynthesis && !this.stream) || (this.listening && kind !== "safety")) return;
    if (kind === "safety") this.pending.clear();
    if (kind === "set") this.pending.delete("rep");
    if (this.current && priority[kind] > priority[this.current.kind]) this.cancel();
    this.pending.set(kind, {kind,text,at});
    this.play();
  }
  private play() {
    if (this.current || this.listening) return;
    for (const cue of [...this.pending.values()].sort((a,b) => priority[b.kind]-priority[a.kind])) {
      this.pending.delete(cue.kind);
      const age = performance.now()-cue.at;
      if (age > (cue.kind === "tip" ? 2700 : cue.kind === "rep" ? 750 : cue.kind === "form" ? 1400 : 5000)) continue;
      this.current = cue;
      const start = () => {
        if (this.current !== cue) return;
        if (cue.kind === "answer" && this.responseAt !== undefined) {
          console.debug("coach response ms", Math.round(performance.now()-this.responseAt));
          this.responseAt = undefined;
        }
        this.recentOutput = echoText(cue.text);
        this.outputActive = true;
        console.debug("coach speech start", cue.kind, Math.round(performance.now()-cue.at), "ms");
        if (cue.kind === "tip") this.lastTip = performance.now();
        if (cue.kind === "form") this.spoken.set(cue.text, performance.now());
      };
      const end = () => {
        if (this.current === cue) { this.finishOutput(); this.stopStream = undefined; this.current = undefined; this.play(); }
      };
      const deviceVoice = window.speechSynthesis?.getVoices?.().find(v=>v.localService && /^en[-_]/i.test(v.lang));
      const local = () => {
        if (this.current !== cue) return;
        this.stopStream = undefined;
        if (!window.speechSynthesis) return end();
        const sentences = cue.text.split(/(?<=[.!?])\s+/);
        const speakNext = (index:number) => {
          if (this.current !== cue) return;
          const speech = new SpeechSynthesisUtterance(sentences[index]);
          speech.lang = deviceVoice?.lang ?? "en-US";
          if (deviceVoice) speech.voice = deviceVoice;
          if (!index) speech.onstart = start;
          speech.onend = () => index+1 < sentences.length ? speakNext(index+1) : end();
          speech.onerror = end;
          window.speechSynthesis.speak(speech);
        };
        speakNext(0);
      };
      if (this.stream && !deviceVoice && (cue.kind !== "rep" || !window.speechSynthesis)) this.stopStream = this.stream(cue.text,start,end,local);
      else local();
      break;
    }
  }
  observe(issue: string | null, now = performance.now(), detail = "", positive = "") {
    const text = issue ?? this.frameHint;
    const gap = now-this.observed > 1000;
    this.detail = detail;
    if (text !== this.candidate || gap) {
      this.pending.delete("form");
      if (this.current?.kind === "form") this.cancel();
      this.candidate = text;
      this.since = now;
    }
    this.observed = now;
    this.play();
    if (positive !== this.positive || gap) {
      this.positive = positive;
      this.positiveSince = now;
    }
    if (issue === null) {
      this.visibleSince = undefined;
      if (!this.reminderSent && now-this.since >= 2500 && this.enabled && !this.listening) {
        this.reminderSent = true;
        this.say("form",text,now);
      }
      return;
    }
    if (gap || this.visibleSince === undefined) this.visibleSince = now;
    if (now-this.visibleSince >= 5000) this.reminderSent = false;
    if (!text) {
      if (positive && now-this.positiveSince >= 1200 && now >= this.nextPositive &&
          now-this.lastTip >= 4500 && !this.current && !this.listening && this.enabled) {
        this.say("tip",positive,now);
        this.nextPositive = now+25000;
      }
      return;
    }
    if (now-this.since < 400) return;
    this.repIssue = this.lastCorrection = issue;
    if (this.enabled && !this.listening && this.current?.kind !== "form" && !this.pending.has("form") &&
        now-(this.spoken.get(text) ?? -Infinity) >= this.cooldown) {
      this.say("form", text, now-this.since > 1000 ? now : this.since);
      this.since = now;
    }
  }
  form(history: boolean) {
    if (history) return this.lastCorrection ? "Last correction this session. " + this.lastCorrection : "No sustained correction recorded this session.";
    if (performance.now()-this.observed > 1000) return "I need a fresh camera view to check your form.";
    const current = this.detail || this.candidate || "I don't see a form issue in the current frame.";
    const [first,second] = this.recentIssues;
    if (first && first === second) return current + ". On both of your last two reps, my cue was " + first + ".";
    return current;
  }
  contextIssue() {
    return this.lastCorrection.slice(0, 160);
  }
}

const exercises: Record<string, Exercise> = {
  squats: "Squats", "push ups": "Push-ups", pushups: "Push-ups", lunges: "Lunges",
  "shoulder press": "Shoulder Press", "biceps curls": "Biceps Curls (Dumbbell)", curls: "Biceps Curls (Dumbbell)"
};
function normalize(raw: string) {
  return raw.toLowerCase().replace(/[^a-z0-9 ]/g," ").trim().replace(/\s+/g," ");
}
// Synthesizers read digits as words. Match either representation in echoes.
const units = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const tens = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
function echoText(raw:string) {
  return normalize(raw).replace(/\b\d{1,2}\b/g, digits=>{
    const n = Number(digits);
    return n < 20 ? units[n] : tens[Math.floor(n/10)] + (n%10 ? " "+units[n%10] : "");
  });
}
export function intent(raw: string) {
  const text = normalize(raw).replace(/^(?:hey )?coach /,"").replace(/^please | please$/g,"");
  if (/\b(pain\w*|hurts?|hurting|dizz(?:y|iness)|faint|injured|chest tightness|lightheaded|can t breathe|short of breath)\b/.test(text)) return "safety";
  if (/^(start|resume|pause|stop|end)( (my |the )?(workout|exercise))?$/.test(text)) return text.split(" ")[0] as "start" | "resume" | "pause" | "stop" | "end";
  const target = text.match(/^(?:switch|change)(?: exercise)? to (.+)$/)?.[1];
  if (target && Object.hasOwnProperty.call(exercises,target)) return exercises[target];
  if (/\b(last correction|previous|history|last tip)\b/.test(text)) return "history";
  if (/\b(how (do|should|can) i (do|perform)|give me (some )?(advice|a tip|instructions)|coach me|exercise tips)\b/.test(text)) return "guide";
  if (/\b(form|posture|technique)\b/.test(text)) return "form";
  if (/\b(how many (have i|did i|are left|more|so far)|how far (am i|have i)|what s my count|how am i doing)\b/.test(text)) return "progress";
  if (/\b(reps?|sets?|repetitions|progress|status|exercise)\b/.test(text)) return "progress";
  return "unknown";
}
