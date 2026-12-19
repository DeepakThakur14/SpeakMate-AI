'use strict';
const path = require('path');
const http = require('http');
const mongoose = require('mongoose');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { app, User, Session, Vocabulary } = require('../server');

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
        try { json = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: json !== null ? json : data });
      });
    });
    req.on('error', reject);
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
  console.log('  ✓', msg);
}

async function runOllamaVerification() {
  console.log('=================================================================');
  console.log('SPEAKMATE OLLAMA & ANALYTICS VERIFICATION SUITE (10 TURNS + LATENCY)');
  console.log('=================================================================\n');

  const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/speakmate';
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 5000 });

  const testEmail = 'ollama.verify@testmail.com';
  const prevUser = await User.findOne({ email: testEmail });
  if (prevUser) {
    await Session.deleteMany({ userId: prevUser._id });
    await Vocabulary.deleteMany({ userId: prevUser._id });
    await User.deleteOne({ _id: prevUser._id });
  }

  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));

  try {
    const reg = await makeRequest(server, 'POST', '/api/auth/register', {}, {
      name: 'Rohan Test',
      email: testEmail,
      password: 'Password123!',
      confirmPassword: 'Password123!'
    });
    assert(reg.status === 201 && reg.body.token, 'Test user registered');
    const token = reg.body.token;
    const authHdr = { Authorization: `Bearer ${token}` };

    // Warm check of Ollama ps
    const psBefore = await fetch('http://127.0.0.1:11434/api/ps').then(r => r.json()).catch(() => ({ models: [] }));
    console.log('Ollama models loaded before test:', (psBefore.models || []).map(m => `${m.name} (${Math.round((m.size || 0) / 1048576)}MB)`));

    // =========================================================================
    // CHECK 1 & 2 & 10: 10 Consecutive Turns + Earlier Context Recall + Latency
    // =========================================================================
    console.log('\n--- CHECK 1, 2 & 10: 10 Consecutive Ollama Turns & Memory Recall ---');
    const turns = [
      'Hi! My name is Rohan, I live in Jaipur, and I am preparing for a backend developer job interview next week.',
      'I mostly work with Node.js and Express, and I enjoy building APIs.',
      'In my free time, I love playing badminton with my friends.',
      'Sometimes I feel nervous when interviewers ask me to explain architecture quickly.',
      'Yesterday I go to the library and studied system design for two hours.',
      'What makes communication clear during technical interviews?',
      'Could you give me a quick example of explaining a difficult bug calmly?',
      'Before we finish, I also want to improve my vocabulary for describing teamwork.',
      'That makes sense. I will try to use those words when describing my project.',
      'Can you test your memory? What is my name, which city do I live in, and what sport do I enjoy in my free time?'
    ];

    const history = [];
    const latenciesMs = [];
    let turn5CorrectionReply = '';
    let turn10MemoryReply = '';

    for (let i = 0; i < turns.length; i++) {
      const msg = turns[i];
      const t0 = Date.now();
      const res = await makeRequest(server, 'POST', '/api/chat', authHdr, {
        message: msg,
        history,
        mode: 'job'
      });
      const elapsed = Date.now() - t0;
      latenciesMs.push(elapsed);

      assert(res.status === 200 && res.body.success, `Turn ${i + 1}/10 returned HTTP 200 (${elapsed}ms)`);
      assert(res.body.provider === 'ollama', `Turn ${i + 1}/10 handled by Ollama (${res.body.model})`);
      assert(typeof res.body.reply === 'string' && res.body.reply.length > 5, `Turn ${i + 1}/10 non-empty reply`);

      if (i === 4) turn5CorrectionReply = res.body.reply;
      if (i === 9) turn10MemoryReply = res.body.reply;

      console.log(`  Turn ${i + 1} (${elapsed}ms): User="${msg.slice(0, 60)}..."`);
      console.log(`           AI="${res.body.reply.replace(/\s+/g, ' ').slice(0, 160)}..."`);

      history.push({ role: 'user', content: msg });
      history.push({ role: 'assistant', content: res.body.reply });
    }

    const memLower = turn10MemoryReply.toLowerCase();
    console.log('\nTurn 10 Memory Reply Full:\n', turn10MemoryReply);
    const rememberedCount = ['rohan', 'jaipur', 'badminton'].filter(k => memLower.includes(k)).length;
    assert(rememberedCount >= 2, `AI recalled earlier conversation facts (${rememberedCount}/3 key details recalled: Rohan/Jaipur/badminton)`);

    // Check Ollama loaded RAM via /api/ps after warm run
    const psAfter = await fetch('http://127.0.0.1:11434/api/ps').then(r => r.json()).catch(() => ({ models: [] }));
    const loadedInfo = (psAfter.models || []).map(m => ({
      name: m.name,
      sizeMB: Math.round((m.size || 0) / 1048576),
      vramMB: Math.round((m.size_vram || 0) / 1048576)
    }));
    console.log('\nOllama /api/ps after 10 turns:', JSON.stringify(loadedInfo));

    const minLat = Math.min(...latenciesMs);
    const maxLat = Math.max(...latenciesMs);
    const avgLat = Math.round(latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length);
    console.log(`Ollama Chat Latency (10 turns): min=${minLat}ms, avg=${avgLat}ms, max=${maxLat}ms`);

    // =========================================================================
    // CHECK 3 & 4: Grammar Correction & Transcript-Based Scoring Comparison
    // =========================================================================
    console.log('\n--- CHECK 3 & 4: Grammar Correction & Transcript-Based Grammar Score ---');
    const errorChat = await makeRequest(server, 'POST', '/api/chat', authHdr, {
      message: "Yesterday I go to office and meeted my manager. I am agree that he don't like late peoples.",
      history: [],
      mode: 'daily'
    });
    assert(errorChat.status === 200 && errorChat.body.provider === 'ollama', 'Grammar error turn answered by Ollama');
    console.log('Ollama grammar-error turn reply:\n', errorChat.body.reply);

    const brokenTranscript = "Yesterday I go to office and meeted my manager. I am agree that he don't like late peoples. More better informations was shared.";
    const cleanTranscript = "Yesterday I went to the office and met my manager. I completely agree that punctuality is crucial for collaborative teams. Consequently, we implemented a comprehensive strategy to enhance daily communication.";

    const brokenAnalysis = await makeRequest(server, 'POST', '/api/analyze', authHdr, {
      transcript: brokenTranscript,
      durationSeconds: 60,
      speakingSeconds: 40,
      avgConfidence: null,
      mode: 'daily'
    });
    const cleanAnalysis = await makeRequest(server, 'POST', '/api/analyze', authHdr, {
      transcript: cleanTranscript,
      durationSeconds: 60,
      speakingSeconds: 45,
      avgConfidence: null,
      mode: 'daily'
    });

    assert(brokenAnalysis.status === 200 && cleanAnalysis.status === 200, 'Both transcripts analyzed via POST /api/analyze');
    console.log('Broken transcript scores:', {
      grammar: brokenAnalysis.body.analysis.grammarScore,
      overall: brokenAnalysis.body.analysis.overallScore,
      mistakes: brokenAnalysis.body.analysis.mistakes.length,
      pronunciationScore: brokenAnalysis.body.analysis.pronunciationScore
    });
    console.log('Clean transcript scores:', {
      grammar: cleanAnalysis.body.analysis.grammarScore,
      overall: cleanAnalysis.body.analysis.overallScore,
      mistakes: cleanAnalysis.body.analysis.mistakes.length,
      pronunciationScore: cleanAnalysis.body.analysis.pronunciationScore
    });

    assert(brokenAnalysis.body.analysis.mistakes.length >= 3, 'Broken transcript detected >= 3 specific grammar mistakes');
    assert(brokenAnalysis.body.analysis.pronunciationScore === null, 'Pronunciation remains null without real audio confidence');
    assert(cleanAnalysis.body.analysis.grammarScore > brokenAnalysis.body.analysis.grammarScore,
      `Clean transcript grammar score (${cleanAnalysis.body.analysis.grammarScore}) > broken transcript grammar score (${brokenAnalysis.body.analysis.grammarScore})`);

    // =========================================================================
    // CHECK 7 (Backend) & CHECK 9: Yesterday vs Today Performance Comparison
    // =========================================================================
    console.log('\n--- CHECK 7 & 9: 5-Min Today Session vs Yesterday Real Session ---');
    const now = new Date();
    const yesterdayStart = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const yesterdayEnd = new Date(yesterdayStart.getTime() + 300 * 1000);

    const saveYesterday = await makeRequest(server, 'POST', '/api/practice', authHdr, {
      sessionId: `yesterday_${Date.now()}`,
      startTime: yesterdayStart.toISOString(),
      endTime: yesterdayEnd.toISOString(),
      durationSeconds: 300,
      completed: true,
      mode: 'daily',
      grammarScore: brokenAnalysis.body.analysis.grammarScore,
      vocabularyScore: brokenAnalysis.body.analysis.vocabularyScore,
      fluencyScore: brokenAnalysis.body.analysis.fluencyScore,
      communicationScore: brokenAnalysis.body.analysis.communicationScore,
      sentenceFormationScore: brokenAnalysis.body.analysis.sentenceFormationScore,
      overallScore: brokenAnalysis.body.analysis.overallScore,
      mistakes: brokenAnalysis.body.analysis.mistakes,
      transcript: [brokenTranscript]
    });
    assert(saveYesterday.status === 201, 'Yesterday session (5 min / 300s) persisted in MongoDB');

    const todayStart = new Date(now.getTime() - 300 * 1000);
    const saveToday = await makeRequest(server, 'POST', '/api/practice', authHdr, {
      sessionId: `today_5min_${Date.now()}`,
      startTime: todayStart.toISOString(),
      endTime: now.toISOString(),
      durationSeconds: 300,
      completed: true,
      mode: 'job',
      grammarScore: cleanAnalysis.body.analysis.grammarScore,
      vocabularyScore: cleanAnalysis.body.analysis.vocabularyScore,
      fluencyScore: cleanAnalysis.body.analysis.fluencyScore,
      communicationScore: cleanAnalysis.body.analysis.communicationScore,
      sentenceFormationScore: cleanAnalysis.body.analysis.sentenceFormationScore,
      overallScore: cleanAnalysis.body.analysis.overallScore,
      mistakes: cleanAnalysis.body.analysis.mistakes,
      vocabularyLearned: cleanAnalysis.body.analysis.vocabularyLearned,
      transcript: turns
    });
    assert(saveToday.status === 201, 'Today 5-min session (300s) persisted in MongoDB');

    const comp = await makeRequest(server, 'GET', '/api/progress/comparison?timezone=UTC', authHdr);
    assert(comp.status === 200 && comp.body.sufficientData === true, 'Comparison endpoint computed real day-over-day comparison');
    assert(comp.body.comparisonBasis === 'today_vs_yesterday', 'Comparison basis is today_vs_yesterday');
    assert(comp.body.today.score === cleanAnalysis.body.analysis.overallScore, 'Today score matches saved MongoDB session');
    assert(comp.body.yesterday.score === brokenAnalysis.body.analysis.overallScore, 'Yesterday score matches saved MongoDB session');
    assert(comp.body.improvementPercentage > 0, `Positive improvement calculated: +${comp.body.improvementPercentage}%`);
    console.log('Comparison Result:', JSON.stringify(comp.body));

    console.log('\n✅ ALL BACKEND OLLAMA & ANALYTICS VERIFICATION CHECKS PASSED!');
  } finally {
    server.close();
    await mongoose.disconnect();
  }
}

runOllamaVerification().catch(err => {
  console.error('❌ Verification Failed:', err);
  process.exit(1);
});
