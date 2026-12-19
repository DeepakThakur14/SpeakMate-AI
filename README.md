# SpeakMate AI

A full-stack English speaking practice coach. Users can practise through microphone or text, engage in unlimited real-time conversations with an AI coach, create an account, save practice history to MongoDB, and receive deep learning analytics and daily progress tracking.

## Features
- **Unlimited Real-Time AI Conversation**:
  - Practice for any duration: 1 minute, 5 minutes, 10 minutes, 30 minutes, 1 hour, or as long as you want
  - Live count-up session timer with session start time and duration tracking
  - Continuous speech activity detection and end-of-utterance silence handling
  - Automatic microphone reactivation after AI finishes speaking for hands-free conversational flow
  - Long conversation memory: summarization of earlier turns, maintaining context continuity, and avoiding repeating questions
  - Error resilience with message preservation and retry capability
  - Manual "End Practice" control that saves the exact elapsed duration to MongoDB
- Browser speech recognition (Chrome/Edge recommended) and text fallback
- AI conversation and spoken AI replies
- Signup, login, profile update and JWT authentication
- **Real Daily Progress Tracking & Learning Analytics**:
  - Interactive multi-metric Chart.js graphs (Grammar, Vocabulary, Fluency, Communication, Overall Performance, and Speaking Duration)
  - Time filters: Last 7 Days, Last 30 Days, Last 90 Days, Last 6 Months, and Custom Date Range
  - GitHub-style 365-day practice activity calendar with color intensity based on actual speaking minutes
  - Current & longest learning streak calculation based on real consecutive practice days
  - Daily performance comparison (Today vs. Yesterday, Weekly, Prior Week, Monthly averages with genuine improvement percentage)
  - Comprehensive Daily Learning Report with speaking time, completed sessions, score breakdown, aggregated grammar mistakes, new vocabulary learned, and personalized recommended practice topic
  - Multi-user data isolation and deduplication
  - Automatic real-time dashboard updates after session completion without manual page refresh
- Rate limiting, password hashing, request validation and security headers

> Scores are AI estimates based on the text transcript. This app does not measure pronunciation, accent, or acoustic speaking fluency.

## Requirements
- Node.js 20+
- MongoDB (local or Atlas)
- OpenAI API key with API access/billing enabled (required for real AI chat, speech-to-text transcription, and TTS voice)

## Setup / Run locally
1. Open a terminal in `Backend`.
2. Install dependencies: `npm install`
3. Copy `.env.example` to `.env`.
4. Set environment variables in `Backend/.env`:
   - `OPENAI_API_KEY` (required for real AI replies, Whisper transcription, and TTS)
   - `MONGODB_URI` (MongoDB connection string)
   - `JWT_SECRET` (strong random secret, 32+ chars)
   - `OPENAI_MODEL` (optional, default `gpt-4.1-mini`)
   - `OPENAI_TRANSCRIBE_MODEL` (optional, default `whisper-1`)
   - `OPENAI_TTS_MODEL` (optional, default `gpt-4o-mini-tts`)
   - `OPENAI_TTS_VOICE` (optional, default `alloy`)
   - `PORT` (optional, default `3000`)
5. Start the app: `npm start` (or `npm run dev`)
6. Open `http://localhost:3000` in Chrome or Edge. Allow microphone permission for voice practice.

> The frontend is served by Express. Do not open `Frontend/index.html` directly as a file.

## Environment variables
See `Backend/.env.example`. Never commit real secrets. `.env` is gitignored.

## Main API routes
- Auth: `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `POST /api/auth/forgot-password`, `POST /api/auth/reset-password`
- Conversation: `POST /api/chat` (also `POST /api/conversation/message`), `POST /api/conversation/start`, `POST /api/conversation/end`, `GET /api/conversation/history`
- Analysis: `POST /api/analyze` (also `POST /api/analysis/analyze`), `GET /api/analysis/daily|weekly|monthly|performance`
- Speech (real audio): `POST /api/speech/transcribe` (audio upload -> transcript + confidence), `POST /api/speech/tts` (text -> mp3), `POST /api/pronunciation/analyze` (audio-based pronunciation/clarity score)
- Sessions/Progress: `POST /api/sessions`, `GET /api/sessions`, `GET /api/progress/*`
- Vocabulary/Profile: `/api/vocabulary*`, `/api/profile`

## How scoring works (real data)
- Grammar/vocabulary/fluency/sentence formation/communication are computed from the actual transcript (AI evaluation when `OPENAI_API_KEY` is configured, with rule-based fallback).
- Speaking speed (WPM) is computed from transcript word count and session/speaking duration.
- Pronunciation is **audio-based**: it uses speech-to-text transcription confidence/log-probability signals from the uploaded audio (`/api/pronunciation/analyze` / `/api/speech/transcribe`). It is **not** guessed from text alone. If no audio confidence signal is available, the UI shows pronunciation as not measured.
- Dashboard/progress/history charts are calculated from real MongoDB session records for the logged-in user (no hardcoded sample performance data).

## Manual test checklist
1. Register a new user, log out, log in; confirm protected pages redirect when logged out.
2. Use ?Forgot password? on login to generate a reset link, open it, reset password, and log in with the new password.
3. Start a practice session (pick a mode + duration), speak via mic, confirm AI replies and voice playback.
4. End session and confirm feedback includes scores/mistakes and session is saved.
5. Open Dashboard/Progress/History and confirm charts/history update from saved sessions.
6. Check `/api/health` shows database connected.

## Deploy to Production (MongoDB Atlas + Render + Vercel)

### 1. MongoDB Atlas
1. Create a free M0 cluster in MongoDB Atlas.
2. Create a database user and allow network access (`0.0.0.0/0` or Render outbound IPs for initial Render setup).
3. Copy your `mongodb+srv://...` connection string with the database name (e.g. `/speakmate?retryWrites=true&w=majority`).

### 2. Render (Backend)
1. Push repository to GitHub (never commit `.env`, `.env.local`, `.env.production`, or `node_modules/`).
2. Create a Web Service on Render (or use `render.yaml`) with:
   - **Root Directory**: `Backend`
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Health Check Path**: `/api/health`
3. Set Environment Variables on Render:
   - `NODE_ENV=production`
   - `MONGODB_URI=<your MongoDB Atlas connection string>`
   - `JWT_SECRET=<random string, 32+ characters>`
   - `CLIENT_ORIGIN=https://<your-vercel-app>.vercel.app`
   - `AI_PROVIDER=<groq | openrouter | openai | gemini | together | openai_compatible>`
   - `AI_API_KEY=<your hosted AI provider key>`
   - `AI_MODEL=<model id for chosen provider>`
   - (Optional for `openai_compatible`: `AI_BASE_URL=<provider endpoint URL>`)
4. Deploy and verify `https://<your-render-service>.onrender.com/api/health`.

### 3. Vercel (Frontend)
1. Import the GitHub repository in Vercel (repository root, using `vercel.json`).
2. Set Environment Variable on Vercel:
   - `API_BASE_URL=https://<your-render-service>.onrender.com`
   - Do **not** put `MONGODB_URI`, `JWT_SECRET`, or AI keys in Vercel.
3. Deploy — `node scripts/generate-frontend-config.js` generates `Frontend/config.js` from `API_BASE_URL` automatically during build.
4. Copy your final Vercel URL into `CLIENT_ORIGIN` on Render and redeploy Render if needed.
