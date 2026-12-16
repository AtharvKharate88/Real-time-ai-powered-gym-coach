import {fileURLToPath} from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import {build} from "esbuild";
import {Coach} from "../src/coach.ts";
import {Dialogue,decide} from "../src/dialogue.ts";

test("tool proposals require explicit single-use confirmation",()=>{
  const d = new Dialogue();
  assert.deepEqual(decide({name:"get_rep_count",reps:99},"Squats"),{action:"progress"});
  assert.deepEqual(decide({name:"change_exercise",exercise:"Lunges"},"Squats"),{confirm:"Lunges"});
  d.pending = {action:"stop",expires:performance.now()+1000};
  assert.equal(d.confirm("do not confirm"),undefined);
  assert.equal(d.confirm("confirm"),undefined);
  d.pending = {action:"stop",expires:performance.now()+1000};
  assert.equal(d.confirm("Confirm."),"stop");
  assert.equal(d.confirm("confirm"),undefined);
  for(let i=0;i<8;i++) d.remember(String(i),"ok");
  assert.equal(d.memory.length,6);
  assert.equal(new Dialogue().memory.length,0);
});

test("late model responses are discarded, history uses matching rows",async()=>{
  const d = new Dialogue();
  globalThis.fetch = async()=>Response.json({name:"end_workout"});
  const old = d.request("","Squats","can we finish?");
  d.interrupt();
  assert.equal(await old,undefined);
  globalThis.fetch = async()=>Response.json([{exercise_name:"Lunges",reps:100},{exercise_name:"Squats",reps:7,sets:1}]);
  assert.match((await d.request("","Squats")).say,/7 reps/);
  globalThis.fetch = async()=>new Response(null,{status:503});
  assert.match((await d.request("","Squats","hello")).say,/still check/);
});

test("repeated question reuses a reply and sends bounded workout context",async()=>{
  const d = new Dialogue();
  let calls = 0;
  const context = {phase:"running",reps:7,target_sets:3,reps_per_set:10,
    elapsed_seconds:90,form_issue:"Keep your chest up."};
  globalThis.fetch = async (_url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    assert.equal(body.context.reps,7);
    assert.equal(body.context.form_issue,"Keep your chest up.");
    return Response.json({name:"explain",topic:"tempo",reply:"Lower with control."});
  };
  assert.deepEqual(await d.request("","Squats","How slowly?",context),{say:"Lower with control."});
  assert.deepEqual(await d.request("","Squats","How slowly?",context),{say:"Lower with control."});
  assert.equal(calls,1);
});

test("capture to speech, fragmented PCM playback, confirmed barge-in and cleanup",async()=>{
  const result = await build({entryPoints:[fileURLToPath(new URL("../src/cloudAudio.ts",import.meta.url))],bundle:true,format:"esm",write:false,
    define:{"import.meta.env":JSON.stringify({PROD:true,BASE_URL:"/"})}});
  const {cloudAudio} = await import("data:text/javascript;base64,"+Buffer.from(result.outputFiles[0].contents).toString("base64"));
  let capture, socket, released=false, stopped=false, started=false;
  globalThis.window=globalThis;
  globalThis.location={href:"https://localhost/"};
  globalThis.AudioWorkletProcessor=class {};
  globalThis.registerProcessor=(_,Processor)=>{capture=new Processor();};
  await import("../public/voice-capture.js");
  Object.defineProperty(navigator,"mediaDevices",{value:{getUserMedia:async({audio})=>{
    assert.ok(audio.echoCancellation && audio.noiseSuppression);
    return {getAudioTracks:()=>[{}],getTracks:()=>[{stop(){released=true;}}]};
  }}});
  globalThis.AudioWorkletNode=class {
    constructor(){this.port={postMessage:data=>this.port.onmessage({data})};capture.port=this.port;}
    connect(){}
  };
  globalThis.AudioContext=class {
    currentTime=0;
    audioWorklet={addModule:async()=>{}};
    async resume(){}
    close(){}
    createMediaStreamSource(){return {connect:node=>node};}
    createBuffer(_,n){return {getChannelData:()=>new Float32Array(n),duration:n/24000};}
    createBufferSource(){return {connect(){},start(){started=true;},stop(){stopped=true;}};}
  };
  globalThis.WebSocket=class {
    static OPEN=1;
    readyState=1;
    constructor(){socket=this;}
    send(samples){assert.equal(samples.byteLength,1600);}
    receive(data){this.onmessage({data:JSON.stringify(data)});}
    close(){}
  };
  const coach=new Coach(), dialogue=new Dialogue();
  globalThis.fetch=async url=>{
    if(url.endsWith("turn")) return Response.json({name:"explain",topic:"tempo"});
    assert.ok(url.endsWith("speak"));
    return new Response(new ReadableStream({start(c){
      c.enqueue(new Uint8Array([1])); c.enqueue(new Uint8Array([0,2,0])); c.close();
    }}));
  };
  const cleanup=cloudAudio(coach,async text=>{
    const reply=await dialogue.request("","Squats",text);
    coach.say("answer",reply.say);
  },()=>assert.fail("capture failed"));
  await new Promise(resolve=>setImmediate(resolve));
  try {
    socket.receive({type:"ready"});
    capture.process([[new Float32Array(800)]]);
    socket.receive({type:"speech"});
    socket.receive({type:"final",text:"How slowly should I move?"});
    await new Promise(resolve=>setImmediate(resolve));
    assert.ok(started);
    capture.process([[new Float32Array(1600).fill(0.1)]]);
    assert.equal(stopped,false,"loud noise must not cut off an answer");
    socket.receive({type:"speech"});
    socket.receive({type:"interim",text:"use a steady pace"});
    socket.receive({type:"final",text:"Use a steady pace."});
    assert.equal(stopped,false,"speaker echo must not interrupt playback");
    socket.receive({type:"interim",text:"pause"});
    assert.ok(stopped);
    coach.hearing(false);
    let attempts=0;
    globalThis.fetch=async()=>({ok:true,body:{getReader:()=>({
      read:async()=>{
        if(attempts++) throw Error("stream disconnected");
        return {done:false,value:new Uint8Array([1,2,3,4])};
      }
    })}});
    const local=[];
    globalThis.SpeechSynthesisUtterance=class {constructor(text){this.text=text;}};
    globalThis.speechSynthesis={speak(s){local.push(s.text);s.onstart?.();s.onend();},cancel(){}};
    coach.say("answer","First sentence. Last sentence.");
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(attempts,2);
    assert.deepEqual(local,["First sentence.","Last sentence."]);
    delete globalThis.speechSynthesis;
    delete globalThis.SpeechSynthesisUtterance;
  } finally { cleanup(); }
  assert.ok(released);
});

test("shoulder press coaching assesses the visible arm without inventing back alignment",async()=>{
  const bundle=await build({entryPoints:[fileURLToPath(new URL("../src/vision/exercises.ts",import.meta.url))],
    bundle:true,format:"esm",write:false});
  const {createDetector,assessPose,coaching}=await import("data:text/javascript;base64,"+Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
  for(const side of [0,1]){
    const name="Shoulder Press", detector=createDetector(name);
    const pose=Array.from({length:33},()=>({x:0,y:0,visibility:0}));
    const set=(i,x,y)=>{pose[i+side]={x,y,visibility:.96};};
    set(11,.4,.5);set(13,.6,.5);set(15,.6,.3);
    const read=()=>assessPose(name,detector,pose,detector.process(pose),4/3);
    const aligned=read();
    assert.match(aligned.positive,/wrist is lined up/);
    assert.match(aligned.detail,/can’t assess your back/);
    set(15,.75,.3);
    assert.match(read().issue,/wrist over your elbow/);
    set(23,.4,.7);set(25,.4,.9);set(15,.6,.3);
    assert.doesNotMatch(read().detail,/can’t assess/);
    set(25,.65,.7);
    assert.match(read().issue,/back/);
    pose[15+side].visibility=.15;
    assert.equal(read().issue,null);
  }
  assert.equal(new Set(Object.values(coaching).map(c=>c.setup)).size,5);
});
