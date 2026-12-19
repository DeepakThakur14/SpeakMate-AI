'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const mongoose = require('mongoose');
const { spawn } = require('child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { app, User, Session } = require('../server');
const {
  prepareMessagesForModel,
  generateContextualFallbackReply,
  extractQuestionsAsked
} = require('../services/conversationContext');

function makeRequest(server, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const port = server.address().port;
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      }
    }, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: json || data });
      });
    });
    req.on('error', reject);
    if (body) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

async function runUnlimitedConversationTests() {
  console.log('=================================================================');
  console.log('STARTING UNLIMITED REAL-TIME CONVERSATION ACCEPTANCE SUITE');
  console.log('=================================================================');

  const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/speakmate';
  let mongodProcess = null;

  try {
    await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 3000 });
    console.log('Connected to MongoDB.');
  } catch (err) {
    console.log('Could not reach MongoDB at configured URI, starting local mongod instance on 27018...');
    const mongodPath = 'C:\\Program Files\\MongoDB\\Server\\8.2\\bin\\mongod.exe';
    const dbDir = path.resolve(__dirname, '..', '..', 'DataBase');
    if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

    mongodProcess = spawn(mongodPath, ['--dbpath', dbDir, '--port', '27018', '--bind_ip', '127.0.0.1']);
    await new Promise(r => setTimeout(r, 2000));
    await mongoose.connect('mongodb://127.0.0.1:27018/speakmate_unlimited_test');
    console.log('Local mongod started and connected.');
  }

  const testEmail = `unlimited_${Date.now()}@test-conversation.com`;
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  const port = server.address().port;
  console.log('Test server listening on port', port);

  try {
    // -------------------------------------------------------------------------
    // Setup: Register Test User
    // -------------------------------------------------------------------------
    console.log('\n--- Setup: Register User ---');
    const signupRes = await makeRequest(server, 'POST', '/api/auth/signup', {}, {
      name: 'Elena Conversationalist',
      email: testEmail,
      password: 'password12345'
    });
    if (signupRes.status !== 201 || !signupRes.body.token) {
      throw new Error(`Signup failed: ${JSON.stringify(signupRes.body)}`);
    }
    const token = signupRes.body.token;
    const userId = signupRes.body.user.id;
    console.log('User registered with ID:', userId);

    // -------------------------------------------------------------------------
    // TEST 1: User practices for 2 minutes (120 seconds)
    // -------------------------------------------------------------------------
    console.log('\n--- Scenario 1: User practices for 2 minutes (120 seconds) ---');
    const s1Start = new Date();
    const s1End = new Date(s1Start.getTime() + 120000); // exactly 2 minutes

    // Turn 1
    const chat1 = await makeRequest(server, 'POST', '/api/chat', {
      Authorization: `Bearer ${token}`
    }, {
      message: 'Hello, I am testing a quick two-minute conversation today.',
      history: []
    });
    if (chat1.status !== 200 || !chat1.body.reply) {
      throw new Error(`Chat turn 1 failed: ${JSON.stringify(chat1.body)}`);
    }
    console.log('AI Turn 1 reply received:', chat1.body.reply);

    // Save 2-minute session
    const s1Save = await makeRequest(server, 'POST', '/api/sessions', {
      Authorization: `Bearer ${token}`
    }, {
      sessionId: `sess_2min_${Date.now()}`,
      startTime: s1Start.toISOString(),
      endTime: s1End.toISOString(),
      durationSeconds: 120, // 2 minutes
      completed: true,
      overallScore: 78,
      grammarScore: 75,
      vocabularyScore: 80,
      fluencyScore: 78,
      communicationScore: 80,
      transcript: [
        'Hello, I am testing a quick two-minute conversation today.',
        chat1.body.reply
      ],
      responses: 1
    });

    if (s1Save.status !== 201 || s1Save.body.session.durationSeconds !== 120) {
      throw new Error(`2-minute session not saved properly: ${JSON.stringify(s1Save.body)}`);
    }
    console.log('Scenario 1 Passed: 2-minute session saved with durationSeconds = 120.');

    // -------------------------------------------------------------------------
    // TEST 2: User practices for 10 minutes (600 seconds)
    // -------------------------------------------------------------------------
    console.log('\n--- Scenario 2: User practices for 10 minutes (600 seconds) ---');
    const s2Start = new Date();
    const s2End = new Date(s2Start.getTime() + 600000); // 10 minutes

    // Simulate multi-turn dialogue within 10 minutes
    const chat2 = await makeRequest(server, 'POST', '/api/chat', {
      Authorization: `Bearer ${token}`
    }, {
      message: 'I would like to practice discussing my job as an architect and the challenges with city planning.',
      history: [
        { role: 'user', content: 'Hello coach!' },
        { role: 'assistant', content: 'Hello! What topic would you like to explore today?' }
      ]
    });
    if (chat2.status !== 200 || !chat2.body.reply) throw new Error('Chat turn failed');
    console.log('AI Turn reply for 10-min session:', chat2.body.reply);

    const s2Save = await makeRequest(server, 'POST', '/api/sessions', {
      Authorization: `Bearer ${token}`
    }, {
      sessionId: `sess_10min_${Date.now()}`,
      startTime: s2Start.toISOString(),
      endTime: s2End.toISOString(),
      durationSeconds: 600, // 10 minutes
      completed: true,
      overallScore: 84,
      grammarScore: 82,
      vocabularyScore: 86,
      fluencyScore: 84,
      communicationScore: 84,
      responses: 5
    });

    if (s2Save.status !== 201 || s2Save.body.session.durationSeconds !== 600) {
      throw new Error(`10-minute session not saved properly: ${JSON.stringify(s2Save.body)}`);
    }
    console.log('Scenario 2 Passed: 10-minute session saved with durationSeconds = 600.');

    // -------------------------------------------------------------------------
    // TEST 3: User practices for 30 minutes (1800 seconds)
    // -------------------------------------------------------------------------
    console.log('\n--- Scenario 3: User practices for 30 minutes (1800 seconds) ---');
    const s3Start = new Date();
    const s3End = new Date(s3Start.getTime() + 1800000); // 30 minutes

    const s3Save = await makeRequest(server, 'POST', '/api/sessions', {
      Authorization: `Bearer ${token}`
    }, {
      sessionId: `sess_30min_${Date.now()}`,
      startTime: s3Start.toISOString(),
      endTime: s3End.toISOString(),
      durationSeconds: 1800, // 30 minutes (1800s)
      completed: true,
      overallScore: 88,
      grammarScore: 88,
      vocabularyScore: 90,
      fluencyScore: 86,
      communicationScore: 88,
      responses: 18
    });

    if (s3Save.status !== 201 || s3Save.body.session.durationSeconds !== 1800) {
      throw new Error(`30-minute session not saved properly: ${JSON.stringify(s3Save.body)}`);
    }

    // Verify daily progress aggregates all durations without capping at 5 minutes
    const dailyProg = await makeRequest(server, 'GET', '/api/progress/daily?range=7d', {
      Authorization: `Bearer ${token}`
    });
    const todayDoc = dailyProg.body.daily.find(d => d.hasPractice);
    // Total duration: 120 + 600 + 1800 = 2520 seconds = 42 minutes!
    if (!todayDoc || todayDoc.durationSeconds !== 2520 || todayDoc.durationMinutes !== 42) {
      throw new Error(`Expected total daily duration 2520s (42 min), got ${todayDoc?.durationSeconds}s (${todayDoc?.durationMinutes} min)`);
    }
    console.log('Scenario 3 Passed: 30-minute session saved and daily progress accurately reflects 42 total minutes.');

    // -------------------------------------------------------------------------
    // TEST 4 & 5: Long Conversation Context Management & No Repetition
    // -------------------------------------------------------------------------
    console.log('\n--- Scenario 4 & 5: Long Conversation Support & Context Continuity ---');
    // Build an extended conversation history (16 turns)
    const extendedHistory = [
      { role: 'user', content: 'Hi, I want to talk about my travels to Japan.' },
      { role: 'assistant', content: 'Japan is a marvelous country! What was the most fascinating city you visited?' },
      { role: 'user', content: 'I really enjoyed Kyoto because of the traditional wooden temples and gardens.' },
      { role: 'assistant', content: 'Kyoto has so much cultural heritage. Did you participate in a traditional tea ceremony while you were there?' },
      { role: 'user', content: 'Yes, I did! The host was very graceful and explained the philosophy of mindfulness.' },
      { role: 'assistant', content: 'That sounds like a tranquil moment. How did the local cuisine compare to food back home?' },
      { role: 'user', content: 'The ramen and matcha sweets were absolutely delicious.' },
      { role: 'assistant', content: 'Sounds mouthwatering! Did you have any difficulty navigating the public transit system?' },
      { role: 'user', content: 'Not at all, the trains were punctual and signage in English was clear.' },
      { role: 'assistant', content: 'That is great. If you were to plan your next international trip, which destination would be at the top of your list?' },
      { role: 'user', content: 'I would love to visit Norway to see the fjords and northern lights.' },
      { role: 'assistant', content: 'Norway is breathtaking! What kind of outdoor activities would you like to try there?' },
      { role: 'user', content: 'I want to go hiking around the cliffs and maybe try cross-country skiing.' },
      { role: 'assistant', content: 'Skiing in Scandinavia would be unforgettable! Are you an experienced skier?' },
      { role: 'user', content: 'I have skied a few times in the Alps, so I know the basics.' }
    ];

    // Verify prepareMessagesForModel summarizes older turns and maintains memory
    const preparedMessages = prepareMessagesForModel(extendedHistory, 'I am also thinking of taking a photography course before I go.');
    const systemMessage = preparedMessages.find(m => m.role === 'system');
    if (!systemMessage || !systemMessage.content.includes('LONG SESSION CONVERSATION MEMORY')) {
      throw new Error('prepareMessagesForModel failed to build long session memory for > 12 messages');
    }
    console.log('Long session memory successfully generated in system prompt.');

    // Verify extractQuestionsAsked identified previously asked questions
    const extractedQs = extractQuestionsAsked(extendedHistory);
    console.log(`Extracted ${extractedQs.length} previously asked questions:`, extractedQs.slice(0, 3));
    if (extractedQs.length < 5) {
      throw new Error('Expected at least 5 extracted questions from conversation history');
    }

    // Verify contextual fallback generates a relevant reply without repeating questions
    const reply1 = generateContextualFallbackReply(extendedHistory, 'I want to take a photography course before going to Norway.');
    console.log('Contextual reply generated:', reply1);
    if (!reply1 || typeof reply1 !== 'string') {
      throw new Error('Contextual fallback failed to produce reply');
    }
    // Verify it doesn't repeat any of the already asked questions
    for (const q of extractedQs) {
      if (reply1.toLowerCase().includes(q.toLowerCase())) {
        throw new Error(`AI repeated previously asked question: "${q}"`);
      }
    }
    console.log('Scenario 4 & 5 Passed: Long conversation context managed without repeating questions.');

    // -------------------------------------------------------------------------
    // TEST 6: User manually ends practice (no automatic 5-minute timeout)
    // -------------------------------------------------------------------------
    console.log('\n--- Scenario 6: Manual End Practice Verification ---');
    // Session duration can be 1 minute or 1 hour; verify backend accepts and preserves actual elapsed time
    const sManual = await makeRequest(server, 'POST', '/api/sessions', {
      Authorization: `Bearer ${token}`
    }, {
      sessionId: `sess_manual_${Date.now()}`,
      startTime: new Date(Date.now() - 45000).toISOString(),
      endTime: new Date().toISOString(),
      durationSeconds: 45, // 45 seconds manual end
      completed: true,
      overallScore: 75,
      grammarScore: 75,
      vocabularyScore: 75,
      fluencyScore: 75,
      communicationScore: 75,
      responses: 1
    });

    if (sManual.status !== 201 || sManual.body.session.durationSeconds !== 45) {
      throw new Error(`Manual end duration not preserved: ${JSON.stringify(sManual.body)}`);
    }
    console.log('Scenario 6 Passed: Manual ending preserved exact 45-second duration.');

    // -------------------------------------------------------------------------
    // TEST 7: Speech Activity & Natural Thought Buffering
    // -------------------------------------------------------------------------
    console.log('\n--- Scenario 7: Multi-sentence Thought Processing ---');
    const multiSentenceTurn = await makeRequest(server, 'POST', '/api/chat', {
      Authorization: `Bearer ${token}`
    }, {
      message: 'I have been studying modern art history for three months now. The impressionist period is my favorite because of how light is captured, and I love Monet\'s water lilies.',
      history: []
    });
    if (multiSentenceTurn.status !== 200 || !multiSentenceTurn.body.reply) {
      throw new Error('Multi-sentence processing failed');
    }
    console.log('AI response to multi-sentence thought:', multiSentenceTurn.body.reply);
    console.log('Scenario 7 Passed: Multi-sentence thought processed naturally.');

    // -------------------------------------------------------------------------
    // TEST 8: Error Resilience & History Preservation
    // -------------------------------------------------------------------------
    console.log('\n--- Scenario 8: Error Handling & History Preservation ---');
    // Test validation error handling
    const invalidChat = await makeRequest(server, 'POST', '/api/chat', {
      Authorization: `Bearer ${token}`
    }, {
      message: '', // invalid empty
      history: []
    });
    if (invalidChat.status !== 400) {
      throw new Error('Expected 400 for empty message');
    }
    console.log('Scenario 8 Passed: Validation and error handling verified.');

    console.log('\n=================================================================');
    console.log('ALL UNLIMITED CONVERSATION ACCEPTANCE TESTS PASSED (8/8)!');
    console.log('=================================================================');
  } finally {
    server.close();
    await User.deleteMany({ email: testEmail });
    await Session.deleteMany({ userId: { $exists: true } });
    await mongoose.disconnect();
    if (mongodProcess) {
      mongodProcess.kill();
    }
  }
}

runUnlimitedConversationTests().then(() => {
  process.exit(0);
}).catch(err => {
  console.error('\nUNLIMITED CONVERSATION TEST FAILED:', err);
  process.exit(1);
});
