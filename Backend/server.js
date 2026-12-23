'use strict';
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const multer = require('multer');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const AnalyticsService = require('./services/analytics');
const createProgressRouter = require('./routes/progress');
const { analyzeTranscript } = require('./services/analyzer');
const {
  isProductionEnv,
  scrubSensitiveStrings,
  isAuthError,
  isQuotaError,
  isConfigOrAvailabilityError,
  getAiProviderConfig,
  generateChatCompletion,
  setOpenAiQuotaCooldown
} = require('./services/aiProvider');
const {
  prepareMessagesForModel,
  generateContextualFallbackReply
} = require('./services/conversationContext');

const app = express();
app.set('trust proxy', 1);
const isProd = isProductionEnv();
const PORT = process.env.PORT ? Number.parseInt(process.env.PORT, 10) : 3000;
const HOST = '0.0.0.0';
const frontendPath = path.join(__dirname, '..', 'Frontend');

function parseAllowedOrigins() {
  const raw = [
    process.env.CLIENT_ORIGIN || '',
    process.env.ALLOWED_ORIGINS || '',
    process.env.RENDER_EXTERNAL_URL || ''
  ]
    .join(',')
    .split(',')
    .map(o => o.trim().replace(/\/$/, ''))
    .filter(Boolean);

  if (!isProductionEnv()) {
    raw.push(
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      `http://localhost:${PORT}`,
      `http://127.0.0.1:${PORT}`
    );
  }
  return new Set(raw);
}

const allowedOrigins = parseAllowedOrigins();
const corsOptions = {
  origin(origin, callback) {
    // Allow non-browser requests (health checks, server-to-server, curl)
    if (!origin) return callback(null, true);
    const normalized = String(origin).trim().replace(/\/$/, '');
    if (allowedOrigins.has(normalized)) return callback(null, true);
    if (!isProductionEnv() && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(normalized)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Timezone']
};

// Lightweight cookie parsing middleware
function cookieParser(req, _res, next) {
  req.cookies = {};
  const header = req.headers.cookie;
  if (header) {
    header.split(';').forEach(c => {
      const idx = c.indexOf('=');
      if (idx !== -1) {
        const key = c.slice(0, idx).trim();
        const val = c.slice(idx + 1).trim();
        try {
          req.cookies[key] = decodeURIComponent(val);
        } catch (_) {
          req.cookies[key] = val;
        }
      }
    });
  }
  next();
}

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' }
}));
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(cookieParser);
app.use(express.json({ limit: '64kb' }));
app.use(express.urlencoded({ extended: true, limit: '64kb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 }, // 12MB audio
  fileFilter: (_req, file, cb) => {
    const ok = /^(audio\/|video\/webm|application\/octet-stream)/.test(file.mimetype || '');
    cb(ok ? null : new Error('Only audio uploads are allowed.'), ok);
  }
});

// Rate limiters
app.use('/api', rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: 'draft-7', legacyHeaders: false }));
app.use('/api/auth', rateLimit({ windowMs: 15 * 60 * 1000, limit: 50, standardHeaders: 'draft-7', legacyHeaders: false }));

// Schemas & Models
const userSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 60 },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  passwordHash: { type: String, required: true },
  resetPasswordTokenHash: { type: String, default: null },
  resetPasswordExpires: { type: Date, default: null }
}, { timestamps: true });

const mistakeItemSchema = new mongoose.Schema({
  original: { type: String, default: '' },
  correction: { type: String, default: '' },
  explanation: { type: String, default: '' },
  mistakeType: { type: String, default: 'grammar' }
}, { _id: false });

const vocabItemSchema = new mongoose.Schema({
  word: { type: String, default: '' },
  context: { type: String, default: '' },
  meaning: { type: String, default: '' }
}, { _id: false });

const sessionSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  sessionId: { type: String, required: true, unique: true, index: true },
  sessionDate: { type: Date, required: true, index: true }, // UTC calendar date
  startTime: { type: Date, required: true, index: true },
  endTime: { type: Date, required: true },
  durationSeconds: { type: Number, required: true, min: 0, default: 0 },
  completed: { type: Boolean, required: true, default: false, index: true },
  mode: { type: String, default: 'free', trim: true },
  plannedDurationMinutes: { type: Number, default: null },

  // Score metrics (0 - 100). Only completed sessions count towards averages.
  grammarScore: { type: Number, min: [0, 'Score cannot be negative'], max: [100, 'Score cannot exceed 100'], default: null },
  vocabularyScore: { type: Number, min: [0, 'Score cannot be negative'], max: [100, 'Score cannot exceed 100'], default: null },
  fluencyScore: { type: Number, min: [0, 'Score cannot be negative'], max: [100, 'Score cannot exceed 100'], default: null },
  communicationScore: { type: Number, min: [0, 'Score cannot be negative'], max: [100, 'Score cannot exceed 100'], default: null },
  pronunciationScore: { type: Number, min: [0, 'Score cannot be negative'], max: [100, 'Score cannot exceed 100'], default: null },
  sentenceFormationScore: { type: Number, min: [0, 'Score cannot be negative'], max: [100, 'Score cannot exceed 100'], default: null },
  speakingSpeedWpm: { type: Number, min: 0, default: null },
  overallScore: { type: Number, min: [0, 'Score cannot be negative'], max: [100, 'Score cannot exceed 100'], default: null },

  mistakes: { type: [mistakeItemSchema], default: [] },
  vocabularyLearned: { type: [vocabItemSchema], default: [] },
  feedback: { type: String, maxlength: 4000, default: '' },

  // Compatibility fields
  minutes: { type: Number, min: 0, default: 0 },
  responses: { type: Number, min: 0, default: 0 },
  transcript: { type: [String], default: [] }
}, { timestamps: true });

sessionSchema.index({ userId: 1, sessionId: 1 }, { unique: true });
sessionSchema.index({ userId: 1, startTime: -1 });

// Dedicated Vocabulary Model
const vocabularySchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  word: { type: String, required: true, trim: true, maxlength: 100 },
  meaning: { type: String, default: '', trim: true, maxlength: 500 },
  context: { type: String, default: '', trim: true, maxlength: 1000 },
  practiceCount: { type: Number, default: 1, min: 1 },
  difficulty: { type: String, default: 'Medium', enum: ['Easy', 'Medium', 'Hard'] },
  lastPracticed: { type: Date, default: Date.now },
  firstPracticed: { type: Date, default: Date.now }
}, { timestamps: true });

vocabularySchema.index({ userId: 1, word: 1 }, { unique: true });

const User = mongoose.model('User', userSchema);
const Session = mongoose.model('Session', sessionSchema);
const PracticeSession = Session; // Alias as requested in Architecture
const Vocabulary = mongoose.model('Vocabulary', vocabularySchema);

const analyticsService = new AnalyticsService(Session);

// Track logged-out tokens until natural expiration so logout invalidates sessions server-side
const revokedTokens = new Map();
function revokeToken(token) {
  if (!token) return;
  try {
    const decoded = jwt.decode(token);
    const expMs = decoded && decoded.exp ? decoded.exp * 1000 : Date.now() + 7 * 24 * 60 * 60 * 1000;
    revokedTokens.set(token, expMs);
  } catch (_) {
    revokedTokens.set(token, Date.now() + 7 * 24 * 60 * 60 * 1000);
  }
  const now = Date.now();
  if (revokedTokens.size > 500) {
    for (const [k, exp] of revokedTokens.entries()) {
      if (exp <= now) revokedTokens.delete(k);
    }
  }
}
function isTokenRevoked(token) {
  if (!token || !revokedTokens.has(token)) return false;
  if (revokedTokens.get(token) <= Date.now()) {
    revokedTokens.delete(token);
    return false;
  }
  return true;
}

function tokenFor(user) {
  return jwt.sign({ sub: user.id }, process.env.JWT_SECRET, { expiresIn: '7d' });
}

function extractToken(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  if (req.cookies && req.cookies.token) return req.cookies.token;
  if (req.cookies && req.cookies.speakmate_token) return req.cookies.speakmate_token;
  if (req.cookies && req.cookies.speakmate_token_v2) return req.cookies.speakmate_token_v2;
  return '';
}

function getAuthCookieOptions() {
  const isProd = isProductionEnv();
  return {
    path: '/',
    httpOnly: true,
    sameSite: isProd ? 'none' : 'lax',
    secure: isProd
  };
}

function setAuthCookie(res, token) {
  res.cookie('token', token, {
    ...getAuthCookieOptions(),
    maxAge: 7 * 24 * 60 * 60 * 1000
  });
}

function clearAuthCookies(res) {
  const opts = getAuthCookieOptions();
  res.clearCookie('token', opts);
  res.clearCookie('speakmate_token', opts);
  res.clearCookie('speakmate_token_v2', opts);
}

function auth(req, res, next) {
  const token = extractToken(req);
  if (!token || isTokenRevoked(token)) {
    return res.status(401).json({ success: false, message: 'Authentication required. Please log in.' });
  }
  try {
    req.userId = jwt.verify(token, process.env.JWT_SECRET).sub;
    next();
  } catch (_) {
    return res.status(401).json({ success: false, message: 'Your session expired. Please log in again.' });
  }
}

function protectPage(req, res, next) {
  const token = extractToken(req);
  if (!token || isTokenRevoked(token)) {
    clearAuthCookies(res);
    return res.redirect('/login.html?redirect=' + encodeURIComponent(req.originalUrl));
  }
  try {
    req.userId = jwt.verify(token, process.env.JWT_SECRET).sub;
    next();
  } catch (_) {
    clearAuthCookies(res);
    return res.redirect('/login.html?redirect=' + encodeURIComponent(req.originalUrl) + '&expired=true');
  }
}

function requireDatabase(req, res, next) {
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      success: false,
      message: 'Database is not connected. Configure MONGODB_URI and restart the server.'
    });
  }
  next();
}

function getDatabaseStatus() {
  switch (mongoose.connection.readyState) {
    case 1: return 'connected';
    case 2: return 'connecting';
    case 3: return 'disconnecting';
    default: return 'disconnected';
  }
}

function buildHealthPayload() {
  const aiCfg = getAiProviderConfig();
  return {
    success: true,
    status: 'ok',
    message: 'SpeakMate-AI backend is running',
    database: getDatabaseStatus(),
    environment: isProductionEnv() ? 'production' : 'development',
    aiProvider: aiCfg.provider,
    aiConfigured: aiCfg.isConfigured,
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString()
  };
}

function healthHandler(_req, res) {
  res.status(200).json(buildHealthPayload());
}

// Health check endpoints (root /health for Render/platform probes and /api/health for API clients)
app.get('/health', healthHandler);

// =========================================================================
// API ENDPOINTS
// =========================================================================

// Health check endpoint
app.get('/api/health', healthHandler);

// Authentication routes
async function registerHandler(req, res) {
  try {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const confirmPassword = req.body.confirmPassword !== undefined ? String(req.body.confirmPassword || '') : null;

    if (name.length < 2 || name.length > 60) {
      return res.status(400).json({ success: false, message: 'Name must be 2–60 characters.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: 'Enter a valid email address.' });
    }
    if (password.length < 8 || password.length > 72) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters.' });
    }
    if (confirmPassword !== null && confirmPassword !== password) {
      return res.status(400).json({ success: false, message: 'Passwords do not match.' });
    }
    if (await User.exists({ email })) {
      return res.status(409).json({ success: false, message: 'An account with this email already exists.' });
    }

    const user = await User.create({ name, email, passwordHash: await bcrypt.hash(password, 12) });
    const token = tokenFor(user);
    setAuthCookie(res, token);

    res.status(201).json({
      success: true,
      token,
      user: { id: user.id, name: user.name, email: user.email }
    });
  } catch (e) {
    console.error('Registration error:', e);
    res.status(500).json({ success: false, message: 'Could not create account: ' + e.message });
  }
}

app.post('/api/auth/register', requireDatabase, registerHandler);
app.post('/api/auth/signup', requireDatabase, registerHandler);

app.post('/api/auth/login', requireDatabase, async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const user = await User.findOne({ email });
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      return res.status(401).json({ success: false, message: 'Incorrect email or password.' });
    }

    const token = tokenFor(user);
    setAuthCookie(res, token);

    res.json({
      success: true,
      token,
      user: { id: user.id, name: user.name, email: user.email }
    });
  } catch (e) {
    console.error('Login error:', e);
    res.status(500).json({ success: false, message: 'Could not log in.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  const tok = extractToken(req);
  if (tok) revokeToken(tok);
  clearAuthCookies(res);
  res.json({ success: true, message: 'Logged out successfully.' });
});

app.get('/api/auth/me', auth, requireDatabase, async (req, res) => {
  const user = await User.findById(req.userId).select('name email createdAt');
  if (!user) return res.status(404).json({ success: false, message: 'Account not found.' });
  res.json({ success: true, user: { id: user.id, name: user.name, email: user.email, createdAt: user.createdAt } });
});

// Forgot password - generates a real reset token (stored hashed) and returns a reset link for local/dev use.
// In production, send this link via email provider; we never expose whether the email exists beyond a generic message.
app.post('/api/auth/forgot-password', requireDatabase, async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: 'Enter a valid email address.' });
    }
    const user = await User.findOne({ email });
    // Always respond generically to avoid account enumeration
    const generic = { success: true, message: 'If an account exists for this email, password reset instructions are available below.' };
    if (!user) return res.json(generic);

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    user.resetPasswordTokenHash = tokenHash;
    user.resetPasswordExpires = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes
    await user.save();

    const base = String(process.env.CLIENT_ORIGIN || '').split(',')[0].trim().replace(/\/$/, '');
    const resetLink = `${base}/reset-password.html?token=${rawToken}&email=${encodeURIComponent(email)}`;
    // For local/dev (no email provider configured) we return the link so the feature is actually usable.
    return res.json({ ...generic, resetLink, expiresInMinutes: 30, devNote: 'Email delivery is not configured. Use this reset link to set a new password.' });
  } catch (e) {
    console.error('Forgot password error:', e);
    res.status(500).json({ success: false, message: 'Could not process password reset request.' });
  }
});

app.post('/api/auth/reset-password', requireDatabase, async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const token = String(req.body.token || '').trim();
    const password = String(req.body.password || '');
    if (!token || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: 'Invalid reset request.' });
    }
    if (password.length < 8 || password.length > 72) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters.' });
    }
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const user = await User.findOne({ email, resetPasswordTokenHash: tokenHash, resetPasswordExpires: { $gt: new Date() } });
    if (!user) return res.status(400).json({ success: false, message: 'This reset link is invalid or has expired.' });
    user.passwordHash = await bcrypt.hash(password, 12);
    user.resetPasswordTokenHash = null;
    user.resetPasswordExpires = null;
    await user.save();
    res.json({ success: true, message: 'Password updated successfully. You can now log in.' });
  } catch (e) {
    console.error('Reset password error:', e);
    res.status(500).json({ success: false, message: 'Could not reset password.' });
  }
});

// Profile endpoints
async function updateProfileHandler(req, res) {
  const name = String(req.body.name || '').trim();
  if (name.length < 2 || name.length > 60) {
    return res.status(400).json({ success: false, message: 'Name must be 2–60 characters.' });
  }
  const user = await User.findByIdAndUpdate(req.userId, { name }, { new: true }).select('name email createdAt');
  if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
  res.json({ success: true, user: { id: user.id, name: user.name, email: user.email, createdAt: user.createdAt } });
}

app.put('/api/auth/profile', auth, requireDatabase, updateProfileHandler);
app.put('/api/profile', auth, requireDatabase, updateProfileHandler);

app.get('/api/profile', auth, requireDatabase, async (req, res) => {
  try {
    const user = await User.findById(req.userId).select('name email createdAt');
    if (!user) return res.status(404).json({ success: false, message: 'Account not found.' });

    const sessions = await Session.find({ userId: req.userId }).lean();
    const totalSessions = sessions.length;
    const completedSessions = sessions.filter(s => s.completed).length;
    const totalSeconds = sessions.reduce((sum, s) => sum + (s.durationSeconds || (s.minutes * 60) || 0), 0);
    const totalMinutes = Math.round((totalSeconds / 60) * 10) / 10;

    const streakData = await analyticsService.getStreak(req.userId, { timezone: req.query.timezone || 'UTC' });

    const completedWithScore = sessions.filter(s => s.completed && s.overallScore != null);
    const avgScore = completedWithScore.length > 0
      ? Math.round((completedWithScore.reduce((sum, s) => sum + s.overallScore, 0) / completedWithScore.length) * 10) / 10
      : null;

    res.json({
      success: true,
      profile: {
        id: user.id,
        name: user.name,
        email: user.email,
        memberSince: user.createdAt,
        totalSessions,
        completedSessions,
        totalSpeakingSeconds: totalSeconds,
        totalSpeakingMinutes: totalMinutes,
        currentStreak: streakData.currentStreak,
        longestStreak: streakData.longestStreak,
        averageOverallScore: avgScore
      }
    });
  } catch (e) {
    console.error('Profile fetch error:', e);
    res.status(500).json({ success: false, message: 'Could not load profile statistics.' });
  }
});

// =========================================================================
// VOCABULARY CRUD ENDPOINTS
// =========================================================================

// GET /api/vocabulary
app.get('/api/vocabulary', auth, requireDatabase, async (req, res) => {
  try {
    let vocabDocs = await Vocabulary.find({ userId: req.userId }).sort({ lastPracticed: -1 }).lean();

    // If dedicated collection is empty, check if we need to sync from Session history
    if (!vocabDocs.length) {
      const sessions = await Session.find({
        userId: req.userId,
        completed: true,
        'vocabularyLearned.0': { $exists: true }
      }).sort({ startTime: -1 }).select('vocabularyLearned startTime').lean();

      for (const s of sessions) {
        if (Array.isArray(s.vocabularyLearned)) {
          for (const item of s.vocabularyLearned) {
            const w = String(item.word || (typeof item === 'string' ? item : '')).trim();
            if (!w) continue;
            await Vocabulary.findOneAndUpdate(
              { userId: req.userId, word: new RegExp(`^${w}$`, 'i') },
              {
                $setOnInsert: {
                  userId: req.userId,
                  word: w.charAt(0).toUpperCase() + w.slice(1),
                  meaning: item.meaning || 'Learned during conversation practice',
                  context: item.context || 'Used during practice',
                  firstPracticed: s.startTime
                },
                $set: { lastPracticed: s.startTime },
                $inc: { practiceCount: 1 }
              },
              { upsert: true, new: true }
            );
          }
        }
      }
      vocabDocs = await Vocabulary.find({ userId: req.userId }).sort({ lastPracticed: -1 }).lean();
    }

    res.json({
      success: true,
      count: vocabDocs.length,
      vocabulary: vocabDocs
    });
  } catch (e) {
    console.error('Vocabulary fetch error:', e);
    res.status(500).json({ success: false, message: 'Could not retrieve vocabulary history.' });
  }
});

// POST /api/vocabulary (Add word manually or from practice)
app.post('/api/vocabulary', auth, requireDatabase, async (req, res) => {
  try {
    const rawWord = String(req.body.word || '').trim();
    if (!rawWord || rawWord.length > 100) {
      return res.status(400).json({ success: false, message: 'A word between 1 and 100 characters is required.' });
    }

    const word = rawWord.charAt(0).toUpperCase() + rawWord.slice(1);
    const meaning = String(req.body.meaning || '').trim().slice(0, 500);
    const context = String(req.body.context || '').trim().slice(0, 1000);
    const difficulty = ['Easy', 'Medium', 'Hard'].includes(req.body.difficulty) ? req.body.difficulty : 'Medium';

    const existing = await Vocabulary.findOne({ userId: req.userId, word: new RegExp(`^${word}$`, 'i') });
    if (existing) {
      existing.practiceCount += 1;
      existing.lastPracticed = new Date();
      if (meaning) existing.meaning = meaning;
      if (context) existing.context = context;
      existing.difficulty = difficulty;
      await existing.save();
      return res.status(200).json({ success: true, vocabulary: existing, updated: true });
    }

    const doc = await Vocabulary.create({
      userId: req.userId,
      word,
      meaning,
      context,
      difficulty,
      practiceCount: 1,
      firstPracticed: new Date(),
      lastPracticed: new Date()
    });

    res.status(201).json({ success: true, vocabulary: doc });
  } catch (e) {
    console.error('Add vocabulary error:', e);
    res.status(500).json({ success: false, message: 'Could not save vocabulary word.' });
  }
});

// PUT /api/vocabulary/:id (Update word)
app.put('/api/vocabulary/:id', auth, requireDatabase, async (req, res) => {
  try {
    const id = req.params.id;
    const meaning = req.body.meaning !== undefined ? String(req.body.meaning).trim().slice(0, 500) : undefined;
    const context = req.body.context !== undefined ? String(req.body.context).trim().slice(0, 1000) : undefined;
    const difficulty = ['Easy', 'Medium', 'Hard'].includes(req.body.difficulty) ? req.body.difficulty : undefined;

    const query = mongoose.isValidObjectId(id)
      ? { _id: id, userId: req.userId }
      : { word: new RegExp(`^${id}$`, 'i'), userId: req.userId };

    const update = {};
    if (meaning !== undefined) update.meaning = meaning;
    if (context !== undefined) update.context = context;
    if (difficulty !== undefined) update.difficulty = difficulty;

    const doc = await Vocabulary.findOneAndUpdate(query, update, { new: true });
    if (!doc) return res.status(404).json({ success: false, message: 'Vocabulary word not found.' });

    res.json({ success: true, vocabulary: doc });
  } catch (e) {
    console.error('Update vocabulary error:', e);
    res.status(500).json({ success: false, message: 'Could not update vocabulary word.' });
  }
});

// DELETE /api/vocabulary/:id (Delete word)
app.delete('/api/vocabulary/:id', auth, requireDatabase, async (req, res) => {
  try {
    const id = req.params.id;
    const query = mongoose.isValidObjectId(id)
      ? { _id: id, userId: req.userId }
      : { word: new RegExp(`^${id}$`, 'i'), userId: req.userId };

    const result = await Vocabulary.findOneAndDelete(query);
    if (!result) return res.status(404).json({ success: false, message: 'Vocabulary word not found.' });

    res.json({ success: true, message: 'Vocabulary word deleted.' });
  } catch (e) {
    console.error('Delete vocabulary error:', e);
    res.status(500).json({ success: false, message: 'Could not delete vocabulary word.' });
  }
});

// =========================================================================
// AI CHAT & ANALYZER ENDPOINTS
// =========================================================================

function buildModeInstruction(mode) {
  const m = String(mode || 'free').toLowerCase();
  const map = {
    daily: 'Mode: Daily Conversation. Talk about everyday life, routines, feelings, and plans. Be friendly and practical.',
    interview: 'Mode: Interview Practice. Ask common interview questions one at a time and give short constructive feedback.',
    college: 'Mode: College Discussion. Discuss classes, projects, campus life, exams, and learning goals.',
    job: 'Mode: Job Interview. Run a realistic job interview. Ask one professional question at a time and follow up.',
    travel: 'Mode: Travel English. Practice airport, hotel, directions, restaurants, and travel situations.',
    gk: 'Mode: General Knowledge Discussion. Discuss interesting general topics and ask the user to explain opinions.',
    free: 'Mode: Free Conversation. Follow the user\'s topic naturally.'
  };
  return map[m] || map.free;
}

// -------------------------------------------------------------------------
// AI PROVIDER DELEGATION (shared with Backend/services/aiProvider.js)
// -------------------------------------------------------------------------
async function generateAiReply(history, message, mode) {
  const cfg = getAiProviderConfig();
  if (cfg.provider === 'fallback') {
    const reply = generateContextualFallbackReply(history, message, mode);
    return { reply, provider: 'fallback', model: null, fallback: true, reason: 'explicitly_selected_rule_based_fallback' };
  }

  const messages = prepareMessagesForModel(history, message, mode);
  const result = await generateChatCompletion(messages, {
    maxTokens: cfg.provider === 'ollama' ? 260 : 350,
    temperature: 0.7
  });
  return { ...result, fallback: false };
}

function sendChatErrorResponse(res, e, fallbackMessage) {
  const rawMsg = scrubSensitiveStrings(String(e?.message || fallbackMessage || 'Unable to process conversation message.'));
  const authErr = isAuthError(e) || /401|invalid api key|invalid_api_key|incorrect api key/i.test(rawMsg);
  const isQuota = !authErr && (isQuotaError(e) || /quota|rate limit|credits/i.test(rawMsg));
  const isConfig = authErr || isConfigOrAvailabilityError(e);
  const status = isQuota ? 429 : (isConfig ? 503 : 500);
  const msg = authErr
    ? `${rawMsg}. Check your Render backend API key environment variables (for example GROQ_API_KEY starting with gsk_ or an alternative configured provider like OPENAI_API_KEY / GEMINI_API_KEY).`
    : rawMsg;
  return res.status(status).json({
    success: false,
    code: authErr ? 'llm_auth_failed' : (isQuota ? 'rate_limit_or_quota' : (isConfig ? 'llm_unavailable' : 'chat_failed')),
    message: msg
  });
}

app.get('/api/ai/status', auth, (_req, res) => {
  const cfg = getAiProviderConfig();
  const openAiAudioAvailable = cfg.hasOpenAI;
  res.json({
    success: true,
    ai: {
      provider: cfg.provider,
      requested: cfg.requested,
      configured: cfg.isConfigured,
      model: cfg.resolvedModel || null,
      availableProviders: cfg.availableProviders || [],
      keyValidationWarning: cfg.keyValidationError ? scrubSensitiveStrings(cfg.keyValidationError) : null,
      groqConfigured: cfg.hasGroq,
      openrouterConfigured: cfg.hasOpenRouter,
      geminiConfigured: cfg.hasGemini,
      openaiConfigured: cfg.rawHasOpenAI,
      openaiModel: cfg.openaiModel,
      ollamaConfigured: cfg.provider === 'ollama' && cfg.isConfigured,
      ollamaUrl: cfg.isProd ? null : cfg.ollamaUrl,
      ollamaModel: cfg.ollamaModel,
      genericConfigured: !!(cfg.genericBaseUrl && cfg.genericApiKey),
      genericBaseUrl: cfg.isProd ? null : (cfg.genericBaseUrl || null),
      genericModel: cfg.genericModel || null,
      supportsServerStt: openAiAudioAvailable,
      supportsServerTts: openAiAudioAvailable,
      browserSttRecommended: true,
      browserTtsRecommended: true
    }
  });
});

app.post('/api/chat', auth, requireDatabase, async (req, res) => {
  try {
    const { message, history = [], mode = 'free' } = req.body || {};
    if (typeof message !== 'string' || !message.trim() || message.length > 2000) {
      return res.status(400).json({ success: false, message: 'Message must contain 1-2000 characters.' });
    }
    if (!Array.isArray(history)) {
      return res.status(400).json({ success: false, message: 'Conversation history must be an array.' });
    }

    const result = await generateAiReply(history, message, mode);
    res.json({ success: true, reply: result.reply, mode, provider: result.provider, model: result.model || null, fallback: !!result.fallback });
  } catch (e) {
    console.error('AI chat endpoint error:', e);
    return sendChatErrorResponse(res, e, 'Unable to process conversation message.');
  }
});


// -------------------------------------------------------------------------
// SPEECH: server-side transcription (Whisper) and TTS
// -------------------------------------------------------------------------
app.post('/api/speech/transcribe', auth, upload.single('audio'), async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) {
      return res.status(503).json({ success: false, code: 'stt_unavailable', message: 'Server speech transcription is unavailable (OPENAI_API_KEY not configured). Use browser speech recognition.' });
    }
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ success: false, message: 'Audio file is required.' });
    }
    const OpenAI = (await import('openai')).default;
    const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    // Write to a temp file-like object using toFile helper
    const file = await OpenAI.toFile(req.file.buffer, req.file.originalname || 'speech.webm', { type: req.file.mimetype || 'audio/webm' });
    const model = process.env.OPENAI_TRANSCRIBE_MODEL || 'whisper-1';
    const result = await client.audio.transcriptions.create({
      file,
      model,
      response_format: 'verbose_json',
      temperature: 0,
      language: 'en'
    });

    const text = (result.text || '').trim();
    // Compute an audio-based confidence proxy from segments (avg no_speech_prob / avg logprob) when available
    let avgConfidence = null;
    if (Array.isArray(result.segments) && result.segments.length) {
      const probs = result.segments.map(s => {
        // no_speech_prob: lower is better (speech present). avg_logprob: closer to 0 is better.
        const noSpeech = typeof s.no_speech_prob === 'number' ? s.no_speech_prob : 0.5;
        const logp = typeof s.avg_logprob === 'number' ? s.avg_logprob : -1;
        // map logprob (-1..0) to 0..1 and combine
        const logpScore = Math.max(0, Math.min(1, 1 + logp)); // -1 => 0, 0 => 1
        const speechScore = Math.max(0, Math.min(1, 1 - noSpeech));
        return (logpScore * 0.6) + (speechScore * 0.4);
      });
      avgConfidence = probs.reduce((a,b)=>a+b,0) / probs.length;
    }
    const duration = typeof result.duration === 'number' ? result.duration : null;

    res.json({ success: true, transcript: text, avgConfidence, durationSeconds: duration, segments: Array.isArray(result.segments) ? result.segments.length : 0, provider: 'openai-whisper' });
  } catch (e) {
    console.error('Transcription error:', e);
    const msg = String(e?.message || '');
    const quota = isQuotaError(e);
    if (quota) setOpenAiQuotaCooldown(10 * 60 * 1000);
    const unavailable = !process.env.OPENAI_API_KEY || quota;
    res.status(unavailable ? 503 : 500).json({
      success: false,
      code: quota ? 'stt_quota_exhausted' : (unavailable ? 'stt_unavailable' : 'stt_failed'),
      message: quota
        ? 'Server transcription unavailable (OpenAI quota/credits exhausted). Use browser speech recognition.'
        : ('Could not transcribe audio on server. ' + (msg || ''))
    });
  }
});

app.post('/api/speech/tts', auth, async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) {
      return res.status(503).json({ success: false, code: 'tts_unavailable', message: 'Server text-to-speech unavailable (OPENAI_API_KEY not configured). Use browser speech synthesis.' });
    }
    const text = String(req.body.text || '').trim().slice(0, 1000);
    if (!text) return res.status(400).json({ success: false, message: 'Text is required.' });
    const OpenAI = (await import('openai')).default;
    const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const model = process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts';
    const voice = process.env.OPENAI_TTS_VOICE || 'alloy';
    const speech = await client.audio.speech.create({
      model,
      voice,
      input: text,
      format: 'mp3'
    });
    const buffer = Buffer.from(await speech.arrayBuffer());
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (e) {
    console.error('TTS error:', e);
    const quota = isQuotaError(e);
    if (quota) setOpenAiQuotaCooldown(10 * 60 * 1000);
    res.status(quota ? 503 : 500).json({
      success: false,
      code: quota ? 'tts_quota_exhausted' : 'tts_failed',
      message: quota ? 'Server TTS unavailable (OpenAI quota/credits exhausted). Use browser speech synthesis.' : 'Could not generate speech audio on server.'
    });
  }
});

// Audio-based pronunciation/clarity analysis: transcribes audio and scores from audio signal features.
app.post('/api/pronunciation/analyze', auth, upload.single('audio'), async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) {
      return res.status(503).json({ success: false, code: 'pronunciation_unavailable', message: 'Server audio pronunciation analysis unavailable (OPENAI_API_KEY not configured). Browser STT mode can still analyze text/fluency; audio-confidence pronunciation needs server STT.' });
    }
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ success: false, message: 'Audio file is required.' });
    }
    const OpenAI = (await import('openai')).default;
    const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const file = await OpenAI.toFile(req.file.buffer, req.file.originalname || 'speech.webm', { type: req.file.mimetype || 'audio/webm' });
    const model = process.env.OPENAI_TRANSCRIBE_MODEL || 'whisper-1';
    const result = await client.audio.transcriptions.create({
      file,
      model,
      response_format: 'verbose_json',
      temperature: 0,
      language: 'en'
    });
    const transcript = (result.text || '').trim();
    let avgConfidence = null;
    let avgLogprob = null;
    let noSpeechProb = null;
    if (Array.isArray(result.segments) && result.segments.length) {
      const logps = result.segments.map(s => typeof s.avg_logprob === 'number' ? s.avg_logprob : -1);
      const nos = result.segments.map(s => typeof s.no_speech_prob === 'number' ? s.no_speech_prob : 0.5);
      avgLogprob = logps.reduce((a,b)=>a+b,0)/logps.length;
      noSpeechProb = nos.reduce((a,b)=>a+b,0)/nos.length;
      const logpScore = Math.max(0, Math.min(1, 1 + avgLogprob));
      const speechScore = Math.max(0, Math.min(1, 1 - noSpeechProb));
      avgConfidence = (logpScore * 0.6) + (speechScore * 0.4);
    }
    const duration = typeof result.duration === 'number' ? result.duration : null;
    const words = transcript ? transcript.split(/\s+/).filter(Boolean).length : 0;
    const wpm = duration && duration > 0 ? Math.round((words / duration) * 60) : null;
    // Pronunciation/clarity score derived from AUDIO transcription confidence (not from text)
    let pronunciationScore = null;
    let feedback = 'Not enough audio to evaluate pronunciation.';
    if (avgConfidence != null) {
      pronunciationScore = Math.max(0, Math.min(100, Math.round(45 + avgConfidence * 55)));
      if (pronunciationScore >= 85) feedback = 'Clear pronunciation. Your speech was easy to transcribe accurately.';
      else if (pronunciationScore >= 70) feedback = 'Generally clear pronunciation. A few words may be unclear — slow down slightly and articulate key words.';
      else if (pronunciationScore >= 55) feedback = 'Moderate clarity. Try speaking a bit slower and pronouncing word endings clearly.';
      else feedback = 'Pronunciation needs work. Speak slowly, open your mouth more for vowel sounds, and stress key syllables.';
    }
    res.json({ success: true, transcript, pronunciationScore, avgConfidence, avgLogprob, noSpeechProb, durationSeconds: duration, wordCount: words, speakingSpeedWpm: wpm, feedback, source: 'audio-transcription-confidence' });
  } catch (e) {
    console.error('Pronunciation analysis error:', e);
    const quota = isQuotaError(e);
    if (quota) setOpenAiQuotaCooldown(10 * 60 * 1000);
    res.status(quota ? 503 : 500).json({
      success: false,
      code: quota ? 'pronunciation_quota_exhausted' : 'pronunciation_failed',
      message: quota
        ? 'Server audio pronunciation analysis unavailable (quota exhausted).'
        : 'Could not analyze pronunciation from audio.'
    });
  }
});

app.post('/api/analyze', auth, async (req, res) => {
  try {
    const transcript = String(req.body.transcript || '').trim();
    if (transcript.length < 10 || transcript.length > 20000) {
      return res.status(400).json({ success: false, message: 'A transcript of at least 10 characters is required for analysis.' });
    }
    const options = {
      durationSeconds: Number(req.body.durationSeconds) || 0,
      speakingSeconds: Number(req.body.speakingSeconds) || 0,
      avgConfidence: req.body.avgConfidence == null ? null : Number(req.body.avgConfidence),
      mode: String(req.body.mode || 'free')
    };
    const analysis = await analyzeTranscript(transcript, options);
    res.json({ success: true, analysis });
  } catch (e) {
    console.error('Analysis error:', e);
    res.status(500).json({ success: false, message: 'Could not analyse this practice. Please try again.' });
  }
});

// =========================================================================
// PRACTICE / SESSIONS CRUD ENDPOINTS
// =========================================================================

async function saveSessionHandler(req, res) {
  try {
    const body = req.body || {};
    const sessionId = String(body.sessionId || '').trim() || crypto.randomUUID();

    const existing = await Session.findOne({ userId: req.userId, sessionId });
    if (existing) {
      return res.status(200).json({ success: true, session: existing, duplicate: true });
    }

    const completed = Boolean(body.completed);
    const now = new Date();
    const startTime = body.startTime ? new Date(body.startTime) : now;
    const endTime = body.endTime ? new Date(body.endTime) : now;

    let durationSeconds = Number(body.durationSeconds);
    if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
      if (body.minutes != null && Number(body.minutes) >= 0) {
        durationSeconds = Math.round(Number(body.minutes) * 60);
      } else if (endTime > startTime) {
        durationSeconds = Math.round((endTime - startTime) / 1000);
      } else {
        durationSeconds = 60;
      }
    }
    durationSeconds = Math.max(0, Math.round(durationSeconds));
    const sessionDate = new Date(Date.UTC(startTime.getUTCFullYear(), startTime.getUTCMonth(), startTime.getUTCDate()));

    const parseScore = val => (val != null && Number.isFinite(Number(val)))
      ? Math.max(0, Math.min(100, Math.round(Number(val))))
      : null;

    const grammarScore = parseScore(body.grammarScore);
    const vocabularyScore = parseScore(body.vocabularyScore);
    const fluencyScore = parseScore(body.fluencyScore);
    const communicationScore = parseScore(body.communicationScore);
    const overallScore = parseScore(body.overallScore);

    const minutes = Math.round((durationSeconds / 60) * 10) / 10;
    const responses = Number.isFinite(Number(body.responses)) ? Math.max(0, Math.round(Number(body.responses))) : 0;

    const mistakes = Array.isArray(body.mistakes) ? body.mistakes.map(m => ({
      original: String(m.original || '').slice(0, 300),
      correction: String(m.correction || '').slice(0, 300),
      explanation: String(m.explanation || '').slice(0, 500),
      mistakeType: String(m.mistakeType || 'grammar').slice(0, 50)
    })) : [];

    const vocabularyLearned = Array.isArray(body.vocabularyLearned) ? body.vocabularyLearned.map(v => ({
      word: String(v.word || (typeof v === 'string' ? v : '')).slice(0, 100),
      context: String(v.context || '').slice(0, 300),
      meaning: String(v.meaning || '').slice(0, 300)
    })) : [];

    const feedback = String(body.feedback || '').slice(0, 4000);
    const transcript = Array.isArray(body.transcript) ? body.transcript.map(s => String(s).slice(0, 1500)) : [];

    const mode = String(body.mode || 'free').slice(0, 40);
    const plannedDurationMinutes = body.plannedDurationMinutes != null && Number.isFinite(Number(body.plannedDurationMinutes))
      ? Math.max(1, Math.round(Number(body.plannedDurationMinutes))) : null;
    const pronunciationScore = parseScore(body.pronunciationScore);
    const sentenceFormationScore = parseScore(body.sentenceFormationScore);
    const speakingSpeedWpm = body.speakingSpeedWpm != null && Number.isFinite(Number(body.speakingSpeedWpm)) ? Math.max(0, Math.round(Number(body.speakingSpeedWpm))) : null;

    const session = await Session.create({
      userId: req.userId,
      sessionId,
      sessionDate,
      startTime,
      endTime,
      durationSeconds,
      completed,
      mode,
      plannedDurationMinutes,
      grammarScore,
      vocabularyScore,
      fluencyScore,
      communicationScore,
      pronunciationScore,
      sentenceFormationScore,
      speakingSpeedWpm,
      overallScore,
      mistakes,
      vocabularyLearned,
      feedback,
      minutes,
      responses,
      transcript
    });

    // Automatically synchronize learned vocabulary into the user's Vocabulary collection
    if (completed && vocabularyLearned.length > 0) {
      for (const item of vocabularyLearned) {
        if (!item.word || !item.word.trim()) continue;
        const w = item.word.trim();
        await Vocabulary.findOneAndUpdate(
          { userId: req.userId, word: new RegExp(`^${w}$`, 'i') },
          {
            $setOnInsert: {
              userId: req.userId,
              word: w.charAt(0).toUpperCase() + w.slice(1),
              firstPracticed: startTime
            },
            $set: {
              meaning: item.meaning || 'Learned during conversation practice',
              context: item.context || 'Used during practice',
              lastPracticed: startTime
            },
            $inc: { practiceCount: 1 }
          },
          { upsert: true }
        ).catch(() => {});
      }
    }

    res.status(201).json({ success: true, session });
  } catch (e) {
    if (e.code === 11000) {
      return res.status(409).json({ success: false, message: 'Session record already exists.' });
    }
    console.error('Save session error:', e);
    res.status(500).json({ success: false, message: 'Could not save practice session: ' + e.message });
  }
}

app.post('/api/sessions', auth, requireDatabase, saveSessionHandler);
app.post('/api/practice', auth, requireDatabase, saveSessionHandler);

// GET /api/practice & /api/sessions (List sessions)
async function getSessionsHandler(req, res) {
  const sessions = await Session.find({ userId: req.userId }).sort({ startTime: -1 }).limit(100).lean();
  res.json({ success: true, count: sessions.length, sessions });
}
app.get('/api/sessions', auth, requireDatabase, getSessionsHandler);
app.get('/api/practice', auth, requireDatabase, getSessionsHandler);

// GET /api/practice/:id & /api/sessions/:id (Get single session)
async function getSingleSessionHandler(req, res) {
  const id = req.params.id;
  const query = mongoose.isValidObjectId(id)
    ? { $or: [{ _id: id, userId: req.userId }, { sessionId: id, userId: req.userId }] }
    : { sessionId: id, userId: req.userId };

  const session = await Session.findOne(query).lean();
  if (!session) return res.status(404).json({ success: false, message: 'Practice session not found.' });
  res.json({ success: true, session });
}
app.get('/api/sessions/:id', auth, requireDatabase, getSingleSessionHandler);
app.get('/api/practice/:id', auth, requireDatabase, getSingleSessionHandler);

// DELETE /api/practice/:id & /api/sessions/:id (Delete single session)
async function deleteSingleSessionHandler(req, res) {
  const id = req.params.id;
  const query = mongoose.isValidObjectId(id)
    ? { $or: [{ _id: id, userId: req.userId }, { sessionId: id, userId: req.userId }] }
    : { sessionId: id, userId: req.userId };

  const result = await Session.findOneAndDelete(query);
  if (!result) return res.status(404).json({ success: false, message: 'Practice session not found.' });
  res.json({ success: true, message: 'Practice session deleted.' });
}
app.delete('/api/sessions/:id', auth, requireDatabase, deleteSingleSessionHandler);
app.delete('/api/practice/:id', auth, requireDatabase, deleteSingleSessionHandler);

// DELETE /api/sessions & /api/practice (Clear all history)
async function deleteAllSessionsHandler(req, res) {
  await Session.deleteMany({ userId: req.userId });
  res.json({ success: true, message: 'All practice history deleted.' });
}
app.delete('/api/sessions', auth, requireDatabase, deleteAllSessionsHandler);
app.delete('/api/practice', auth, requireDatabase, deleteAllSessionsHandler);

// Mount Progress Analytics router
app.use('/api/progress', createProgressRouter(analyticsService, auth, requireDatabase));

// Spec-friendly API aliases (non-breaking)
app.post('/api/conversation/start', auth, requireDatabase, async (req, res) => {
  const { mode='free', plannedDurationMinutes=null } = req.body || {};
  const sessionId = crypto.randomUUID();
  res.status(201).json({ success:true, sessionId, mode, plannedDurationMinutes, startedAt: new Date().toISOString() });
});
app.post('/api/conversation/message', auth, requireDatabase, async (req, res) => {
  try {
    const { message, history = [], mode = 'free' } = req.body || {};
    if (typeof message !== 'string' || !message.trim() || message.length > 2000) {
      return res.status(400).json({ success: false, message: 'Message must contain 1-2000 characters.' });
    }
    if (!Array.isArray(history)) {
      return res.status(400).json({ success: false, message: 'Conversation history must be an array.' });
    }
    const result = await generateAiReply(history, message, mode);
    return res.json({ success: true, reply: result.reply, mode, provider: result.provider, model: result.model || null });
  } catch (e) {
    console.error('conversation/message error', e);
    return sendChatErrorResponse(res, e, 'Could not generate response.');
  }
});
app.post('/api/conversation/end', auth, requireDatabase, saveSessionHandler);
app.get('/api/conversation/history', auth, requireDatabase, getSessionsHandler);

app.post('/api/analysis/analyze', auth, async (req, res) => {
  try {
    const transcript = String(req.body.transcript || '').trim();
    if (transcript.length < 10) return res.status(400).json({ success:false, message:'Transcript too short.' });
    const options = { durationSeconds:Number(req.body.durationSeconds)||0, speakingSeconds:Number(req.body.speakingSeconds)||0, avgConfidence:req.body.avgConfidence==null?null:Number(req.body.avgConfidence), mode:String(req.body.mode||'free') };
    const analysis = await analyzeTranscript(transcript, options);
    res.json({ success:true, analysis });
  } catch(e){ res.status(500).json({ success:false, message:'Analysis failed.' }); }
});
app.get('/api/analysis/performance', auth, requireDatabase, async (req,res)=>{
  try{
    const sessions = await Session.find({ userId:req.userId, completed:true }).sort({ startTime:-1 }).limit(100).lean();
    res.json({ success:true, sessions });
  }catch(e){ res.status(500).json({ success:false, message:'Could not load performance.' }); }
});
app.get('/api/analysis/daily', auth, requireDatabase, async (req,res)=>{ try{ const data = await analyticsService.getDailyProgress(req.userId,{ timezone:req.query.timezone||'UTC', range:req.query.range||'7d', startDate:req.query.startDate, endDate:req.query.endDate }); res.json(data);}catch(e){res.status(500).json({success:false,message:'Could not load daily analysis.'});}});
app.get('/api/analysis/weekly', auth, requireDatabase, async (req,res)=>{ try{ const data = await analyticsService.getWeeklyProgress(req.userId,{ timezone:req.query.timezone||'UTC' }); res.json(data);}catch(e){res.status(500).json({success:false,message:'Could not load weekly analysis.'});}});
app.get('/api/analysis/monthly', auth, requireDatabase, async (req,res)=>{ try{ const data = await analyticsService.getMonthlyProgress(req.userId,{ timezone:req.query.timezone||'UTC' }); res.json(data);}catch(e){res.status(500).json({success:false,message:'Could not load monthly analysis.'});}});

// 404 for unmatched API routes
app.use('/api', (_req, res) => res.status(404).json({ success: false, message: 'API route not found.' }));

// =========================================================================
// FRONTEND PAGE ROUTING (PROTECTED & PUBLIC)
// =========================================================================

// Protected Frontend Pages - Server-side authentication guard
const protectedPages = ['dashboard', 'practice', 'progress', 'vocabulary', 'profile', 'history', 'conversation', 'analysis'];
protectedPages.forEach(page => {
  const servePage = (_req, res) => res.sendFile(path.join(frontendPath, `${page}.html`));
  app.get(`/${page}`, protectPage, servePage);
  app.get(`/${page}.html`, protectPage, servePage);
});

// Public Pages (or clean JSON status when deployed as backend-only without Frontend assets)
app.get(['/', '/index.html'], (_req, res) => {
  const indexFile = path.join(frontendPath, 'index.html');
  if (fs.existsSync(indexFile)) {
    return res.sendFile(indexFile);
  }
  return res.status(200).json(buildHealthPayload());
});
app.get(['/login', '/login.html'], (_req, res) => res.sendFile(path.join(frontendPath, 'login.html')));
app.get(['/signup', '/signup.html'], (_req, res) => res.sendFile(path.join(frontendPath, 'signup.html')));

// Serve Static Assets (CSS, client JS, Chart.js, icons, etc.)
app.use(express.static(frontendPath));

// 404 handler for HTML pages and unknown routes
app.use((req, res) => {
  if (req.accepts('html')) {
    const custom404 = path.join(frontendPath, '404.html');
    if (fs.existsSync(custom404)) return res.status(404).sendFile(custom404);
    return res.status(404).send('<h1>404 Not Found</h1><p><a href="/">Return to SpeakMate AI</a></p>');
  }
  res.status(404).json({ success: false, message: 'Resource not found.' });
});

/**
 * Ensures MongoDB is running locally if configured for 127.0.0.1 and not reachable.
 */
async function ensureLocalMongoIfAvailable(uri) {
  if (isProductionEnv()) return;
  if (!uri || (!uri.includes('127.0.0.1') && !uri.includes('localhost'))) return;

  const net = require('net');
  const portMatch = uri.match(/:(\d+)/);
  const port = portMatch ? Number(portMatch[1]) : 27017;

  const isPortOpen = () => new Promise(resolve => {
    const s = net.connect(port, '127.0.0.1', () => { s.end(); resolve(true); });
    s.on('error', () => resolve(false));
  });

  if (await isPortOpen()) {
    return;
  }

  const mongodPath = 'C:\\Program Files\\MongoDB\\Server\\8.2\\bin\\mongod.exe';
  if (fs.existsSync(mongodPath)) {
    const dbDir = path.resolve(__dirname, '..', 'DataBase');
    if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

    console.log(`Starting local MongoDB daemon on port ${port}...`);
    const proc = spawn(mongodPath, ['--dbpath', dbDir, '--port', String(port), '--bind_ip', '127.0.0.1'], {
      detached: true,
      stdio: 'ignore'
    });
    proc.unref();

    for (let i = 0; i < 25; i++) {
      await new Promise(r => setTimeout(r, 200));
      if (await isPortOpen()) {
        console.log(`Local MongoDB daemon started successfully on port ${port}.`);
        break;
      }
    }
  }
}

mongoose.connection.on('error', err => {
  console.error('MongoDB connection error:', err.message);
});
mongoose.connection.on('disconnected', () => {
  console.warn('MongoDB disconnected.');
});
mongoose.connection.on('reconnected', () => {
  console.log('MongoDB reconnected successfully.');
});

async function connectDatabase() {
  const mongoUri = isProd
    ? String(process.env.MONGODB_URI || '').trim()
    : (process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/speakmate');

  if (!mongoUri) {
    console.error('MongoDB configuration error: MONGODB_URI is required in production (local MongoDB fallback is disabled).');
    return;
  }

  try {
    await ensureLocalMongoIfAvailable(mongoUri);
    await mongoose.connect(mongoUri, {
      serverSelectionTimeoutMS: isProd ? 10000 : 5000,
      maxPoolSize: 10
    });
    console.log('MongoDB connected successfully.');
  } catch (e) {
    console.error('MongoDB connection failed:', e && e.message ? e.message : e);
    console.error('The API server will continue running; database-dependent routes will return 503 until MongoDB is available.');
  }
}

async function start() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    console.warn('WARNING: Set a strong JWT_SECRET (at least 32 characters).');
  }
  if (isProd && allowedOrigins.size === 0) {
    console.warn('WARNING: CLIENT_ORIGIN/ALLOWED_ORIGINS is not set in production. Cross-origin frontend requests may be blocked by CORS.');
  }

  if (!Number.isFinite(PORT) || PORT <= 0) {
    console.error(`Invalid PORT environment value: "${process.env.PORT}".`);
    process.exit(1);
  }

  // Start listening first so Render/health checks can reach the server even if DB init is slow/fails.
  const server = app.listen(PORT, HOST, () => {
    console.log(`SpeakMate AI backend listening on ${HOST}:${PORT} (${isProd ? 'production' : 'development'})`);
    console.log(`Health check: http://localhost:${PORT}/health`);
  });

  server.on('error', (err) => {
    console.error('Failed to start HTTP server:', err && err.message ? err.message : err);
    process.exit(1);
  });

  // Connect to MongoDB in the background (non-blocking for server startup/health checks).
  connectDatabase().catch((err) => {
    console.error('Unexpected MongoDB startup error:', err && err.message ? err.message : err);
  });

  const aiCfg = getAiProviderConfig();
  console.log(
    `AI provider config: requested=${aiCfg.requested}, active=${aiCfg.provider}, configured=${aiCfg.isConfigured}, available=[${(aiCfg.availableProviders || []).join(',')}]`
  );
  if (aiCfg.keyValidationError) {
    console.warn(`WARNING: AI API key validation issue (${scrubSensitiveStrings(aiCfg.keyValidationError)}).`);
  }
}

// Export models and app for testing
module.exports = {
  app,
  User,
  Session,
  PracticeSession,
  Vocabulary,
  analyticsService,
  start
};

if (require.main === module) {
  start();
}
