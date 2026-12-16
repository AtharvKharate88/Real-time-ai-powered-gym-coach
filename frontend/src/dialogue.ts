import type { Exercise, HistoryEntry } from "./services/api";

const advice = {
  tempo: "Use a steady pace. Stay in control as you change direction.",
  breathing: "Keep breathing smoothly. Try exhaling during the effort.",
  tracking: "Step back so the camera can see your working joints throughout the movement.",
  rest: "Take a break. You can say resume when you're ready.",
  technique: "Ask me about your form while the camera can see you."
};
const controls = {
  start_exercise:"start", resume_workout:"resume", pause_workout:"pause", end_workout:"stop"
} as const;
type Proposal = typeof controls[keyof typeof controls] | Exercise;
export type Decision = {say:string} | {confirm:Proposal} | {action:"form"|"progress"|"safety"|"saved"};
type Tool = {name:string, exercise?:Exercise, topic?:keyof typeof advice, reply?:string};
export type WorkoutContext = {phase:"ready"|"running"|"paused", reps:number,
  target_sets:number, reps_per_set:number, elapsed_seconds:number, form_issue:string};

export function decide(tool:Tool, exercise:Exercise): Decision {
  switch (tool.name) {
    case "get_workout_state":
    case "get_rep_count": return {action:"progress"};
    case "get_posture_analysis": return {action:"form"};
    case "get_workout_history": return {action:"saved"};
    case "safety": return {action:"safety"};
    case "encourage": return {say:tool.reply?.trim() || "One movement at a time. Take a break whenever you need it."};
    case "explain": return {say:tool.reply?.trim() || advice[tool.topic ?? "technique"]};
    case "change_exercise":
    case "start_exercise":
      if (tool.exercise && tool.exercise !== exercise) return {confirm:tool.exercise};
      if (tool.name === "change_exercise") return {say:"You're already on "+exercise+"."};
      return {confirm:"start"};
    case "pause_workout":
    case "end_workout":
    case "resume_workout": return {confirm:controls[tool.name]};
    default: return {say:"Could you ask that another way? Try asking about reps, form or your last workout."};
  }
}

export class Dialogue {
  memory:string[] = [];
  pending?: {action:Proposal, expires:number};
  private controller?:AbortController;
  private lastRequestKey = "";
  private lastRequestAt = 0;
  private cached?: {key:string, decision:Decision};
  interrupt = () => { this.controller?.abort(); this.lastRequestKey = ""; };
  remember(question:string, answer:string) {
    this.memory = [...this.memory,question.slice(0,160),answer.slice(0,160)].slice(-6);
  }
  confirm(text:string) {
    const pending = this.pending;
    this.pending = undefined;
    if (pending && performance.now()<pending.expires && /^confirm[.!]?$/i.test(text.trim())) return pending.action;
  }
  async request(base:string, exercise:Exercise, text?:string, context?:WorkoutContext):Promise<Decision | undefined> {
    const key = text ? JSON.stringify([exercise,text.trim().toLowerCase(),context?.phase,context?.reps,context?.form_issue]) : "";
    if (key && key === this.lastRequestKey && performance.now()-this.lastRequestAt < 5000) {
      return this.cached?.key === key ? this.cached.decision : undefined;
    }
    this.interrupt();
    this.lastRequestKey = key;
    this.lastRequestAt = performance.now();
    const controller = this.controller = new AbortController();
    const timer = setTimeout(()=>controller.abort("timeout"),3200);
    const start = performance.now();
    try {
      const options: RequestInit = {credentials:"include",signal:controller.signal};
      if (text) Object.assign(options,{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({text:text.slice(0,240),exercise,memory:this.memory,
          context:context ?? {phase:"ready",reps:0,target_sets:3,reps_per_set:10,elapsed_seconds:0,form_issue:""}})});
      const response = await fetch(base+(text?"/api/voice/turn":"/api/workouts/history"),options);
      if (!response.ok) throw Error();
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (text) {
        const decision = decide(data,exercise);
        if ("say" in decision || "action" in decision) this.cached = {key,decision};
        return decision;
      }
      const last = (data as HistoryEntry[]).find(row=>row.exercise_name===exercise);
      return {say:last ? "Your last saved "+exercise+" workout had "+last.reps+" reps and "+last.sets+" sets."
        : "I couldn't find a saved session for "+exercise+"."};
    } catch {
      if (controller.signal.aborted && controller.signal.reason !== "timeout") return;
      return {say:text ? "I can still check your form, count reps and control the workout." : "I couldn't load your workout history."};
    } finally {
      clearTimeout(timer);
      console.debug("coach request ms",Math.round(performance.now()-start));
    }
  }
}
