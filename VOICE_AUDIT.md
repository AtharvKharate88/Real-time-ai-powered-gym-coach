# Voice coach deployment and verification

The active route is App → WorkoutRecovery → LocalWorkout. The old WorkoutPage and its polling pipeline are separate. Detector callbacks never submit camera images or pose events to an LLM.

## Configuration

Install backend/requirements.txt with Python 3.11 or newer. Set these server environment variables and restart FastAPI.

| Setting | Purpose |
|---|---|
| FRONTEND_ORIGIN | Exact trusted browser origin including port. Use HTTPS outside localhost. |
| GROQ_API_KEY | Enables optional tool selection for open-ended questions. |
| VOICE_MODEL | Defaults to openai/gpt-oss-20b. Must support forced function calling. |
| DEEPGRAM_API_KEY | Enables live transcription and synthesized conversation audio. |

Keep keys out of Vite and source control. Forward WebSocket upgrades on /api/voice/listen and disable buffering on /api/voice/speak. Allow microphone access and AudioWorklet on the workout page. The backend requires a signed-in account. It allows one active recognition stream and 40 speech or dialogue POSTs per account per minute per worker. Use a shared limiter or gateway across replicas.

Only two voice toggles appear, including in fullscreen. AI Coach starts on unless previously disabled. Mic always starts off. Turning off Mic clears conversation memory. Hiding the tab or finishing stops capture. If Deepgram is unavailable, Mic tries browser recognition, which may use a remote service.

| AI Coach | Mic | Result |
|---|---|---|
| Off | Off | Silent pose tracking |
| On | Off | Counts, corrections and proactive tips without microphone access |
| Off | On | Questions, spoken answers and commands |
| On | On | Both channels with interruption support |

Counts and corrections run locally with a seven-second repeat interval per correction. At selected rep milestones or after a form issue, Groq receives exercise, rep and set targets, elapsed time and the last rep's issue. Tips are limited to one request every 20 seconds and cannot invoke workout controls. The server has a separate cooldown for proactive tips. The next rep, speech interruption, pause or disabling coaching cancels stale advice.

## Data and control boundaries

* The cloud path sends 16 kHz mono PCM in 50 ms frames through FastAPI to Deepgram Nova-3. The worklet detects sustained energy locally and the server relays speech activity and interim notifications. Only finalized turns run commands. Recognition retries use bounded backoff. Capture requests echo cancellation, gain control and noise suppression. Device support varies.
* Exact commands, symptom keywords, form, progress and history queries run locally or use the existing account history API. Stop and switch finalize a session immediately. Switching opens instructions after a successful save. A symptom match pauses a running session. Detection is limited to a vocabulary and can miss or misinterpret symptoms.
* Mic sends otherwise unmatched utterances, exercise and up to three recent question/answer pairs to Groq. These can include saved workout facts. The app retains this memory only while listening. The server validates a single structured selection and rejects arbitrary fields. Model-proposed changes require a separate confirm within ten seconds. Read tools use detector and account data. Advice and encouragement may contain generated wording. Live counts and workout controls use app state.
* On-device English voices are preferred for low latency. If unavailable, Deepgram Aura streams conversation replies as 24 kHz PCM. Local speech synthesis handles provider startup failure, correction cues, reps, sets and safety. Barge-in aborts outstanding requests and stops scheduled sources. Midstream audio failure can truncate a reply. The onscreen text remains available.
* Detector validity, a 70 percent visibility threshold and 400 ms persistence filter corrections. The app remembers the latest sustained issue between rep boundaries and reports repeat issues across two completed reps. Visibility is not a calibrated correctness probability. No encouragement is triggered by a timer.
* The application logs latency and tool categories without transcripts. Review provider retention independently. Browser diagnostics record request and scheduled playback timing, not measured speaker output.

## Repeatable checks

From backend run with the project virtual environment.

    python -m unittest discover -s tests -p "test_voice*.py"

From frontend use Node 24.

    node --test scripts/coach.test.mjs scripts/voice.test.mjs
    npm run build

Service tests use synthetic PCM and simulated upstream providers. Browser tests execute the worklet and speech queue with simulated browser APIs. A live synthetic Groq question selected get_rep_count. Live Deepgram transcription plus Chrome speech start took 966, 864 and 861 ms for the synthetic question How many have I done so far? This local benchmark includes endpointing and device voice startup. It excludes Azure latency, microphone capture, acoustic delay and generative answers.

## Device acceptance

Use a test account. Deny microphone access and verify manual controls. Re-enable input, start, compare spoken counts with the live counter, pause, resume and ask about the last workout. Check that switching saves exactly once. Test with headphones and speakers, background noise, an interrupted connection and a hidden tab. Confirm capture ends on exit.

Use synchronized audio and frame timestamps to compare p95 first qualifying frame to audible correction, end of question to audible reply and speech onset to silence with 1000, 2000 and 300 ms respectively. Include reconnection and provider failure runs separately.
