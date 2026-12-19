'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { spawn } = require('child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { app, User, Session } = require('../server');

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
        resolve({ status: res.statusCode, headers: res.headers, body: json !== null ? json : data });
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

async function runAuthAccessTests() {
  console.log('=================================================================');
  console.log('STARTING SPEAKMATE MANDATORY AUTHENTICATION ACCEPTANCE TEST SUITE');
  console.log('=================================================================');

  const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/speakmate_auth_test';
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
    await mongoose.connect('mongodb://127.0.0.1:27018/speakmate_auth_test');
  }

  // Clear test collections
  await User.deleteMany({ email: /@authtest\.com$/ });
  await Session.deleteMany({ userId: { $in: await User.find({ email: /@authtest\.com$/ }).distinct('_id') } });

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const serverPort = server.address().port;
  console.log(`Test server running on port ${serverPort}\n`);

  try {
    // =========================================================================
    // SCENARIO 1: Unauthenticated user visits public website
    // =========================================================================
    console.log('--- TEST 1: Public Landing Page Verification ---');
    const landingRes = await makeRequest(server, 'GET', '/');
    assert(landingRes.status === 200, 'GET / returns HTTP 200');
    assert(typeof landingRes.body === 'string', 'Landing page returns HTML content');
    assert(landingRes.body.includes('Speak English.') && landingRes.body.includes('Become Confident.'), 'Landing page has headline "Speak English. Become Confident."');
    assert(landingRes.body.includes('Create Free Account') || landingRes.body.includes('Get Started'), 'Landing page has signup CTA');
    assert(landingRes.body.includes('/login.html'), 'Landing page links to /login.html');
    assert(!landingRes.body.includes('id="micButton"'), 'Landing page does NOT contain active microphone button');
    assert(!landingRes.body.includes('id="startButton"'), 'Landing page does NOT contain speaking practice start button');

    // =========================================================================
    // SCENARIO 2: Unauthenticated user clicks Start Practice / CTA
    // =========================================================================
    console.log('\n--- TEST 2: Unauthenticated CTA Redirection ---');
    assert(landingRes.body.includes('href="/signup.html"') || landingRes.body.includes('href="/login.html"'), 'Landing page CTAs redirect visitors to signup or login');
    const scriptJsContent = fs.readFileSync(path.join(__dirname, '..', '..', 'Frontend', 'script.js'), 'utf8');
    assert((scriptJsContent.includes("if (!token)") || scriptJsContent.includes("if (!getToken())")) && scriptJsContent.includes("window.location.replace('/login.html"), 'script.js startPractice redirects unauthenticated callers to /login.html');

    // =========================================================================
    // SCENARIO 3: Direct access to protected pages without token
    // =========================================================================
    console.log('\n--- TEST 3: Protected Frontend Route Guards ---');
    const protectedPages = ['dashboard.html', 'practice.html', 'progress.html', 'vocabulary.html', 'profile.html'];
    for (const page of protectedPages) {
      const pagePath = path.join(__dirname, '..', '..', 'Frontend', page);
      assert(fs.existsSync(pagePath), `Page file ${page} exists`);
      const html = fs.readFileSync(pagePath, 'utf8');
      assert(html.includes('auth-guard.js'), `${page} includes mandatory auth-guard.js in head`);
    }

    const guardContent = fs.readFileSync(path.join(__dirname, '..', '..', 'Frontend', 'auth-guard.js'), 'utf8');
    assert(guardContent.includes("window.location.replace('/login.html"), 'auth-guard.js synchronously redirects users with missing token to /login.html');

    // =========================================================================
    // SCENARIO 4: User Registration with password hashing & MongoDB persistence
    // =========================================================================
    console.log('\n--- TEST 4: User Registration & Validation ---');
    // Test validation failures
    const shortNameRes = await makeRequest(server, 'POST', '/api/auth/signup', {}, {
      name: 'A',
      email: 'alex@authtest.com',
      password: 'password123',
      confirmPassword: 'password123'
    });
    assert(shortNameRes.status === 400, 'Name < 2 characters rejected with HTTP 400');

    const invalidEmailRes = await makeRequest(server, 'POST', '/api/auth/signup', {}, {
      name: 'Alex Johnson',
      email: 'not-an-email',
      password: 'password123',
      confirmPassword: 'password123'
    });
    assert(invalidEmailRes.status === 400, 'Invalid email rejected with HTTP 400');

    const shortPwRes = await makeRequest(server, 'POST', '/api/auth/signup', {}, {
      name: 'Alex Johnson',
      email: 'alex@authtest.com',
      password: 'short',
      confirmPassword: 'short'
    });
    assert(shortPwRes.status === 400, 'Password < 8 characters rejected with HTTP 400');

    const mismatchPwRes = await makeRequest(server, 'POST', '/api/auth/signup', {}, {
      name: 'Alex Johnson',
      email: 'alex@authtest.com',
      password: 'password123',
      confirmPassword: 'differentPassword456'
    });
    assert(mismatchPwRes.status === 400, 'Mismatched passwords rejected with HTTP 400');

    // Valid registration for User A
    const userAEmail = 'alex.learner@authtest.com';
    const userAPassword = 'SecurePassword123!';
    const regUserARes = await makeRequest(server, 'POST', '/api/auth/signup', {}, {
      name: 'Alex Learner',
      email: userAEmail,
      password: userAPassword,
      confirmPassword: userAPassword
    });
    assert(regUserARes.status === 201, 'Valid registration returns HTTP 201');
    assert(regUserARes.body.success === true, 'Response indicates success');
    assert(Boolean(regUserARes.body.token), 'Response provides JWT token');
    assert(regUserARes.body.user.email === userAEmail, 'Response returns registered user email');

    // Verify bcrypt hash in MongoDB
    const dbUserA = await User.findOne({ email: userAEmail });
    assert(Boolean(dbUserA), 'User record saved in MongoDB');
    assert(dbUserA.passwordHash && dbUserA.passwordHash.startsWith('$2'), 'Password stored as bcrypt hash');
    assert(dbUserA.passwordHash !== userAPassword, 'Plain text password is NEVER stored');
    const isPwCorrect = await bcrypt.compare(userAPassword, dbUserA.passwordHash);
    assert(isPwCorrect === true, 'Bcrypt hash correctly validates original password');

    // Duplicate email registration prevention
    const dupRes = await makeRequest(server, 'POST', '/api/auth/signup', {}, {
      name: 'Alex Duplicate',
      email: userAEmail,
      password: userAPassword,
      confirmPassword: userAPassword
    });
    assert(dupRes.status === 409, 'Duplicate email registration rejected with HTTP 409');

    // =========================================================================
    // SCENARIO 5: User Login with valid credentials
    // =========================================================================
    console.log('\n--- TEST 5: User Login with Valid Credentials ---');
    const loginSuccessRes = await makeRequest(server, 'POST', '/api/auth/login', {}, {
      email: userAEmail,
      password: userAPassword
    });
    assert(loginSuccessRes.status === 200, 'Valid login returns HTTP 200');
    assert(loginSuccessRes.body.success === true, 'Login response success is true');
    assert(Boolean(loginSuccessRes.body.token), 'Login returns valid JWT token');
    const userAToken = loginSuccessRes.body.token;

    // Verify JWT payload
    const decodedToken = jwt.verify(userAToken, process.env.JWT_SECRET);
    assert(decodedToken.sub === dbUserA.id, 'JWT payload contains correct userId in sub');

    // =========================================================================
    // SCENARIO 6: User Login with invalid credentials
    // =========================================================================
    console.log('\n--- TEST 6: User Login with Invalid Credentials ---');
    const badPwRes = await makeRequest(server, 'POST', '/api/auth/login', {}, {
      email: userAEmail,
      password: 'WrongPassword999'
    });
    assert(badPwRes.status === 401, 'Wrong password returns HTTP 401');
    assert(badPwRes.body.success === false, 'Wrong password returns success: false');
    assert(badPwRes.body.message.toLowerCase().includes('incorrect'), 'Error message states incorrect email or password');

    const noUserRes = await makeRequest(server, 'POST', '/api/auth/login', {}, {
      email: 'nonexistent.user@authtest.com',
      password: 'SomePassword123!'
    });
    assert(noUserRes.status === 401, 'Non-existent user returns HTTP 401');

    // =========================================================================
    // SCENARIO 7: Logout & Navigation Prevention
    // =========================================================================
    console.log('\n--- TEST 7: Logout Functionality & Back-Navigation Guard ---');
    assert(guardContent.includes('window.speakmateLogout'), 'auth-guard.js exports speakmateLogout function');
    assert(guardContent.includes("localStorage.removeItem(TOKEN_KEY)"), 'Logout removes speakmate_token_v2 from storage');
    assert(guardContent.includes("window.location.replace('/login.html?logged_out=true')"), 'Logout uses location.replace to prevent back-navigation');

    // =========================================================================
    // SCENARIO 8: Protected Backend APIs reject unauthenticated requests
    // =========================================================================
    console.log('\n--- TEST 8: Protected Backend APIs (HTTP 401 Enforcement) ---');
    const endpointsToTest = [
      { method: 'POST', path: '/api/chat', body: { message: 'Hello' } },
      { method: 'POST', path: '/api/analyze', body: { transcript: 'I practice speaking English.' } },
      { method: 'POST', path: '/api/sessions', body: { sessionId: 'test1', completed: true } },
      { method: 'POST', path: '/api/practice', body: { sessionId: 'test2', completed: true } },
      { method: 'GET', path: '/api/progress/daily' },
      { method: 'GET', path: '/api/progress/streak' },
      { method: 'GET', path: '/api/progress/comparison' },
      { method: 'GET', path: '/api/vocabulary' },
      { method: 'GET', path: '/api/profile' },
      { method: 'GET', path: '/api/auth/me' }
    ];

    for (const ep of endpointsToTest) {
      const res = await makeRequest(server, ep.method, ep.path, {}, ep.body || null);
      assert(res.status === 401, `Unauthenticated ${ep.method} ${ep.path} returns HTTP 401`);
    }

    // Tampered token test
    const tamperedRes = await makeRequest(server, 'GET', '/api/auth/me', { 'Authorization': 'Bearer bad.token.here' });
    assert(tamperedRes.status === 401, 'Forged token rejected with HTTP 401');

    // =========================================================================
    // SCENARIO 9: Multi-User Data Isolation
    // =========================================================================
    console.log('\n--- TEST 9: Multi-User Isolation (User A vs User B) ---');
    // Register User B
    const userBEmail = 'sarah.learner@authtest.com';
    const userBPassword = 'SarahPassword123!';
    const regUserBRes = await makeRequest(server, 'POST', '/api/auth/signup', {}, {
      name: 'Sarah Learner',
      email: userBEmail,
      password: userBPassword,
      confirmPassword: userBPassword
    });
    assert(regUserBRes.status === 201, 'User B registered successfully');
    const userBToken = regUserBRes.body.token;

    // Create distinct practice sessions for User A and User B
    const sessionAId = 'session_userA_' + Date.now();
    await makeRequest(server, 'POST', '/api/sessions', { 'Authorization': `Bearer ${userAToken}` }, {
      sessionId: sessionAId,
      startTime: new Date().toISOString(),
      durationSeconds: 900,
      completed: true,
      overallScore: 88,
      grammarScore: 85,
      vocabularyScore: 90,
      fluencyScore: 88,
      communicationScore: 89,
      vocabularyLearned: [
        { word: 'Eloquent', meaning: 'Fluent or persuasive in speaking', context: 'She gave an eloquent presentation' }
      ],
      mistakes: [
        { original: 'He don\'t know', correction: 'He doesn\'t know', explanation: 'Subject-verb agreement' }
      ]
    });

    const sessionBId = 'session_userB_' + Date.now();
    await makeRequest(server, 'POST', '/api/sessions', { 'Authorization': `Bearer ${userBToken}` }, {
      sessionId: sessionBId,
      startTime: new Date().toISOString(),
      durationSeconds: 1200,
      completed: true,
      overallScore: 94,
      grammarScore: 92,
      vocabularyScore: 96,
      fluencyScore: 94,
      communicationScore: 94,
      vocabularyLearned: [
        { word: 'Articulate', meaning: 'Able to express thoughts clearly', context: 'An articulate speaker' }
      ],
      mistakes: [
        { original: 'They was here', correction: 'They were here', explanation: 'Subject-verb agreement' }
      ]
    });

    // Check sessions isolation
    const sessionsARes = await makeRequest(server, 'GET', '/api/sessions', { 'Authorization': `Bearer ${userAToken}` });
    const userASessions = sessionsARes.body.sessions || [];
    assert(userASessions.some(s => s.sessionId === sessionAId), 'User A can see User A session');
    assert(!userASessions.some(s => s.sessionId === sessionBId), 'User A CANNOT see User B session');

    const sessionsBRes = await makeRequest(server, 'GET', '/api/sessions', { 'Authorization': `Bearer ${userBToken}` });
    const userBSessions = sessionsBRes.body.sessions || [];
    assert(userBSessions.some(s => s.sessionId === sessionBId), 'User B can see User B session');
    assert(!userBSessions.some(s => s.sessionId === sessionAId), 'User B CANNOT see User A session');

    // Check vocabulary isolation
    const vocabARes = await makeRequest(server, 'GET', '/api/vocabulary', { 'Authorization': `Bearer ${userAToken}` });
    const userAVocab = vocabARes.body.vocabulary || [];
    assert(userAVocab.some(v => v.word.toLowerCase() === 'eloquent'), 'User A has vocabulary word "Eloquent"');
    assert(!userAVocab.some(v => v.word.toLowerCase() === 'articulate'), 'User A CANNOT see User B vocabulary "Articulate"');

    const vocabBRes = await makeRequest(server, 'GET', '/api/vocabulary', { 'Authorization': `Bearer ${userBToken}` });
    const userBVocab = vocabBRes.body.vocabulary || [];
    assert(userBVocab.some(v => v.word.toLowerCase() === 'articulate'), 'User B has vocabulary word "Articulate"');
    assert(!userBVocab.some(v => v.word.toLowerCase() === 'eloquent'), 'User B CANNOT see User A vocabulary "Eloquent"');

    // Check profile stats isolation
    const profileARes = await makeRequest(server, 'GET', '/api/profile', { 'Authorization': `Bearer ${userAToken}` });
    assert(profileARes.body.profile.name === 'Alex Learner', 'User A profile returns Alex Learner');
    assert(profileARes.body.profile.totalSpeakingMinutes === 15, 'User A speaking duration is 15 minutes');

    const profileBRes = await makeRequest(server, 'GET', '/api/profile', { 'Authorization': `Bearer ${userBToken}` });
    assert(profileBRes.body.profile.name === 'Sarah Learner', 'User B profile returns Sarah Learner');
    assert(profileBRes.body.profile.totalSpeakingMinutes === 20, 'User B speaking duration is 20 minutes');

    // =========================================================================
    // SCENARIO 10: Page Refresh & Persistent Authentication
    // =========================================================================
    console.log('\n--- TEST 10: Page Refresh & Token Persistence ---');
    const refreshMeRes = await makeRequest(server, 'GET', '/api/auth/me', { 'Authorization': `Bearer ${userAToken}` });
    assert(refreshMeRes.status === 200, 'Page refresh validates token via GET /api/auth/me');
    assert(refreshMeRes.body.user.name === 'Alex Learner', 'User stays authenticated and recognized');

    const refreshDailyRes = await makeRequest(server, 'GET', '/api/progress/daily', { 'Authorization': `Bearer ${userAToken}` });
    assert(refreshDailyRes.status === 200, 'Progress graphs refresh and load authenticated data immediately');

    console.log('\n=================================================================');
    console.log('✅ ALL 10 AUTHENTICATION & ACCESS SCENARIOS PASSED SUCCESSFULLY!');
    console.log('=================================================================');

  } finally {
    server.close();
    await mongoose.disconnect();
    if (mongodProcess) {
      mongodProcess.kill();
    }
  }
}

if (require.main === module) {
  runAuthAccessTests().catch(err => {
    console.error('Test Suite Failed:', err);
    process.exit(1);
  });
}

module.exports = { runAuthAccessTests };
