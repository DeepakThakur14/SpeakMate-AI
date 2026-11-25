# SpeakMate AI

SpeakMate AI is a five-minute English speaking practice app. It uses browser speech recognition for microphone input, browser speech synthesis for spoken replies, and an OpenAI-powered backend for conversation.

## Requirements
- Node.js 18 or newer
- Google Chrome or Microsoft Edge (recommended for microphone speech recognition)
- An OpenAI API key for real AI conversations
- Internet connection for speech recognition and AI requests

## Setup (Windows)
1. Extract the project ZIP.
2. Open the `Backend` folder in VS Code or a terminal.
3. Install dependencies:
   ```bash
   npm install
   ```
4. Copy `.env.example` to a new file named `.env` in the same `Backend` folder.
5. Open `Backend/.env` and replace `your_openai_api_key_here` with your own API key. Never share or upload this file.
6. Start the server:
   ```bash
   npm start
   ```
7. Open **http://localhost:3000** in Chrome or Edge. Do not open `Frontend/index.html` directly as a `file://` page.
8. Allow microphone access when the browser asks.

## Features
- Five-minute practice timer
- AI conversation through the backend
- Speech-to-text using the browser Web Speech API
- Text-to-speech for AI replies
- Text input fallback if microphone recognition is unavailable
- Conversation transcript and clear server/API error messages
- Health endpoint at `http://localhost:3000/api/health`

## Troubleshooting
- **AI says it is not configured:** create `Backend/.env`, add `OPENAI_API_KEY=...`, and restart the server.
- **Cannot reach server:** make sure `npm start` is running and visit `http://localhost:3000`.
- **Microphone is blocked:** allow microphone permission in the browser address-bar/site settings. Check Windows microphone privacy settings too.
- **Speech recognition network error:** browser speech recognition may require internet and may not work in every browser/network. Use the text box as an alternative.
- **No voice output:** check system volume and browser audio permissions.

## Security
The OpenAI API key is read only by the backend from `Backend/.env`. Do not put the key in frontend JavaScript or commit `.env` to GitHub.
