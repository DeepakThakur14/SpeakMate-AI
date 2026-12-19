'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const mongoose = require('mongoose');
const { spawn } = require('child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { app, User, Session, analyticsService } = require('../server');

function makeRequest(server, method, path, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const port = server.address().port;
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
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

async function runAcceptanceTests() {
  console.log('=================================================================');
  console.log('STARTING SPEAKMATE REAL PROGRESS & ANALYTICS ACCEPTANCE SUITE');
  console.log('=================================================================');

  // 1. Ensure MongoDB connection
  const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/speakmate_acceptance_test';
  let mongodProcess = null;

  try {
    await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 3000 });
    console.log('Connected to MongoDB at', mongoUri);
  } catch (err) {
    console.log('Could not connect to external MongoDB, starting local mongod instance...');
    const mongodPath = 'C:\\Program Files\\MongoDB\\Server\\8.2\\bin\\mongod.exe';
    const dbDir = path.resolve(__dirname, '..', '..', 'DataBase');
    if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

    mongodProcess = spawn(mongodPath, ['--dbpath', dbDir, '--port', '27018', '--bind_ip', '127.0.0.1']);
    await new Promise(r => setTimeout(r, 2000));
    await mongoose.connect('mongodb://127.0.0.1:27018/speakmate_acceptance_test');
    console.log('Local mongod started and connected.');
  }

  // Clean test database
  await User.deleteMany({ email: /@test-analytics\.com$/ });
  await Session.deleteMany({});

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  const port = server.address().port;
  console.log('Test server running on port', port);

  try {
    // -----------------------------------------------------------------------
    // STEP 1: Register a new user (User 1)
    // -----------------------------------------------------------------------
    console.log('\n--- Step 1: Register User 1 ---');
    const u1Signup = await makeRequest(server, 'POST', '/api/auth/signup', {}, {
      name: 'Alice Learner',
      email: 'alice@test-analytics.com',
      password: 'password12345'
    });
    if (u1Signup.status !== 201 || !u1Signup.body.token) {
      throw new Error(`User 1 signup failed: ${JSON.stringify(u1Signup.body)}`);
    }
    const token1 = u1Signup.body.token;
    const user1Id = u1Signup.body.user.id;
    console.log('User 1 registered successfully. ID:', user1Id);

    // Verify empty state for brand new user (No fake data!)
    const initialDaily = await makeRequest(server, 'GET', '/api/progress/daily?range=7d', {
      Authorization: `Bearer ${token1}`
    });
    if (initialDaily.body.summary.daysWithPractice !== 0) {
      throw new Error('Initial daily progress should show 0 days with practice.');
    }
    if (initialDaily.body.summary.averageOverallScore !== null) {
      throw new Error('Initial average score should be null (not invented/fake).');
    }
    console.log('Verified brand new user has 0 practice days and NULL scores (No fake data!).');

    // -----------------------------------------------------------------------
    // STEP 2 & 3: Complete one 5-minute speaking session and save in MongoDB
    // -----------------------------------------------------------------------
    console.log('\n--- Step 2 & 3: Save first completed session ---');
    const now = new Date();
    const session1Start = new Date(now.getTime() - 300000); // 5 min ago
    const s1Id = 'sess_001_alice';

    const s1Payload = {
      sessionId: s1Id,
      startTime: session1Start.toISOString(),
      endTime: now.toISOString(),
      durationSeconds: 300,
      completed: true,
      grammarScore: 75,
      vocabularyScore: 80,
      fluencyScore: 70,
      communicationScore: 85,
      overallScore: 77,
      mistakes: [
        { original: 'I am agree', correction: 'I agree', explanation: "'Agree' is a verb." }
      ],
      vocabularyLearned: [
        { word: 'Significant', context: 'Used in sentence', meaning: 'Important and worthy of attention' }
      ],
      feedback: 'Good practice conversation.',
      responses: 5,
      transcript: ['Hello coach', 'I am agree with your point and find it significant']
    };

    const s1Save = await makeRequest(server, 'POST', '/api/sessions', {
      Authorization: `Bearer ${token1}`
    }, s1Payload);

    if (s1Save.status !== 201 || !s1Save.body.session) {
      throw new Error(`Failed to save session 1: ${JSON.stringify(s1Save.body)}`);
    }
    console.log('Session 1 saved in MongoDB. ID:', s1Save.body.session._id);

    // Verify record in MongoDB directly
    const s1Doc = await Session.findOne({ sessionId: s1Id, userId: user1Id });
    if (!s1Doc || s1Doc.overallScore !== 77 || s1Doc.durationSeconds !== 300) {
      throw new Error('MongoDB verification failed for session 1.');
    }
    console.log('Direct MongoDB verification passed for Session 1.');

    // -----------------------------------------------------------------------
    // STEP 4: Verify that the daily progress graph updates with real record
    // -----------------------------------------------------------------------
    console.log('\n--- Step 4: Verify daily progress graph update ---');
    const dailyAfterS1 = await makeRequest(server, 'GET', '/api/progress/daily?range=7d', {
      Authorization: `Bearer ${token1}`
    });
    const s1TodayEntry = dailyAfterS1.body.daily.find(d => d.hasPractice);
    if (!s1TodayEntry || s1TodayEntry.overallScore !== 77 || s1TodayEntry.durationMinutes !== 5) {
      throw new Error(`Daily progress graph not updated correctly after session 1: ${JSON.stringify(s1TodayEntry)}`);
    }
    console.log('Daily progress graph accurately shows today: score = 77, duration = 5 min.');

    // -----------------------------------------------------------------------
    // STEP 5 & 6: Complete second speaking session today & verify daily average recalculation
    // -----------------------------------------------------------------------
    console.log('\n--- Step 5 & 6: Save second session today & verify daily average recalculation ---');
    const s2Start = new Date(now.getTime() - 150000);
    const s2Id = 'sess_002_alice';

    const s2Payload = {
      sessionId: s2Id,
      startTime: s2Start.toISOString(),
      endTime: now.toISOString(),
      durationSeconds: 300,
      completed: true,
      grammarScore: 85,
      vocabularyScore: 90,
      fluencyScore: 80,
      communicationScore: 95,
      overallScore: 87, // Avg with 77 = (77 + 87) / 2 = 82
      mistakes: [
        { original: 'he don\'t know', correction: 'he doesn\'t know', explanation: "Third-person singular takes 'doesn't'." }
      ],
      vocabularyLearned: [
        { word: 'Articulate', meaning: 'Express ideas clearly' }
      ],
      responses: 6
    };

    const s2Save = await makeRequest(server, 'POST', '/api/sessions', {
      Authorization: `Bearer ${token1}`
    }, s2Payload);
    if (s2Save.status !== 201) throw new Error('Failed to save session 2');

    const dailyAfterS2 = await makeRequest(server, 'GET', '/api/progress/daily?range=7d', {
      Authorization: `Bearer ${token1}`
    });
    const s2TodayEntry = dailyAfterS2.body.daily.find(d => d.hasPractice);
    // Overall: (77 + 87) / 2 = 82
    // Grammar: (75 + 85) / 2 = 80
    // Vocab: (80 + 90) / 2 = 85
    // Fluency: (70 + 80) / 2 = 75
    // Duration: 300 + 300 = 600s = 10 min
    console.log('Recalculated Today Entry:', s2TodayEntry);
    if (s2TodayEntry.overallScore !== 82) {
      throw new Error(`Expected recalculated overall score 82, got ${s2TodayEntry.overallScore}`);
    }
    if (s2TodayEntry.grammarScore !== 80) {
      throw new Error(`Expected recalculated grammar score 80, got ${s2TodayEntry.grammarScore}`);
    }
    if (s2TodayEntry.vocabularyScore !== 85) {
      throw new Error(`Expected recalculated vocab score 85, got ${s2TodayEntry.vocabularyScore}`);
    }
    if (s2TodayEntry.fluencyScore !== 75) {
      throw new Error(`Expected recalculated fluency score 75, got ${s2TodayEntry.fluencyScore}`);
    }
    if (s2TodayEntry.durationMinutes !== 10) {
      throw new Error(`Expected duration 10 min, got ${s2TodayEntry.durationMinutes}`);
    }
    if (s2TodayEntry.completedSessions !== 2) {
      throw new Error(`Expected 2 completed sessions, got ${s2TodayEntry.completedSessions}`);
    }
    console.log('Recalculated daily averages VERIFIED successfully: overall = 82, grammar = 80, vocab = 85, fluency = 75, duration = 10 min.');

    // -----------------------------------------------------------------------
    // STEP 7 & 8: Simulate yesterday's session & test comparison
    // -----------------------------------------------------------------------
    console.log('\n--- Step 7 & 8: Verify yesterday progress & comparison calculation ---');
    const yesterday = new Date(now.getTime() - (24 * 60 * 60 * 1000));
    const sYesterdayId = 'sess_yesterday_alice';
    await Session.create({
      userId: user1Id,
      sessionId: sYesterdayId,
      sessionDate: new Date(Date.UTC(yesterday.getUTCFullYear(), yesterday.getUTCMonth(), yesterday.getUTCDate())),
      startTime: yesterday,
      endTime: new Date(yesterday.getTime() + 300000),
      durationSeconds: 300,
      completed: true,
      overallScore: 70,
      grammarScore: 70,
      vocabularyScore: 70,
      fluencyScore: 70,
      communicationScore: 70,
      minutes: 5,
      responses: 4
    });

    // Check comparison endpoint
    const comparisonRes = await makeRequest(server, 'GET', '/api/progress/comparison', {
      Authorization: `Bearer ${token1}`
    });
    console.log('Comparison API response:', comparisonRes.body);
    if (comparisonRes.body.today.score !== 82) {
      throw new Error(`Expected today's comparison score 82, got ${comparisonRes.body.today.score}`);
    }
    if (comparisonRes.body.yesterday.score !== 70) {
      throw new Error(`Expected yesterday's comparison score 70, got ${comparisonRes.body.yesterday.score}`);
    }
    // Improvement: ((82 - 70) / 70) * 100 = 17.14% -> 17.1%
    if (comparisonRes.body.improvementPercentage !== 17.1) {
      throw new Error(`Expected improvement +17.1%, got ${comparisonRes.body.improvementPercentage}%`);
    }
    console.log('Verified yesterday progress and genuine improvement percentage calculation: +17.1%!');

    // -----------------------------------------------------------------------
    // STEP 9: Test Learning Streak
    // -----------------------------------------------------------------------
    console.log('\n--- Step 9: Verify Streak Calculation ---');
    const streakRes = await makeRequest(server, 'GET', '/api/progress/streak', {
      Authorization: `Bearer ${token1}`
    });
    console.log('Streak API response:', streakRes.body);
    if (streakRes.body.currentStreak !== 2) {
      throw new Error(`Expected current streak 2 days, got ${streakRes.body.currentStreak}`);
    }
    if (streakRes.body.practicedToday !== true) {
      throw new Error('Expected practicedToday to be true');
    }
    console.log('Verified streak is 2 days (consecutive yesterday and today).');

    // -----------------------------------------------------------------------
    // STEP 10: Test Daily Learning Report
    // -----------------------------------------------------------------------
    console.log('\n--- Step 10: Verify Daily Learning Report ---');
    const reportRes = await makeRequest(server, 'GET', '/api/progress/report', {
      Authorization: `Bearer ${token1}`
    });
    console.log('Daily Report API response:', {
      speakingTime: reportRes.body.totalSpeakingTime,
      completed: reportRes.body.completedSessions,
      overall: reportRes.body.overallPerformanceScore,
      rating: reportRes.body.performanceRating,
      mistakesCount: reportRes.body.mostCommonGrammarMistakes.length,
      vocabCount: reportRes.body.newVocabularyLearned.length,
      recommendedTopic: reportRes.body.recommendedPracticeTopic
    });

    if (reportRes.body.completedSessions !== 2) {
      throw new Error(`Expected 2 completed sessions in report, got ${reportRes.body.completedSessions}`);
    }
    if (reportRes.body.overallPerformanceScore !== 82) {
      throw new Error(`Expected overall score 82 in report, got ${reportRes.body.overallPerformanceScore}`);
    }
    if (!reportRes.body.mostCommonGrammarMistakes.length) {
      throw new Error('Expected aggregated grammar mistakes in report');
    }
    if (!reportRes.body.recommendedPracticeTopic) {
      throw new Error('Expected recommended practice topic in report');
    }
    console.log('Verified Daily Learning Report has accurate session stats, mistakes, and recommendations.');

    // -----------------------------------------------------------------------
    // STEP 11: Interrupted Session Handling & Duplicate Prevention
    // -----------------------------------------------------------------------
    console.log('\n--- Step 11: Interrupted Session & Duplicate Prevention ---');
    const sInterrupted = await makeRequest(server, 'POST', '/api/sessions', {
      Authorization: `Bearer ${token1}`
    }, {
      sessionId: 'sess_interrupted_alice',
      startTime: now.toISOString(),
      endTime: new Date(now.getTime() + 90000).toISOString(),
      durationSeconds: 90,
      completed: false,
      overallScore: 20 // Should be ignored because completed is false!
    });
    if (sInterrupted.status !== 201) throw new Error('Failed to record interrupted session');

    // Verify daily averages STILL remain 82 (interrupted session must NOT skew score average)
    const dailyAfterInterrupted = await makeRequest(server, 'GET', '/api/progress/daily?range=7d', {
      Authorization: `Bearer ${token1}`
    });
    const todayStr = new Date().toISOString().slice(0, 10);
    const todayWithInterrupted = dailyAfterInterrupted.body.daily.find(d => d.date === todayStr);
    if (todayWithInterrupted.overallScore !== 82) {
      throw new Error(`Interrupted session skewed overall score! Expected 82, got ${todayWithInterrupted.overallScore}`);
    }
    // Duration should include the 90 seconds (600s + 90s = 690s = 11.5 min)
    if (todayWithInterrupted.durationMinutes !== 11.5) {
      throw new Error(`Interrupted duration not added correctly! Expected 11.5 min, got ${todayWithInterrupted.durationMinutes}`);
    }
    console.log('Verified interrupted sessions add to practice duration without affecting score averages.');

    // Test duplicate sessionId
    const sDuplicate = await makeRequest(server, 'POST', '/api/sessions', {
      Authorization: `Bearer ${token1}`
    }, {
      sessionId: s1Id, // Same sessionId as session 1
      durationSeconds: 300,
      completed: true
    });
    if (sDuplicate.body.duplicate !== true && sDuplicate.status !== 409) {
      throw new Error('Duplicate session was not prevented.');
    }
    console.log('Verified duplicate sessions are safely prevented.');

    // -----------------------------------------------------------------------
    // STEP 12: Data Isolation Testing with User 2
    // -----------------------------------------------------------------------
    console.log('\n--- Step 12: Data Isolation Testing with User 2 ---');
    const u2Signup = await makeRequest(server, 'POST', '/api/auth/signup', {}, {
      name: 'Bob Learner',
      email: 'bob@test-analytics.com',
      password: 'password12345'
    });
    const token2 = u2Signup.body.token;
    const user2Id = u2Signup.body.user.id;

    // User 2's daily progress should have ZERO practice
    const u2Daily = await makeRequest(server, 'GET', '/api/progress/daily?range=7d', {
      Authorization: `Bearer ${token2}`
    });
    if (u2Daily.body.summary.daysWithPractice !== 0 || u2Daily.body.summary.totalSpeakingSeconds !== 0) {
      throw new Error('Data breach: User 2 can see User 1 practice data!');
    }

    // User 2's streak should be 0
    const u2Streak = await makeRequest(server, 'GET', '/api/progress/streak', {
      Authorization: `Bearer ${token2}`
    });
    if (u2Streak.body.currentStreak !== 0) {
      throw new Error('Data breach: User 2 has non-zero streak!');
    }

    // User 2's comparison should state insufficient data
    const u2Comp = await makeRequest(server, 'GET', '/api/progress/comparison', {
      Authorization: `Bearer ${token2}`
    });
    if (u2Comp.body.sufficientData !== false) {
      throw new Error('User 2 should have insufficient data for comparison.');
    }
    console.log('Data isolation verified: User 2 has clean slate, 0 streak, no records.');

    // User 2 completes their own session with score 94
    await makeRequest(server, 'POST', '/api/sessions', {
      Authorization: `Bearer ${token2}`
    }, {
      sessionId: 'sess_bob_01',
      startTime: now.toISOString(),
      durationSeconds: 300,
      completed: true,
      overallScore: 94,
      grammarScore: 92,
      vocabularyScore: 96,
      fluencyScore: 94,
      communicationScore: 94
    });

    const u2DailyAfter = await makeRequest(server, 'GET', '/api/progress/daily?range=7d', {
      Authorization: `Bearer ${token2}`
    });
    const u2Entry = u2DailyAfter.body.daily.find(d => d.hasPractice);
    if (u2Entry.overallScore !== 94) {
      throw new Error(`Expected User 2 score 94, got ${u2Entry.overallScore}`);
    }

    // Verify User 1 data has NOT changed
    const u1DailyCheck = await makeRequest(server, 'GET', '/api/progress/daily?range=7d', {
      Authorization: `Bearer ${token1}`
    });
    const u1Entry = u1DailyCheck.body.daily.find(d => d.date === todayStr);
    if (u1Entry.overallScore !== 82) {
      throw new Error(`User 1 score was corrupted by User 2! Expected 82, got ${u1Entry.overallScore}`);
    }
    console.log('Complete multi-user isolation confirmed! User 1 = 82, User 2 = 94.');

    // -----------------------------------------------------------------------
    // STEP 13: Activity Calendar & Date Filters (30d, 90d, 180d, custom)
    // -----------------------------------------------------------------------
    console.log('\n--- Step 13: Activity Calendar & Date Filters ---');
    const activityRes = await makeRequest(server, 'GET', '/api/progress/activity', {
      Authorization: `Bearer ${token1}`
    });
    if (!activityRes.body.days || activityRes.body.days.length !== 365) {
      throw new Error(`Expected 365 days in activity calendar, got ${activityRes.body.days?.length}`);
    }
    const activeDays = activityRes.body.days.filter(d => d.intensity > 0);
    if (activeDays.length !== 2) {
      throw new Error(`Expected 2 active days in calendar for User 1, got ${activeDays.length}`);
    }
    console.log('Verified 365-day GitHub-style activity calendar with real intensity levels.');

    // Test Weekly & Monthly endpoints
    const weeklyRes = await makeRequest(server, 'GET', '/api/progress/weekly', {
      Authorization: `Bearer ${token1}`
    });
    if (!weeklyRes.body.weeks.length) throw new Error('Weekly aggregation failed');

    const monthlyRes = await makeRequest(server, 'GET', '/api/progress/monthly', {
      Authorization: `Bearer ${token1}`
    });
    if (!monthlyRes.body.months.length) throw new Error('Monthly aggregation failed');
    console.log('Weekly and Monthly progress endpoints verified.');

    console.log('\n=================================================================');
    console.log('ALL ACCEPTANCE TESTS PASSED SUCCESSFULLY! (13/13)');
    console.log('=================================================================');
  } finally {
    server.close();
    await mongoose.disconnect();
    if (mongodProcess) {
      mongodProcess.kill();
    }
  }
}

runAcceptanceTests().then(() => {
  process.exit(0);
}).catch(err => {
  console.error('\nACCEPTANCE TEST FAILED:', err);
  process.exit(1);
});
