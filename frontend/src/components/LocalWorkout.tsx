import { Dialogue } from "../dialogue";
import { apiBaseUrl } from "../services/api";
import { Coach, intent } from "../coach";
import { useCommands } from "../useCommands";
import { useEffect, useRef, useState } from "react";
import { sendCheckpoint, draftKey, ApiError, type AuthUser, type WorkoutDraft, type Progress, type Exercise } from "../services/api";
import { assessPose, coaching, createDetector } from "../vision/exercises";
import { summarize, type Sample } from "../vision/benchmark";
import { type Joint } from "../vision/squat";
import { usePoseCamera } from "../vision/usePoseCamera";
import WorkoutFlowNav from "./WorkoutFlowNav";

type Phase = "ready" | "running" | "paused" | "pending" | "saved" | "empty";
function drawPose(canvas: HTMLCanvasElement, frame: HTMLCanvasElement, joints?: Joint[]) {
  if (!frame.width || !frame.height) return;
  if (canvas.width !== frame.width || canvas.height !== frame.height) {
    canvas.width = frame.width;
    canvas.height = frame.height;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
  if (!joints) return;
  const visible = (index: number) => joints[index] && joints[index].visibility >= 0.55;
  const bones = [[11,13],[13,15],[12,14],[14,16],[11,12],[11,23],[12,24],[23,24],[23,25],[25,27],[24,26],[26,28]];
  const lineWidth = Math.max(3, canvas.width / 180);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  // A dark casing keeps the tracking line readable over both clothes and bright backgrounds.
  ctx.beginPath();
  for (const [a,b] of bones) {
    if (!visible(a) || !visible(b)) continue;
    ctx.moveTo(joints[a].x * canvas.width, joints[a].y * canvas.height);
    ctx.lineTo(joints[b].x * canvas.width, joints[b].y * canvas.height);
  }
  ctx.strokeStyle = "rgba(2, 6, 12, .9)";
  ctx.lineWidth = lineWidth * 2.8;
  ctx.stroke();
  ctx.strokeStyle = "#b6ff3b";
  ctx.lineWidth = lineWidth;
  ctx.stroke();
  for (let i = 11; i <= 28; i++) {
    if (!visible(i)) continue;
    const x = joints[i].x * canvas.width;
    const y = joints[i].y * canvas.height;
    const wrist = i === 15 || i === 16;
    const radius = Math.max(wrist ? 7 : 4, canvas.width / (wrist ? 95 : 170));
    ctx.beginPath(); ctx.arc(x, y, radius + lineWidth, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(2, 6, 12, .92)"; ctx.fill();
    ctx.beginPath(); ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = wrist ? "#fff" : "#b6ff3b"; ctx.fill();
    ctx.beginPath(); ctx.arc(x, y, Math.max(2, radius * .38), 0, Math.PI * 2);
    ctx.fillStyle = wrist ? "#8ce51b" : "#26330f"; ctx.fill();
  }
}

export default function LocalWorkout({ onSwitch, draft, exercise, user, stream, onBack, onHistory, onDashboard, onSignOut }: {
  onSwitch: (next: Exercise) => void; draft: WorkoutDraft | null; exercise: Exercise; user: AuthUser; stream: MediaStream; onBack: () => void; onHistory: () => void;
  onDashboard: () => void; onSignOut: () => void;
}) {
  const initial = draft?.progress;
  const revision = useRef(initial?.revision ?? 0);
  const pendingFinal = useRef(initial?.finished ? initial : null);
  const [phase, setPhase] = useState<Phase>(initial ? initial.finished ? "pending" : "paused" : "ready");
  const state = useRef(phase);
  function transition(p: Phase) { state.current = p; setPhase(p); }
  const video = useRef<HTMLVideoElement>(null);
  const cameraPanel = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const id = useRef(draft?.id ?? "");
  const [detector] = useState(() => createDetector(exercise, initial?.reps, initial?.good_frames, initial?.warning_frames, initial?.incorrect_frames));
  const [sets, setSets] = useState(initial?.target_sets ?? 3);
  const [perSet, setPerSet] = useState(initial?.reps_per_set ?? 10);
  const [reps, setReps] = useState(initial?.reps ?? 0);
  const latestReps = useRef(reps);
  const elapsed = useRef((initial?.elapsed_seconds ?? 0) * 1000);
  const started = useRef<number | null>(null);
  const [seconds, setSeconds] = useState(initial?.elapsed_seconds ?? 0);
  const [feedback, setFeedback] = useState("");
  const [score, setScore] = useState(detector.score());
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState("");
  const [cameraFullscreen, setCameraFullscreen] = useState(false);
  const [frameReady, setFrameReady] = useState(false);
  const selfie = stream.getVideoTracks()[0]?.getSettings().facingMode === "user";
  const [voice, setVoice] = useState(() => {
    try { return localStorage.getItem("ai_gym_voice_coaching") !== "false"; } catch { return false; }
  });
  const [coach] = useState(() => new Coach());
  useEffect(() => {
    coach.enabled = voice;
    if (voice && state.current === "running") coach.begin(coaching[exercise].setup,coaching[exercise].frame);
  }, [coach,voice,exercise]);
  useEffect(() => { if (voice) window.speechSynthesis?.getVoices?.(); }, [voice]);
  const [reply,setReply] = useState("");
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const lastFrameAt = useRef(0);
  const recoveryStored = useRef(false);
  const diagnostics = useRef(false);
  const recentFrames = useRef<Sample[]>([]);
  useEffect(() => {
    const panel = cameraPanel.current;
    const syncFullscreen = () => setCameraFullscreen(Boolean(panel && document.fullscreenElement === panel));
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () => document.removeEventListener("fullscreenchange", syncFullscreen);
  }, []);
  useEffect(() => {
    if (!cameraFullscreen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previousOverflow; };
  }, [cameraFullscreen]);
  async function toggleCameraFullscreen() {
    const panel = cameraPanel.current;
    if (!panel) return;
    if (document.fullscreenElement === panel) {
      try { await document.exitFullscreen(); } catch { setCameraFullscreen(false); }
      return;
    }
    if (cameraFullscreen) { setCameraFullscreen(false); return; }
    try {
      if (panel.requestFullscreen) await panel.requestFullscreen();
      setCameraFullscreen(true);
    } catch {
      // CSS full-screen fallback covers mobile browsers without element fullscreen.
      setCameraFullscreen(true);
    }
  }
  function clock() {
    return Math.min(86400, Math.floor((elapsed.current + (started.current === null ? 0 : performance.now() - started.current)) / 1000));
  }
  function freeze() {
    if (started.current !== null) elapsed.current += performance.now() - started.current;
    started.current = null;
    setSeconds(clock());
    detector.interruptMovement();
    coach.clear();
  }
  function checkpoint(finished: boolean, sync = false): Progress {
    if (pendingFinal.current) return pendingFinal.current;
    const summary = { exercise, finished, revision: ++revision.current, incorrect_frames: detector.incorrectFrames, reps: latestReps.current, target_sets: sets, reps_per_set: perSet,
      elapsed_seconds: clock(), good_frames: detector.goodFrames, warning_frames: detector.warningFrames };
    if (finished) pendingFinal.current = summary;
    try { localStorage.setItem(draftKey(user.id,id.current), JSON.stringify({ id: id.current, progress: summary })); recoveryStored.current = true; }
    catch { recoveryStored.current = false; setError("This browser cannot keep a recovery copy. Keep this tab open until saving finishes."); }
    if (sync && !finished) {
      void sendCheckpoint(user.id,id.current,summary).catch(() => {
        if (state.current === "running" || state.current === "paused") setError("Server checkpoint pending. This device will retry on the next checkpoint or save.");
      });
    }
    return summary;
  }
  function pause() {
    if (state.current !== "running") return;
    freeze(); transition("paused"); checkpoint(false,true);
  }
  async function finish() {
    if (savingRef.current || ["saved","empty","ready"].includes(state.current)) return;
    freeze();
    stream.getTracks().forEach(track => track.stop());
    transition("pending"); setError("");
    setCameraFullscreen(false);
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    const summary = checkpoint(true);
    savingRef.current = true; setSaving(true);
    try {
      await sendCheckpoint(user.id,id.current,summary);
      transition(summary.reps ? "saved" : "empty");
      try { localStorage.removeItem(draftKey(user.id,id.current)); } catch { /* The server acknowledged this workout. */ }
    } catch (e) { setError(e instanceof ApiError && e.statusCode === 409 ? "Another copy of this workout has newer progress. Return to camera setup to recover it." : recoveryStored.current ? "Workout ended. Your result is stored on this device and awaits saving online." : "Workout ended, but saving failed and no device copy could be stored. Keep this page open and retry."); }
    finally { savingRef.current = false; setSaving(false); }
  }
  function start() {
    if (!stream.getVideoTracks().some(track => track.readyState === "live" && !track.muted)) {
      setError("Camera interrupted. Return to camera setup to reconnect."); return;
    }
    if (!id.current) id.current = crypto.randomUUID();
    setFrameReady(false); lastFrameAt.current = performance.now(); coach.clear(); setReply("");
    void video.current?.play().catch(() => setError("Camera playback failed. Return to camera setup."));
    setError(""); setFeedback("Preparing tracking…");
    if (state.current === "ready") coach.begin(coaching[exercise].setup,coaching[exercise].frame);
    started.current = performance.now(); transition("running"); checkpoint(false,true);
  }
  useEffect(() => {
    const el = video.current;
    if (el) { el.srcObject = stream; void el.play().catch(() => setError("Camera playback needs a tap. Press Start workout.")); }
    return () => { if (el) el.srcObject = null; coach.clear(); };
  }, [stream]);
  useEffect(() => {
    if (phase !== "running") return;
    const timer = window.setInterval(() => {
      setSeconds(clock());
      if (performance.now() - lastFrameAt.current > 20000) { pause(); setFrameReady(false); setError("Tracking stopped responding. Tap Resume to retry or return to camera setup."); }
    }, 500);
    const syncTimer = window.setInterval(() => { if (state.current === "running") checkpoint(false,true); },30000);
    const background = () => { if (document.hidden) pause(); };
    const track = stream.getVideoTracks()[0];
    document.addEventListener("visibilitychange", background);
    window.addEventListener("pagehide", pause);
    track?.addEventListener("ended", pause);
    track?.addEventListener("mute", pause);
    return () => {
      clearInterval(syncTimer); clearInterval(timer); document.removeEventListener("visibilitychange", background);
      window.removeEventListener("pagehide", pause);
      track?.removeEventListener("ended", pause); track?.removeEventListener("mute", pause);
    };
  }, [phase, stream]);
  usePoseCamera(video, phase === "running", (pose, _mediaTime, inferenceFrame) => {
    if (state.current !== "running") return;
    lastFrameAt.current = performance.now();
    if (canvas.current && inferenceFrame && inferenceFrame.width) { drawPose(canvas.current, inferenceFrame, pose); setFrameReady(true); }
    if (!pose) { coach.observe(null); detector.interruptMovement(); setScore(null); setFeedback(coaching[exercise].frame); return; }
    const m = detector.process(pose);
    if (!m.movement_valid) detector.interruptMovement();
    const assessment = assessPose(exercise,detector,pose,m,
      inferenceFrame?.height ? inferenceFrame.width/inferenceFrame.height : 1);
    setFeedback(assessment.detail);
    coach.observe(assessment.issue,performance.now(),assessment.detail,assessment.positive);
    const counted = m.reps > latestReps.current;
    setScore(m.movement_valid && m.form_status !== "waiting" && !(assessment.issue && !m.form_issue) ? m.form_score : null);
    if (counted) coach.completedRep();
    if (m.reps !== latestReps.current) { latestReps.current = m.reps; setReps(m.reps); checkpoint(false,m.reps % perSet === 0 && m.reps < sets*perSet); }
    if (m.reps >= sets * perSet) {
      void finish();
      coach.say("set", "Workout complete. " + m.reps + " reps.");
      return;
    }
    if (counted) {
      void coach.coachRep(apiBaseUrl,exercise,m.reps,sets,perSet,clock());
      const rep = m.reps % perSet;
      if (rep) coach.say("rep", String(rep));
      else coach.say("set", "Set " + m.reps/perSet + " complete.");
    }
  }, () => { pause(); setError("Local pose tracking could not run. Resume to retry, or finish this workout."); },
  (at,inference,media) => {
    if (!diagnostics.current) return;
    const sample: Sample = {at,inference,media,issue:false,visible:false};
    recentFrames.current.push(sample);
    if (recentFrames.current.length > 120) recentFrames.current.shift();
    requestAnimationFrame(() => { sample.paint = performance.now()-at; });
  }, undefined, "full");
  function leave(action: () => void) { if (!savingRef.current) { pause(); action(); } }
  const active = phase === "running" || phase === "paused";
  const ended = ["saved", "empty", "pending"].includes(phase);
  const timeLabel = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2,"0")}`;
  const [dialogue] = useState(() => new Dialogue());
  coach.interrupt = dialogue.interrupt;
  const input = useCommands(coach, ended, async raw => {
    dialogue.interrupt();
    let action: ReturnType<typeof intent> | "saved" = dialogue.confirm(raw) ?? intent(raw);
    const current = state.current;
    if (document.hidden || !["running","ready","paused"].includes(current)) return;
    function answer(text: string) {
      dialogue.remember(raw,text);
      setReply(text);
      coach.say("answer", text);
    }
    if (action !== "safety" && /\b(last workout|last session|workout history|previous workout)\b/i.test(raw)) action = "saved";
    if (action === "unknown") {
      const result = await dialogue.request(apiBaseUrl,exercise,raw,{
        phase:current as "ready"|"running"|"paused", reps:latestReps.current,
        target_sets:sets, reps_per_set:perSet, elapsed_seconds:clock(),
        form_issue:coach.contextIssue(),
      });
      if (!result || !mounted.current || current !== state.current) return;
      if ("say" in result) return answer(result.say);
      if ("confirm" in result) {
        dialogue.pending = {action:result.confirm,expires:performance.now()+10000};
        return answer("Say confirm within ten seconds to " +
          (["start","stop","resume","pause"].includes(result.confirm) ? result.confirm : "switch to "+result.confirm) + ".");
      }
      action = result.action;
    }
    if (action === "saved") {
      const result = await dialogue.request(apiBaseUrl,exercise);
      if (result && "say" in result && mounted.current && current === state.current) answer(result.say);
      return;
    }
    switch (action) {
      case "safety": {
        pause();
        const warning = "Stop exercising. Don't push through pain.";
        setReply(warning);
        coach.say("safety", warning);
        return;
      }
      case "pause":
        pause();
        return answer(state.current === "paused" ? "Paused." : "You haven't started yet.");
      case "start":
      case "resume":
        if (current === "running") return answer("Already running.");
        if (![sets,perSet].every(n => Number.isInteger(n) && n >= 1 && n <= 50)) return answer("Check your targets first.");
        start();
        if (state.current === "running") {
          if (current === "ready" && coach.enabled) setReply(coaching[exercise].setup);
          else answer("Tracking " + exercise + ".");
        }
        return;
      case "stop":
      case "end":
        if (current === "ready") return answer("You haven't started yet.");
        void finish();
        return;
      case "guide":
        return answer(coaching[exercise].setup);
      case "history":
      case "form":
        return answer(coach.form(action === "history"));
      case "progress":
        if (!perSet || !sets) return answer("Check your targets first.");
        return answer(exercise + ". " + latestReps.current + " of " + sets*perSet + " reps. " +
          Math.floor(latestReps.current/perSet) + " of " + sets + " sets complete. Workout " + current + ".");
      default:
        if (exercise === action) return answer("That's already your exercise.");
        if (current === "ready") return onSwitch(action);
        void finish().then(() => {
          if (mounted.current && ["saved","empty"].includes(state.current)) onSwitch(action);
        });
    }
  });
  useEffect(() => {
    if (!input.mic || ended) {
      dialogue.pending = undefined;
      dialogue.memory = [];
      dialogue.interrupt();
      setReply("");
    }
  }, [input.mic, ended, dialogue]);
  const voiceControls = <div className="coach-switches" role="group" aria-label="Voice controls">
    <button type="button" aria-pressed={voice} aria-label="AI Coach" onClick={()=>{
      setVoice(!voice);
      try { localStorage.setItem("ai_gym_voice_coaching",String(!voice)); } catch { /* Optional preference */ }
    }}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4"/></svg>
      AI Coach <small>{voice ? "On" : "Off"}</small>
    </button>
    <button type="button" aria-pressed={input.mic} aria-label="Mic" onClick={input.toggle}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6"/>{!input.mic && <path d="M3 3l18 18"/>}</svg>
      Mic <small>{input.mic ? input.ready ? "On" : "…" : "Off"}</small>
    </button>
  </div>;
  const message = (input.mic && reply) || input.notice || (input.mic && input.ready ? "Listening · Ask “How’s my form?” or say “Pause”. Stop and switch end the session." : "");
  if (ended) return <main className="workout-page workout-finished">
    <WorkoutFlowNav user={user} step={3} onDashboard={onDashboard} onSignOut={onSignOut} />
    <section className="session-summary">
      <div className="summary-emblem" aria-hidden="true">{phase === "pending" ? "↗" : "✓"}</div>
      <span className="eyebrow">SESSION COMPLETE</span>
      <h1>Your workout.<br /><em>In the books.</em></h1>
      <p>{exercise} · {phase === "pending" ? "Workout ended — saving is pending." : phase === "empty" ? "Session ended with no recorded reps." : "Saved to your workout history."}</p>
      <div className="summary-totals"><div><strong>{reps}</strong><span>Total reps</span></div><div><strong>{Math.floor(reps / perSet)}</strong><span>Completed sets</span></div><div><strong>{timeLabel}</strong><span>Workout time</span></div></div>
      {error && <p role="alert" className="workout-error">{error}</p>}
      <div className="summary-actions">{phase === "pending" && <button className="btn-primary" disabled={saving} onClick={() => void finish()}>{saving ? "Saving…" : "Retry save"}</button>}<button className={phase === "pending" ? "btn-ghost" : "btn-primary"} disabled={saving} onClick={onDashboard}>Back to dashboard →</button>{phase === "saved" && <button className="btn-ghost" onClick={onHistory}>View history</button>}<button className="btn-ghost" disabled={saving} onClick={onBack}>Another workout</button></div>
    </section>
  </main>;
  return <main className="workout-page">
    <WorkoutFlowNav user={user} step={3} onDashboard={() => leave(onDashboard)} onSignOut={() => leave(onSignOut)} />
    <section className="workout-panel">
      <div className="session-heading"><div><span className="eyebrow">YOUR TRAINING SPACE</span><h1>{exercise}</h1></div><span className={`session-state state-${phase}`}>{phase === "running" ? "● Live session" : phase === "paused" ? "Ⅱ Paused" : "Ready when you are"}</span></div>
      <p>AI Coach gives spoken cues. Mic enables questions and commands. Mic audio uses Deepgram or browser recognition. Groq receives workout context, never camera frames.</p>
      {!cameraFullscreen && message && <p role="status">{message}</p>}
      <div className="workout-controls" aria-label="Workout targets and controls">
        <label>Sets <input type="number" min={1} max={50} value={sets} disabled={phase !== "ready"} onChange={e => setSets(Number(e.target.value))} /></label>
        <label>Reps per set <input type="number" min={1} max={50} value={perSet} disabled={phase !== "ready"} onChange={e => setPerSet(Number(e.target.value))} /></label>
        {!cameraFullscreen && voiceControls}
        {phase === "ready" || phase === "paused" ? <button className="btn-primary" disabled={![sets,perSet].every(n => Number.isInteger(n) && n >= 1 && n <= 50)} onClick={start}>{phase === "paused" ? "Resume" : "Start workout"}</button> : null}
        {phase === "running" && <button className="btn-ghost" onClick={pause}>Pause</button>}
        {(active || phase === "pending") && <button className="btn-ghost" disabled={saving} onClick={() => void finish()}>{saving ? "Saving…" : phase === "pending" ? "Retry save" : "Finish workout"}</button>}
      </div>
      <div className="session-progress"><span>Session progress</span><strong>{reps} / {sets * perSet} reps</strong><progress aria-label="Reps completed" value={reps} max={sets * perSet || 1} /></div>
      <div className="workout-live-layout">
        <div ref={cameraPanel} className={`local-squat-preview${cameraFullscreen ? " is-expanded" : ""}${selfie ? " is-selfie" : ""}`}>
          <video ref={video} autoPlay muted playsInline aria-label="Live workout camera" />
          <canvas hidden={phase !== "running" || !frameReady} ref={canvas} aria-hidden="true" />
          {phase === "running" && !frameReady && <div className="tracking-loading" role="status">Preparing tracking… Your camera stays live.</div>}
          {cameraFullscreen && <div className="fullscreen-coach">{voiceControls}
            {message && <span role="status">{message}</span>}
          </div>}
          {cameraFullscreen && <div className="fullscreen-workout-controls"><strong>{reps} reps · {Math.floor(reps / perSet)} / {sets} sets</strong><span>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2,"0")}</span>{active && <button className="btn-ghost" onClick={phase === "running" ? pause : start}>{phase === "running" ? "Pause" : "Resume"}</button>}{active && <button className="btn-primary" onClick={() => { setCameraFullscreen(false); if (document.fullscreenElement) void document.exitFullscreen(); void finish(); }}>Finish workout</button>}</div>}
          <button type="button" className="camera-fullscreen-toggle" aria-pressed={cameraFullscreen} onClick={() => void toggleCameraFullscreen()}>
            {cameraFullscreen ? "Exit full screen" : "Full screen camera"}
          </button>
        </div>
        <div className="workout-kpis"><div><span>TIME</span><strong>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2,"0")}</strong></div>
          <div><span>REPS</span><strong>{reps}</strong></div><div><span>SETS</span><strong>{Math.floor(reps / (perSet || 1))} / {sets}</strong></div>
          <div><span>OBSERVED FORM</span><strong>{score ?? "—"}</strong></div></div>
      </div>
      <p className="session-feedback" role="status">{phase === "saved" ? "Workout saved to history." : phase === "empty" ? "Workout ended with no recorded reps." : phase === "pending" ? "Workout is awaiting save." : phase === "paused" ? "Workout paused." : feedback}</p>
      {error && <p role="alert" className="workout-error">{error}</p>}
      <details onToggle={e=>{diagnostics.current=e.currentTarget.open;recentFrames.current=[];}}>
        <summary>Tracking performance</summary>
        {diagnostics.current && <p>{summarize(recentFrames.current).processedFps ?? "—"} processed FPS · {summarize(recentFrames.current).inferenceP95Ms ?? "—"} ms p95 inference</p>}
        <a href="?benchmark" target="_blank" rel="noreferrer">Open camera and recording benchmark</a>
      </details>
      {["saved", "empty", "pending"].includes(phase) && <button className="btn-primary" disabled={saving} onClick={onDashboard}>Back to dashboard</button>}
      {phase === "saved" && <button className="btn-primary" onClick={onHistory}>View workout history</button>}
      <button className="btn-ghost" disabled={saving} onClick={() => leave(onBack)}>Return to camera setup</button>
    </section>
  </main>;
}
