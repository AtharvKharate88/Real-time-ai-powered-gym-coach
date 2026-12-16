import test from "node:test";
import assert from "node:assert/strict";
import {Coach, intent} from "../src/coach.ts";

let now = 0;
globalThis.performance = {now: () => now};
const played = [];
globalThis.SpeechSynthesisUtterance = class { constructor(text) {this.text = text;} };
globalThis.window = {speechSynthesis: {
  speak(s) { played.push(s); s.onstart?.(); },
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

test("AI Coach off cancels proactive speech but allows mic answers",()=>{
  const c=new Coach();
  c.say("rep","One");
  c.enabled=false;
  assert.ok(played.at(-1).cancelled);
  const before=played.length;
  for(const kind of ["form","rep","set","tip"]) c.say(kind,"silent");
  assert.equal(played.length,before);
  c.say("answer","One rep.");
  assert.equal(played.at(-1).text,"One rep.");
  c.enabled=true;
  c.stopConversation();
  c.say("rep","Two");
  assert.equal(played.at(-1).text,"Two");
});

test("Groq tips use rep context, respect cooldown and discard late replies",async()=>{
  const c=new Coach();
  let calls=0;
  globalThis.fetch=async(url,options)=>{
    calls++;
    const body=JSON.parse(options.body);
    assert.ok(body.proactive);
    return Response.json({name:"explain",reply:"Use a steady pace."});
  };
  c.enabled=false;
  await c.coachRep("","Squats",1,3,10,3);
  assert.equal(calls,0);
  c.enabled=true;
  await c.coachRep("","Squats",1,3,10,3);
  assert.equal(played.at(-1).text,"Use a steady pace.");
  await c.coachRep("","Squats",5,3,10,9);
  assert.equal(calls,1);
  now+=21000;
  const before=played.length;
  const request=c.coachRep("","Squats",10,3,10,24);
  c.enabled=false;
  await request;
  assert.equal(played.length,before);
});

test("framing warnings wait for real loss and do not repeat during the same loss",()=>{
  const c=new Coach();
  const before=played.length;
  for(let i=0;i<48;i++){now+=500;c.observe(null);played.at(-1)?.onend();}
  assert.equal(played.length,before+1);
  now+=500;c.observe("");
  for(let i=0;i<10;i++){now+=500;c.observe(null);}
  assert.equal(played.length,before+1);
  for(let i=0;i<12;i++){now+=500;c.observe("");}
  for(let i=0;i<6;i++){now+=500;c.observe(null);}
  assert.equal(played.length,before+2);
});

test("exercise instruction survives a rep and transient camera loss",()=>{
  const c=new Coach();
  c.begin("Press with control.","Show your arm.");
  const intro=played.at(-1);
  c.say("rep","One");
  c.observe(null);
  assert.equal(played.at(-1),intro);
  assert.ok(!intro.cancelled);
  assert.equal(intent("How do I do this exercise?"),"guide");
  assert.equal(intent("How is my posture?"),"form");
});

test("steady good alignment is acknowledged without constant praise",()=>{
  const c=new Coach();
  const before=played.length;
  for(let i=0;i<20;i++){
    now+=400;
    c.observe("",now,"Wrist aligned. Back not visible.","Wrist aligned.");
    if(played.length>before) played.at(-1).onend();
  }
  assert.equal(played.length,before+1);
  assert.equal(played.at(-1).text,"Wrist aligned.");
  assert.match(c.form(false),/Back not visible/);
});

test("answer finishes all sentences despite sound, echo and queued reps",()=>{
  const c=new Coach();
  c.say("answer","Shoulder press. 25 of 30 reps. Two sets complete.");
  const first=played.at(-1);
  c.hearInput();
  assert.equal(c.hearInput("Shoulder press",true),false);
  assert.ok(!first.cancelled);
  first.onend();
  const second=played.at(-1);
  assert.equal(second.text,"25 of 30 reps.");
  c.say("rep","Six");
  c.hearInput("um",true);
  c.hearInput("twenty five of thirty");
  assert.equal(c.hearInput("twenty five of thirty reps",true),false);
  assert.ok(!second.cancelled);
  second.onend();
  const last=played.at(-1);
  assert.equal(last.text,"Two sets complete.");
  last.onend();
  assert.equal(played.at(-1).text,"Six");
});

test("a real interruption cancels remaining sentences and stale callbacks",()=>{
  const c=new Coach();
  c.say("answer","Keep your shoulders steady. Lower slowly.");
  const first=played.at(-1);
  assert.equal(c.hearInput("how many"),false);
  assert.ok(first.cancelled);
  assert.equal(c.hearInput("How many reps?",true),true);
  c.say("answer","Three.");
  first.onend();
  assert.equal(played.at(-1).text,"Three.");
  assert.equal(c.hearInput("Pause",true),true);
  assert.ok(played.at(-1).cancelled);
});
