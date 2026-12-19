'use strict';

/**
 * Conversation Context & Memory Manager
 * Ensures long conversations (2 min, 10 min, 30 min, 1 hr+) retain context,
 * avoid repeating questions, maintain topic continuity, and summarize history efficiently.
 */

const FALLBACK_TOPICS = [
  {
    keywords: ['hello', 'hi', 'hey', 'morning', 'afternoon', 'evening', 'nice to meet'],
    replies: [
      "Hello! It's wonderful to practice with you today. How has your day been going so far?",
      "Hi there! Welcome to SpeakMate. What is something interesting that happened to you today?",
      "Hey! I'm really excited to chat with you. What topic would you like to explore today—perhaps your hobbies, work, or travel?"
    ]
  },
  {
    keywords: ['job', 'work', 'office', 'career', 'profession', 'company', 'developer', 'engineer', 'manager', 'student', 'study', 'college', 'school'],
    replies: [
      "That sounds like an interesting role! What do you enjoy most about your daily work or studies?",
      "Working in that field must keep you on your toes. What is the biggest challenge or rewarding project you've tackled recently?",
      "That's great. If you could change or improve one thing about your everyday workday routine, what would it be?"
    ]
  },
  {
    keywords: ['hobby', 'hobbies', 'music', 'book', 'read', 'movie', 'film', 'game', 'sport', 'play', 'football', 'cricket', 'guitar'],
    replies: [
      "That sounds like a fantastic way to unwind! How did you first get interested in that hobby?",
      "I love hearing about people's passions. If you had an entire free weekend with no obligations, how would you spend it?",
      "That's really engaging. Do you prefer doing that alone to relax, or with friends and family?"
    ]
  },
  {
    keywords: ['travel', 'trip', 'visit', 'country', 'city', 'vacation', 'holiday', 'flight', 'beach', 'mountain'],
    replies: [
      "Travel experiences are always memorable! What was the most fascinating place you've ever visited, and why?",
      "That sounds like an adventure. If you could book a flight anywhere in the world tomorrow, where would your dream destination be?",
      "Exploring new places is wonderful for language learning. Do you prefer peaceful nature trips or bustling city exploration?"
    ]
  },
  {
    keywords: ['english', 'speak', 'learn', 'practice', 'fluency', 'accent', 'vocabulary', 'grammar'],
    replies: [
      "You're already doing very well expressing your ideas! What has been the most enjoyable part of your English learning journey so far?",
      "Consistency is key, and speaking regularly makes all the difference. In what situations do you want to feel most confident using English?",
      "Your vocabulary is coming across nicely. When speaking English, do you find listening or finding the right words more challenging?"
    ]
  },
  {
    keywords: ['weekend', 'yesterday', 'sunday', 'saturday', 'evening', 'night', 'dinner', 'food', 'cook'],
    replies: [
      "That sounds delicious and relaxing! Do you enjoy cooking yourself, or do you prefer dining out and trying new cuisines?",
      "Weekends are essential for recharging. What is your ideal way to spend a quiet Sunday morning?",
      "Sounds like a great time! What do you have planned for the rest of your week?"
    ]
  }
];

const GENERAL_CONTINUATIONS = [
  "That is an insightful perspective. Could you share a specific example of that from your own experience?",
  "I see what you mean! How did that experience impact the way you look at things now?",
  "That makes a lot of sense. What do your friends or colleagues think when you talk about that?",
  "That's very interesting. If you were advising someone in a similar situation, what would you suggest?",
  "Thank you for sharing that. Looking ahead, what are your main goals or hopes regarding that in the coming months?"
];

/**
 * Extracts questions already asked in the conversation to prevent repeating them.
 */
function extractQuestionsAsked(messages) {
  const questions = [];
  for (const m of messages) {
    if (m.role === 'assistant' && typeof m.content === 'string') {
      const qs = m.content.match(/[^.!?]*\?/g);
      if (qs) {
        for (const q of qs) {
          const trimmed = q.trim();
          if (trimmed.length > 8 && !questions.includes(trimmed)) {
            questions.push(trimmed);
          }
        }
      }
    }
  }
  return questions;
}

/**
 * Summarizes the themes and facts discussed in older messages.
 */
function summarizeOlderTurns(olderMessages) {
  const userSnippets = [];
  const assistantTopics = [];

  for (const m of olderMessages) {
    if (m.role === 'user' && typeof m.content === 'string') {
      const trimmed = m.content.trim();
      if (trimmed.length > 10) {
        userSnippets.push(trimmed.slice(0, 120));
      }
    } else if (m.role === 'assistant' && typeof m.content === 'string') {
      const firstSentence = m.content.split(/[.?!]/)[0];
      if (firstSentence && firstSentence.length > 8) {
        assistantTopics.push(firstSentence.trim());
      }
    }
  }

  const uniqueUserSnippets = userSnippets.length <= 6
    ? userSnippets
    : [...userSnippets.slice(0, 2), ...userSnippets.slice(-4)];
  const userSummary = uniqueUserSnippets.join('; ');
  const topicSummary = assistantTopics.slice(-4).join('; ');
  return { userSummary, topicSummary };
}

function detectGrammarHints(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  const rules = [
    { re: /\bi\s+am\s+agree\b/i, tip: 'Say "I agree" instead of "I am agree" ("agree" is already a verb).' },
    { re: /\b(he|she|it)\s+don't\b/i, tip: 'Use "doesn\'t" with he/she/it instead of "don\'t".' },
    { re: /\byesterday\b.*\bgo\b|\bgo\b.*\byesterday\b/i, tip: 'Use the past tense "went" instead of "go" for yesterday.' },
    { re: /\bmeeted\b/i, tip: 'The past tense of "meet" is irregular: "met", not "meeted".' },
    { re: /\beated\b/i, tip: 'The past tense of "eat" is irregular: "ate", not "eated".' },
    { re: /\bgoed\b/i, tip: 'The past tense of "go" is "went", not "goed".' },
    { re: /\bpeoples\b/i, tip: 'Say "people" (already plural) rather than "peoples".' },
    { re: /\bmore\s+(better|faster|easier|bigger|smaller)\b/i, tip: 'Avoid double comparatives like "more better"; just say "better".' },
    { re: /\binformations\b/i, tip: '"Information" is uncountable — say "information" rather than "informations".' }
  ];
  return rules.filter(r => r.re.test(s)).map(r => r.tip).slice(0, 3);
}

/**
 * Builds the optimal prompt payload for the AI model with long session support.
 */
function prepareMessagesForModel(history, currentMessage, mode = 'free') {
  const safeHistory = (Array.isArray(history) ? history : [])
    .filter(x => x && (x.role === 'user' || x.role === 'assistant') && typeof x.content === 'string')
    .map(x => ({ role: x.role, content: x.content.trim().slice(0, 1000) }))
    .filter(x => x.content.length > 0);

  const recentTurns = safeHistory.slice(-10);
  const olderTurns = safeHistory.slice(0, Math.max(0, safeHistory.length - 10));
  const { userSummary, topicSummary } = summarizeOlderTurns(olderTurns);
  const questionsAsked = extractQuestionsAsked(safeHistory);
  const recentQuestions = questionsAsked.slice(-8);
  const grammarHints = detectGrammarHints(currentMessage);

  const modeHints = {
    daily: 'Mode: Daily Conversation. Focus on everyday life, routines, feelings, and plans. Keep it casual and practical.',
    interview: 'Mode: Interview Practice. Act as a friendly interviewer. Ask one interview question at a time and give brief constructive feedback.',
    college: 'Mode: College Discussion. Discuss college topics, classes, projects, exams, and learning goals.',
    job: 'Mode: Job Interview. Run a realistic job interview. Ask one professional question at a time and follow up based on the answer.',
    travel: 'Mode: Travel English. Practice travel situations (airport, hotel, directions, restaurants, bookings) using natural role-play.',
    gk: 'Mode: General Knowledge Discussion. Discuss interesting general topics and ask the learner to explain opinions clearly.',
    free: "Mode: Free Conversation. Follow the learner's chosen topic naturally."
  };

  const systemLines = [
    'You are SpeakMate AI, a friendly, encouraging English-speaking coach.',
    modeHints[mode] || modeHints.free,
    'Rules:',
    '1. ALWAYS speak ONLY in English.',
    '2. Respond naturally in 2-4 concise, spoken-friendly sentences and stay on the learner\'s topic.',
    '3. If the learner made grammar errors, explicitly give the corrected sentence and a 1-sentence explanation, plus a better word if helpful.',
    '4. Encourage the learner warmly and remember personal facts from earlier turns without repeating asked questions.',
    '5. End with ONE specific follow-up question.'
  ];

  if (olderTurns.length > 0 && (userSummary || topicSummary)) {
    systemLines.push(
      `LONG SESSION CONVERSATION MEMORY: Earlier the user discussed [${userSummary || 'general conversation'}] and you covered [${topicSummary || 'introductory topics'}].`
    );
  } else {
    if (userSummary) systemLines.push(`Earlier in this conversation the user mentioned: ${userSummary}.`);
    if (topicSummary) systemLines.push(`Topics/points you already covered: ${topicSummary}.`);
  }
  if (recentQuestions.length) systemLines.push(`Questions you already asked (do NOT repeat these): ${recentQuestions.join(' | ')}`);

  if (grammarHints.length) {
    systemLines.push(
      `GRAMMAR CORRECTION REQUIRED NOW: Point out and fix these mistakes gently in your reply: ${grammarHints.join(' ')}`
    );
  }

  const messages = [{ role: 'system', content: systemLines.join('\n') }];
  for (const turn of recentTurns) messages.push(turn);
  messages.push({ role: 'user', content: String(currentMessage || '').trim().slice(0, 2000) });
  return messages;
}

function generateContextualFallbackReply(history, currentMessage, mode='free') {
  const lowerMsg = String(currentMessage || '').toLowerCase();
  const safeHistory = Array.isArray(history) ? history : [];
  const usedReplies = new Set(
    safeHistory.filter(h => h.role === 'assistant' && typeof h.content === 'string').map(h => h.content.trim())
  );
  const userTurns = safeHistory.filter(h => h.role === 'user').length;
  const selectedMode = String(mode || 'free').toLowerCase();

  const modeReplies = {
    daily: [
      "Thanks for sharing that. What was the best part of your day?",
      "That sounds interesting. How did that make you feel?",
      "Nice! What else did you do today?",
      "I see. Did anything challenging happen today?"
    ],
    interview: [
      "Thank you for your answer. Can you give a specific example from your experience?",
      "That's a good point. What would you say is your biggest strength?",
      "Good. How do you handle pressure or deadlines?",
      "Nice answer. Why are you interested in this role?"
    ],
    college: [
      "That's interesting. Which subject or class do you enjoy the most, and why?",
      "I understand. What project or assignment are you working on right now?",
      "That makes sense. How do you usually prepare for exams?",
      "Good point. What do you plan to study or improve next semester?"
    ],
    job: [
      "Thanks for sharing. Can you describe a challenge you solved at work or in a project?",
      "That's helpful. How do you work with teammates when opinions differ?",
      "Good answer. Where do you see yourself growing in the next few years?",
      "Interesting. What skills are you currently improving for your career?"
    ],
    travel: [
      "Great. Imagine you are at the hotel check-in desk — what would you say to the receptionist?",
      "Nice! How would you ask for directions to a famous place in that city?",
      "That sounds fun. What food would you like to try when you travel?",
      "Good. If your flight was delayed, what would you ask the airport staff?"
    ],
    gk: [
      "Interesting opinion. Why do you think that is important?",
      "That's a good point. Can you give an example to support your view?",
      "I see. How does this topic affect people in daily life?",
      "Nice thought. What could be a solution or improvement for this issue?"
    ],
    free: []
  };

  // Gentle grammar-aware reflection when common errors appear
  const corrections = [];
  if (/\bgo\s+to\b.*\byesterday\b|\byesterday\b.*\bgo\b/i.test(lowerMsg)) corrections.push('A small tip: say "went" instead of "go" for yesterday.');
  if (/\bplays\b/i.test(lowerMsg) && /\b(we|i|they|you)\b/i.test(lowerMsg)) corrections.push('A small tip: say "we played" or "we play" (not "we plays").');
  if (/\beated\b/i.test(lowerMsg)) corrections.push('A small tip: the past tense of "eat" is "ate".');
  const correctionPrefix = corrections.length ? corrections[0] + ' ' : '';

  // Pick a mode-specific reply first when relevant
  const pool = (modeReplies[selectedMode] && modeReplies[selectedMode].length) ? modeReplies[selectedMode] : [];
  for (const reply of pool) {
    if (!usedReplies.has(reply)) return correctionPrefix + reply;
  }

  // Keyword/topic replies
  for (const topic of FALLBACK_TOPICS) {
    if (topic.keywords.some(k => lowerMsg.includes(k))) {
      for (const reply of topic.replies) {
        if (!usedReplies.has(reply)) return correctionPrefix + reply;
      }
    }
  }

  // Contextual continuation using the user's message
  const words = String(currentMessage || '').trim().split(/\s+/).slice(-10).join(' ');
  const contextual = [
    `I understand. You said "${words}". Can you tell me more about that?`,
    `That's clear. When you said "${words}", what happened next?`,
    `Thanks for explaining. How did that experience make you feel?`,
    `Good sharing. What did you learn from that situation?`
  ];
  for (const reply of contextual) {
    if (!usedReplies.has(reply)) return correctionPrefix + reply;
  }

  for (const reply of GENERAL_CONTINUATIONS) {
    if (!usedReplies.has(reply)) return correctionPrefix + reply;
  }

  return correctionPrefix + `That's interesting. Can you explain a little more about it?`;
}

module.exports = {
  prepareMessagesForModel,
  generateContextualFallbackReply,
  extractQuestionsAsked
};
