import test from "node:test";
import assert from "node:assert/strict";
import {Coach, intent} from "../src/coach.ts";

let now = 0;
globalThis.performance = {now: () => now};
const played = [];
globalThis.SpeechSynthesisUtterance = class { constructor(text) {this.text = text;} };
globalThis.window = {speechSynthesis: {
  speak(s) { played.push(s); s.onstart(); },
  cancel() { played.at(-1).cancelled = true; }
}};

test("only explicit controls, pain takes precedence", () => {
  assert.equal(intent("Coach, switch to push-ups."), "Push-ups");
  assert.equal(intent("Please pause my workout"), "pause");
  assert.equal(intent("don't stop"), "unknown");
  assert.equal(intent("resume, my knee hurts"), "safety");
  assert.equal(intent("How many reps have I done?"), "progress");
  assert.equal(intent("How's my form?"), "form");
});

test("stable corrections, cooldown, tracking loss and session memory", () => {
  const c = new Coach();
  c.observe("Brace");
  now = 399; c.observe("Brace");
  assert.equal(played.length,0);
  now = 400; c.observe("Brace");
  assert.equal(played.at(-1).text,"Brace");
  played.at(-1).onend();
  for (now=900; now<7400; now+=500) c.observe("Brace");
  assert.equal(played.length,1);
  c.observe("Brace");
  assert.equal(played.length,2);
  c.observe(null);
  assert.ok(played.at(-1).cancelled);
  assert.match(c.form(true),/Brace/);
  assert.doesNotMatch(c.form(false),/Brace/);
  assert.doesNotMatch(new Coach().form(true),/Brace/);
});

test("barge-in, stale callbacks, priority and expiring counts", () => {
  const c = new Coach();
  c.say("rep","1");
  const first = played.at(-1);
  c.hearing(true);
  assert.ok(first.cancelled);
  c.hearing(false);
  c.say("answer","Progress");
  first.onend();
  c.say("rep","2");
  assert.equal(played.at(-1).text,"Progress");
  now+=800;
  played.at(-1).onend();
  assert.equal(played.at(-1).text,"Progress");
  c.say("set","Done");
  c.say("safety","Stop");
  assert.ok(played.at(-2).cancelled);
  assert.equal(played.at(-1).text,"Stop");
});

test("only sustained detector cues are attributed to both reps",()=>{
  const c = new Coach();
  c.enabled = false;
  for(let i=0;i<2;i++){
    c.observe("Brace");
    now+=450;
    c.observe("Brace");
    c.completedRep();
    c.observe("");
  }
  assert.match(c.form(false),/last two reps/);
  c.completedRep();
  assert.doesNotMatch(c.form(false),/last two reps/);
});

test("spoken count questions skip the model and cloud synthesis on devices with English voices",()=>{
  for(const text of ["How many have I done so far?", "How many more?", "How many are left?"]) {
    assert.equal(intent(text),"progress");
  }
  const c = new Coach();
  c.stream = ()=>assert.fail("unexpected cloud TTS");
  window.speechSynthesis.getVoices = ()=>[{localService:true,lang:"en-IN"}];
  try {
    c.say("answer","Eight of twelve.");
    assert.equal(played.at(-1).voice.lang,"en-IN");
  } finally { delete window.speechSynthesis.getVoices; }
});
