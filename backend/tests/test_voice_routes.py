import asyncio
import json
import os
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes import voice


class SpeechSocket:
    async def __aenter__(self):
        self.audio = asyncio.Event()
        return self

    async def __aexit__(self, *args):
        pass

    async def send(self, audio):
        self.chunk = audio
        self.audio.set()

    async def __aiter__(self):
        await self.audio.wait()
        yield json.dumps({"type": "SpeechStarted"})
        for text, final, end in [("can", False, False), ("can we", True, False),
                                 ("take a break", True, True)]:
            yield json.dumps(dict(type="Results", channel={"alternatives":[{"transcript":text}]},
                                  is_final=final, speech_final=end))
        await asyncio.Event().wait()


class VoiceTests(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        app.include_router(voice.router)
        self.client = TestClient(app, headers={"origin":voice.settings.frontend_origin.rstrip("/")})
        self.enterContext(patch.dict(os.environ, DEEPGRAM_API_KEY="test", GROQ_API_KEY="test"))
        self.enterContext(patch.object(voice, "current_user", return_value=SimpleNamespace(id=4)))
        voice.requests.clear()
        voice.turn_requests.clear()
        voice.tip_requests.clear()
        self.tool = {"name":"pause_workout"}
        self.context = dict(phase="running", reps=7, target_sets=3,
                            reps_per_set=10, elapsed_seconds=90, form_issue="Keep your chest up.")
        self.calls = 0
        original = httpx.AsyncClient
        self.enterContext(patch.object(httpx,"AsyncClient",lambda **kw: original(
            transport=httpx.MockTransport(self.provider), **kw)))

    def provider(self, request):
        self.calls += 1
        if request.url.host == "api.deepgram.com":
            self.assertEqual(request.url.params["container"],"none")
            return httpx.Response(200,content=bytes(3200))
        self.assertEqual(json.loads(request.content)["tool_choice"]["function"]["name"],"coach")
        context = json.loads(json.loads(request.content)["messages"][1]["content"])["context"]
        self.assertEqual(context["reps"], 7)
        self.assertEqual(context["form_issue"], "Keep your chest up.")
        call = {"function":{"name":"coach","arguments":json.dumps(self.tool)}}
        return httpx.Response(200,json={"choices":[{"message":{"tool_calls":[call]}}]})

    def test_pipeline(self):
        upstream = SpeechSocket()
        with patch.object(voice,"connect",return_value=upstream):
            with self.client.websocket_connect("/api/voice/listen") as ws:
                self.assertEqual(ws.receive_json()["type"],"ready")
                ws.send_bytes(bytes(1600))
                self.assertEqual(ws.receive_json()["type"],"speech")
                self.assertEqual(ws.receive_json(),{"type":"interim","text":"can"})
                self.assertEqual(ws.receive_json()["type"],"interim")
                text = ws.receive_json()["text"]
                self.assertEqual(text,"can we take a break")
        self.assertEqual(len(upstream.chunk),1600)
        result = self.client.post("/api/voice/turn",json=dict(text=text,exercise="Squats",context=self.context))
        self.assertEqual(result.json()["name"],"pause_workout")
        response = self.client.post("/api/voice/speak",json={"text":"Say confirm to pause."})
        self.assertEqual(response.content,bytes(3200))

    def test_reject_extra_arguments(self):
        self.tool["reps"] = 999
        result = self.client.post("/api/voice/turn",json=dict(text="hey",exercise="Squats",context=self.context))
        self.assertEqual(result.status_code,503)
        self.assertEqual(self.calls,2)

    def test_conversation_request_limit(self):
        body = dict(text="How slowly?", exercise="Squats", context=self.context)
        self.assertEqual(self.client.post("/api/voice/turn", json=body).status_code, 200)
        self.assertEqual(self.client.post("/api/voice/turn", json=body).status_code, 429)
        self.assertEqual(self.calls, 1)

    def test_tip_does_not_block_mic_question(self):
        self.tool = {"name":"explain","reply":"Keep a steady pace."}
        body = dict(text="Pacing tip",exercise="Squats",context=self.context)
        tip = dict(body,proactive=True)
        self.assertEqual(self.client.post("/api/voice/turn",json=tip).status_code,200)
        self.assertEqual(self.client.post("/api/voice/turn",json=tip).status_code,429)
        self.assertEqual(self.client.post("/api/voice/turn",json=body).status_code,200)

    def test_origin_and_missing_key(self):
        self.assertEqual(self.client.post("/api/voice/speak",headers={"origin":"https://invalid.example"},
                                          json={"text":"hey"}).status_code,403)
        with patch.dict(os.environ,DEEPGRAM_API_KEY=""):
            self.assertEqual(self.client.post("/api/voice/speak",json={"text":"hey"}).status_code,503)
        self.assertEqual(self.calls,0)
