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

test("capture to speech, fragmented PCM playback, local barge-in and cleanup",async()=>{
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
    assert.ok(stopped);
  } finally { cleanup(); }
  assert.ok(released);
});
