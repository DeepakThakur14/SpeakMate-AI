'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { spawn } = require('child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { app, User, Session, PracticeSession, Vocabulary } = require('../server');

function makeRequest(server, method, requestPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const port = server.address().port;
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: requestPath,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      }
    }, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) { }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: json !== null ? json : data
        });
      });
    });
    req.on('error', reject);
    if (body) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

function assert(condition, message) {
  if (!condition) {
    console.error('❌ FAILED ASSERTION:', message);
    throw new Error(message);
  }
  console.log('  ✓', message);
}

async function runIntegrationTests() {
  console.log('=================================================================');
  console.log('STARTING SPEAKMATE COMPLETE FRONTEND-BACKEND INTEGRATION TESTS');
  console.log('=================================================================\n');

  const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/speakmate';
  let mongodProcess = null;

  try {
    await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 3000 });
    console.log('Connected to MongoDB at', mongoUri);
  } catch (err) {
    console.log('Starting local mongod instance...');
    const mongodPath = 'C:\\Program Files\\MongoDB\\Server\\8.2\\bin\\mongod.exe';
    const dbDir = path.resolve(__dirname, '..', '..', 'DataBase');
    if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

    mongodProcess = spawn(mongodPath, ['--dbpath', dbDir, '--port', '27018', '--bind_ip', '127.0.0.1']);
    await new Promise(r => setTimeout(r, 2000));
    await mongoose.connect('mongodb://127.0.0.1:27018/speakmate_integration_test');
  }

  // Clear test users & collections
  await User.deleteMany({ email: /@integrationtest\.com$/ });
  await Session.deleteMany({ sessionId: /^test_session_/ });
  await Vocabulary.deleteMany({ word: /^(Eloquent|Resilience|Serendipity|Metaphor)$/i });

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const serverPort = server.address().port;
  console.log(`Express integration test server listening on port ${serverPort}\n`);

  try {
    // -------------------------------------------------------------------------
    // TEST 1: Open website without login -> Public landing page
    // -------------------------------------------------------------------------
    console.log('--- TEST 1: Open website without login (Public landing page) ---');
    const res1 = await makeRequest(server, 'GET', '/');
    assert(res1.status === 200, 'GET / returns HTTP 200');
    assert(typeof res1.body === 'string' && res1.body.includes('Speak English.') && res1.body.includes('Become Confident.'), 'Landing page has headline "Speak English. Become Confident."');
    assert(!res1.body.includes('id="micButton"'), 'Public landing page does NOT have active microphone');
    assert(!res1.body.includes('id="startButton"'), 'Public landing page does NOT have practice start button');

    // -------------------------------------------------------------------------
    // TEST 2: Click Create Account -> Signup page opens
    // -------------------------------------------------------------------------
    console.log('\n--- TEST 2: Click Create Account (Signup page opens) ---');
    const res2 = await makeRequest(server, 'GET', '/signup.html');
    assert(res2.status === 200, 'GET /signup.html returns HTTP 200');
    assert(typeof res2.body === 'string' && res2.body.includes('Create Free Account'), 'Signup page contains "Create Free Account"');
    assert(res2.body.includes('id="signupConfirmPassword"'), 'Signup page includes confirm password field');

    // -------------------------------------------------------------------------
    // TEST 3: Register a new user -> Saved in MongoDB
    // -------------------------------------------------------------------------
    console.log('\n--- TEST 3: Register new user (POST /api/auth/register) ---');
    const testUser = {
      name: 'Integration Learner',
      email: 'learner@integrationtest.com',
      password: 'StrongPassword123!',
      confirmPassword: 'StrongPassword123!'
    };
    const res3 = await makeRequest(server, 'POST', '/api/auth/register', {}, testUser);
    assert(res3.status === 201, 'POST /api/auth/register returns HTTP 201');
    assert(res3.body.success === true, 'Registration reports success: true');
    assert(Boolean(res3.body.token), 'Registration returns JWT token');
    assert(res3.headers['set-cookie'] && res3.headers['set-cookie'].some(c => c.includes('token=')), 'Registration sets authentication cookie');
    const userToken = res3.body.token;

    // Verify directly in MongoDB
    const dbUser = await User.findOne({ email: testUser.email });
    assert(Boolean(dbUser), 'User is saved in MongoDB');
    assert(dbUser.passwordHash.startsWith('$2'), 'Password stored as bcrypt hash');
    const bcryptCheck = await bcrypt.compare(testUser.password, dbUser.passwordHash);
    assert(bcryptCheck === true, 'Bcrypt hash validates password');

    // -------------------------------------------------------------------------
    // TEST 4: Login with registered credentials -> Returns JWT & Cookie
    // -------------------------------------------------------------------------
    console.log('\n--- TEST 4: Login with registered credentials (POST /api/auth/login) ---');
    const res4 = await makeRequest(server, 'POST', '/api/auth/login', {}, {
      email: testUser.email,
      password: testUser.password
    });
    assert(res4.status === 200, 'POST /api/auth/login returns HTTP 200');
    assert(res4.body.success === true, 'Login reports success: true');
    assert(Boolean(res4.body.token), 'Login returns valid token');
    assert(res4.headers['set-cookie'] && res4.headers['set-cookie'].some(c => c.includes('token=')), 'Login sets authentication cookie');

    // -------------------------------------------------------------------------
    // TEST 5: Refresh dashboard / Verify active session (GET /api/auth/me)
    // -------------------------------------------------------------------------
    console.log('\n--- TEST 5: Refresh dashboard & verify session (GET /api/auth/me) ---');
    const res5 = await makeRequest(server, 'GET', '/api/auth/me', {
      'Authorization': `Bearer ${userToken}`
    });
    assert(res5.status === 200, 'GET /api/auth/me returns HTTP 200');
    assert(res5.body.user.name === testUser.name, 'Authenticated user name matches');
    assert(res5.body.user.email === testUser.email, 'Authenticated user email matches');

    // -------------------------------------------------------------------------
    // TEST 6: Open Practice page with authentication
    // -------------------------------------------------------------------------
    console.log('\n--- TEST 6: Open Practice page with authentication ---');
    // Using Cookie authentication
    const res6 = await makeRequest(server, 'GET', '/practice.html', {
      'Cookie': `token=${userToken}`
    });
    assert(res6.status === 200, 'GET /practice.html with auth cookie returns HTTP 200');
    assert(typeof res6.body === 'string' && (res6.body.includes('AI Speaking Practice') || res6.body.includes('Unlimited Speaking Practice')) && res6.body.includes('id="conversation"'), 'Practice page loads conversation card');

    // -------------------------------------------------------------------------
    // TEST 7: Send a message to AI Coach (POST /api/chat)
    // -------------------------------------------------------------------------
    console.log('\n--- TEST 7: Send message to AI Coach (POST /api/chat) ---');
    const chatMsg = 'Hello! I am preparing for a job interview and would like to practice speaking English.';
    const res7 = await makeRequest(server, 'POST', '/api/chat', {
      'Authorization': `Bearer ${userToken}`
    }, {
      message: chatMsg,
      history: []
    });
    assert(res7.status === 200, 'POST /api/chat returns HTTP 200');
    assert(res7.body.success === true, 'Chat response indicates success');
    assert(typeof res7.body.reply === 'string' && res7.body.reply.length > 5, 'AI coach returns conversational response');
    assert(res7.body.provider === 'ollama', 'AI coach uses Ollama LLM provider');

    // Verify grammar correction turn & analyzer endpoint (Phase 3 & 5)
    const resAnalyze = await makeRequest(server, 'POST', '/api/analyze', {
      'Authorization': `Bearer ${userToken}`
    }, {
      transcript: 'Yesterday I go to college and meeted my friend. I am agree it was very nice.',
      durationSeconds: 60,
      speakingSeconds: 30,
      avgConfidence: null,
      mode: 'daily'
    });
    assert(resAnalyze.status === 200 && resAnalyze.body.success === true, 'POST /api/analyze returns HTTP 200');
    assert(resAnalyze.body.analysis.pronunciationScore === null, 'Pronunciation score is strictly null when no audio confidence is supplied');
    assert(resAnalyze.body.analysis.speakingSpeedWpm > 0, 'Speaking speed WPM is calculated from real words/duration');
    assert(Array.isArray(resAnalyze.body.analysis.mistakes) && resAnalyze.body.analysis.mistakes.length >= 1, 'Grammar mistakes detected from learner transcript');

    // -------------------------------------------------------------------------
    // TEST 8: Complete practice session -> Saved in MongoDB
    // -------------------------------------------------------------------------
    console.log('\n--- TEST 8: Complete practice session (POST /api/practice) ---');
    const sessionId = 'test_session_' + Date.now();
    const practicePayload = {
      sessionId,
      startTime: new Date(Date.now() - 300000).toISOString(),
      endTime: new Date().toISOString(),
      durationSeconds: 300,
      completed: true,
      responses: 4,
      overallScore: 84,
      grammarScore: 82,
      vocabularyScore: 86,
      fluencyScore: 85,
      communicationScore: 84,
      vocabularyLearned: [
        { word: 'Resilience', meaning: 'The capacity to recover quickly from difficulties', context: 'Showed great resilience during the challenge' }
      ],
      mistakes: [
        { original: 'She go to store', correction: 'She goes to the store', explanation: 'Third-person singular agreement' }
      ],
      transcript: ['User: Hello', 'Coach: Hi there!']
    };
    const res8 = await makeRequest(server, 'POST', '/api/practice', {
      'Authorization': `Bearer ${userToken}`
    }, practicePayload);
    assert(res8.status === 201, 'POST /api/practice returns HTTP 201');
    assert(res8.body.session.sessionId === sessionId, 'Session ID matches in returned session');

    // Verify session in MongoDB
    const dbSession = await Session.findOne({ sessionId, userId: dbUser.id });
    assert(Boolean(dbSession), 'Session document verified in MongoDB');
    assert(dbSession.durationSeconds === 300, 'Duration is 300 seconds');

    // Verify single session get & delete
    const res8b = await makeRequest(server, 'GET', `/api/practice/${sessionId}`, {
      'Authorization': `Bearer ${userToken}`
    });
    assert(res8b.status === 200 && res8b.body.session.sessionId === sessionId, 'GET /api/practice/:id retrieves session');

    // -------------------------------------------------------------------------
    // TEST 9: Open Progress & Analytics (GET /api/progress/daily & /weekly)
    // -------------------------------------------------------------------------
    console.log('\n--- TEST 9: Open Progress & Analytics ---');
    const res9 = await makeRequest(server, 'GET', '/api/progress/daily?range=7d', {
      'Authorization': `Bearer ${userToken}`
    });
    assert(res9.status === 200, 'GET /api/progress/daily returns HTTP 200');
    assert(res9.body.success === true, 'Daily progress reports success');
    assert(Array.isArray(res9.body.daily), 'Daily records returned as array');
    const todayRecord = res9.body.daily.find(d => d.hasPractice);
    assert(Boolean(todayRecord), 'Today record found with practice');
    assert(todayRecord.overallScore === 84, 'Today overall score is 84');

    const res9Weekly = await makeRequest(server, 'GET', '/api/progress/weekly', {
      'Authorization': `Bearer ${userToken}`
    });
    assert(res9Weekly.status === 200, 'GET /api/progress/weekly returns HTTP 200');

    const res9Activity = await makeRequest(server, 'GET', '/api/progress/activity', {
      'Authorization': `Bearer ${userToken}`
    });
    assert(res9Activity.status === 200, 'GET /api/progress/activity returns HTTP 200');

    // -------------------------------------------------------------------------
    // TEST 10: Open Profile & Update (GET /api/profile & PUT /api/profile)
    // -------------------------------------------------------------------------
    console.log('\n--- TEST 10: Profile inspection & update ---');
    const res10 = await makeRequest(server, 'GET', '/api/profile', {
      'Authorization': `Bearer ${userToken}`
    });
    assert(res10.status === 200, 'GET /api/profile returns HTTP 200');
    assert(res10.body.profile.email === testUser.email, 'Profile returns correct email');
    assert(res10.body.profile.totalSpeakingMinutes === 5, 'Profile total speaking minutes is 5');

    const res10Update = await makeRequest(server, 'PUT', '/api/profile', {
      'Authorization': `Bearer ${userToken}`
    }, { name: 'Integration Pro' });
    assert(res10Update.status === 200, 'PUT /api/profile returns HTTP 200');
    assert(res10Update.body.user.name === 'Integration Pro', 'Profile name successfully updated');

    // -------------------------------------------------------------------------
    // TEST 11: Vocabulary CRUD Integration
    // -------------------------------------------------------------------------
    console.log('\n--- TEST 11: Vocabulary CRUD endpoints ---');
    // Verify Resilience was automatically synced from practice session
    const resVocabList = await makeRequest(server, 'GET', '/api/vocabulary', {
      'Authorization': `Bearer ${userToken}`
    });
    assert(resVocabList.status === 200, 'GET /api/vocabulary returns HTTP 200');
    assert(resVocabList.body.vocabulary.some(v => v.word.toLowerCase() === 'resilience'), 'Resilience auto-synced from practice');

    // Add new word manually
    const resAddVocab = await makeRequest(server, 'POST', '/api/vocabulary', {
      'Authorization': `Bearer ${userToken}`
    }, {
      word: 'Serendipity',
      meaning: 'Finding valuable things unexpectedly',
      context: 'Meeting my mentor was pure serendipity',
      difficulty: 'Hard'
    });
    assert(resAddVocab.status === 201, 'POST /api/vocabulary returns HTTP 201');
    const vocabId = resAddVocab.body.vocabulary._id;

    // Update word
    const resPutVocab = await makeRequest(server, 'PUT', `/api/vocabulary/${vocabId}`, {
      'Authorization': `Bearer ${userToken}`
    }, {
      meaning: 'Pleasant surprises or lucky discoveries',
      difficulty: 'Medium'
    });
    assert(resPutVocab.status === 200, 'PUT /api/vocabulary/:id returns HTTP 200');
    assert(resPutVocab.body.vocabulary.difficulty === 'Medium', 'Vocabulary difficulty updated');

    // Delete word
    const resDelVocab = await makeRequest(server, 'DELETE', `/api/vocabulary/${vocabId}`, {
      'Authorization': `Bearer ${userToken}`
    });
    assert(resDelVocab.status === 200, 'DELETE /api/vocabulary/:id returns HTTP 200');

    // -------------------------------------------------------------------------
    // TEST 12: Logout & Invalidate Session (POST /api/auth/logout)
    // -------------------------------------------------------------------------
    console.log('\n--- TEST 12: Logout & Session Invalidation ---');
    const res12 = await makeRequest(server, 'POST', '/api/auth/logout', {
      'Authorization': `Bearer ${userToken}`
    });
    assert(res12.status === 200, 'POST /api/auth/logout returns HTTP 200');
    assert(res12.headers['set-cookie'] && res12.headers['set-cookie'].some(c => c.includes('token=;')), 'Logout clears token cookie');

    const resAfterLogout = await makeRequest(server, 'GET', '/api/auth/me', {
      'Authorization': `Bearer ${userToken}`
    });
    assert(resAfterLogout.status === 401, 'Revoked token cannot be reused after logout (HTTP 401)');

    // -------------------------------------------------------------------------
    // TEST 13: Protected routes without login redirect to /login.html
    // -------------------------------------------------------------------------
    console.log('\n--- TEST 13: Server-side Page Protection & Redirection ---');
    const protectedPages = ['/dashboard.html', '/practice.html', '/progress.html', '/vocabulary.html', '/profile.html'];
    for (const page of protectedPages) {
      const resProtected = await makeRequest(server, 'GET', page);
      assert(resProtected.status === 302, `GET ${page} without token triggers HTTP 302 redirect`);
      assert(resProtected.headers.location && resProtected.headers.location.includes('/login.html'), `${page} redirects to /login.html`);
    }

    // -------------------------------------------------------------------------
    // TEST 14: Protected API call without token returns HTTP 401
    // -------------------------------------------------------------------------
    console.log('\n--- TEST 14: Protected API calls without token return HTTP 401 ---');
    const resUnauthChat = await makeRequest(server, 'POST', '/api/chat', {}, { message: 'hi' });
    assert(resUnauthChat.status === 401, 'POST /api/chat without token returns HTTP 401');

    const resUnauthProgress = await makeRequest(server, 'GET', '/api/progress/daily');
    assert(resUnauthProgress.status === 401, 'GET /api/progress/daily without token returns HTTP 401');

    const resUnauthProfile = await makeRequest(server, 'GET', '/api/profile');
    assert(resUnauthProfile.status === 401, 'GET /api/profile without token returns HTTP 401');

    // Health check verification (/health and /api/health)
    const resRootHealth = await makeRequest(server, 'GET', '/health');
    assert(
      resRootHealth.status === 200 &&
      resRootHealth.body.status === 'ok' &&
      resRootHealth.body.message === 'SpeakMate-AI backend is running' &&
      resRootHealth.body.database === 'connected',
      'GET /health returns HTTP 200 with status ok and live database connected'
    );

    const resHealth = await makeRequest(server, 'GET', '/api/health');
    assert(
      resHealth.status === 200 &&
      resHealth.body.status === 'ok' &&
      resHealth.body.database === 'connected',
      'GET /api/health returns HTTP 200 status: ok and live database connected'
    );

    // -------------------------------------------------------------------------
    // TEST 15: All static pages and navigation routes load properly
    // -------------------------------------------------------------------------
    console.log('\n--- TEST 15: Navigation & Static Pages Route Verification ---');
    const publicPages = ['/', '/index.html', '/login.html', '/signup.html', '/js/api.js', '/style.css', '/auth.css'];
    for (const p of publicPages) {
      const pRes = await makeRequest(server, 'GET', p);
      assert(pRes.status === 200, `GET ${p} successfully served with HTTP 200`);
    }

    // 404 handler test
    const res404 = await makeRequest(server, 'GET', '/non-existent-page-url');
    assert(res404.status === 404, 'Non-existent page route returns HTTP 404');

    console.log('\n=================================================================');
    console.log('✅ ALL 15 FULL-STACK INTEGRATION TEST SCENARIOS PASSED (100%)!');
    console.log('=================================================================\n');

  } finally {
    server.close();
    await mongoose.disconnect();
    if (mongodProcess) {
      mongodProcess.kill();
    }
  }
}

if (require.main === module) {
  runIntegrationTests().catch(err => {
    console.error('Integration Test Failed:', err);
    process.exit(1);
  });
}

module.exports = { runIntegrationTests };
