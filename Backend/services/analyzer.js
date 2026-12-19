'use strict';

/**
 * Intelligent transcript evaluator.
 * Evaluates real grammar, vocabulary, fluency, and communication scores from learner transcripts.
 * Uses OpenAI if OPENAI_API_KEY is configured, otherwise uses a rule-based NLP evaluation engine
 * based on actual linguistic metrics (TTR, word complexity, sentence structure, error detection).
 * NEVER produces random scores.
 */

const COMMON_GRAMMAR_RULES = [
  { regex: /\bi\s+am\s+agree\b/i, original: 'I am agree', correction: 'I agree', explanation: "'Agree' is a verb, not an adjective. Say 'I agree' rather than 'I am agree'." },
  { regex: /\b(he|she|it)\s+don't\b/i, original: "he/she don't", correction: "he/she doesn't", explanation: "Third-person singular takes 'does not' or 'doesn't'." },
  { regex: /\b(he|she|it)\s+(go|have|do|like|want|need|play|work|live)\b/i, original: "he/she/it + base verb", correction: "he/she/it + verb-s / has / does", explanation: "Use the '-s' verb form (e.g., 'goes', 'has', 'works') with 'he', 'she', or 'it' in present simple." },
  { regex: /\b(i|we|they|you)\s+is\b/i, original: "I/we/they/you is", correction: "I am / we/they/you are", explanation: "Subject-verb agreement: use 'am' with 'I' and 'are' with 'we', 'they', or 'you'." },
  { regex: /\b(he|she|it)\s+are\b/i, original: "he/she/it are", correction: "he/she/it is", explanation: "Third-person singular subjects take 'is' (or 'was' in past tense), not 'are'." },
  { regex: /\b(we|i|they|you)\s+(plays|goes|likes|wants|works|lives)\b/i, original: "I/we/they + verb-s", correction: "I/we/they + base verb", explanation: "Do not add '-s' to the verb after 'I', 'you', 'we', or 'they'." },
  { regex: /\bmore\s+(better|faster|easier|bigger|smaller)\b/i, original: 'more better/faster', correction: 'better / faster', explanation: "Avoid double comparatives. Use 'better' or 'much better', not 'more better'." },
  { regex: /\bi\s+am\s+living\s+here\s+since\b/i, original: 'I am living here since', correction: 'I have been living here since', explanation: "Use present perfect continuous ('have been living') for actions starting in the past continuing until now." },
  { regex: /\bdiscussed\s+about\b/i, original: 'discussed about', correction: 'discussed', explanation: "'Discuss' is a transitive verb; say 'we discussed the topic', not 'discussed about'." },
  { regex: /\bvery\s+(delicious|exhausted|furious|terrible)\b/i, original: 'very delicious/exhausted', correction: 'absolutely delicious / completely exhausted', explanation: "Extreme adjectives do not pair with 'very'. Use 'absolutely' or use the base word directly." },
  { regex: /\bpeoples\b/i, original: 'peoples', correction: 'people', explanation: "'People' is already plural when referring to human beings." },
  { regex: /\binformations\b/i, original: 'informations', correction: 'information / pieces of information', explanation: "'Information' is an uncountable noun in English." },
  { regex: /\badvices\b/i, original: 'advices', correction: 'advice / pieces of advice', explanation: "'Advice' is uncountable; use 'some advice' or 'a piece of advice'." },
  { regex: /\byesterday\s+i\s+go\b|\b(i|we|they|he|she)\s+go\s+to\b.*\byesterday\b|\byesterday\b.*\b(i|we|they|he|she)\s+go\b/i, original: 'go ... yesterday', correction: 'went ... yesterday', explanation: "Past actions require the past simple tense ('went')." },
  { regex: /\beated\b/i, original: 'eated', correction: 'ate', explanation: "'Eat' is an irregular verb; its simple past tense is 'ate'." },
  { regex: /\bmeeted\b/i, original: 'meeted', correction: 'met', explanation: "'Meet' is an irregular verb; its simple past tense is 'met'." },
  { regex: /\bgoed\b/i, original: 'goed', correction: 'went', explanation: "'Go' is an irregular verb; its simple past tense is 'went'." },
  { regex: /\bbuyed\b/i, original: 'buyed', correction: 'bought', explanation: "'Buy' is an irregular verb; its simple past tense is 'bought'." }
];

const ADVANCED_VOCABULARY_LIST = new Set([
  'articulate', 'collaborate', 'comprehensive', 'consequently', 'crucial', 'demonstrate',
  'elaborate', 'enhance', 'essentially', 'evaluate', 'exemplify', 'facilitate', 'fundamental',
  'furthermore', 'illustrate', 'implement', 'indicate', 'inevitably', 'innovative', 'insightful',
  'methodology', 'nevertheless', 'objective', 'perspective', 'predominantly', 'relevant',
  'significant', 'substantially', 'sufficient', 'thoroughly', 'tremendous', 'ultimately',
  'underlying', 'utilize', 'valuable', 'vital', 'widespread', 'fluency', 'opportunity',
  'challenge', 'experience', 'confident', 'conversation', 'progress', 'achievement'
]);

const BASIC_LONG_WORDS = new Set([
  'yesterday', 'tomorrow', 'morning', 'afternoon', 'evening', 'something', 'anything',
  'everything', 'nothing', 'everyone', 'someone', 'sometimes', 'different', 'important',
  'practice', 'practicing', 'speaking', 'learning', 'because', 'actually', 'probably'
]);

const KNOWN_TYPOS = new Set(['meeted', 'eated', 'goed', 'buyed', 'peoples', 'informations', 'advices']);

function clampScore(n, fallback=50){ const x=Number(n); if(!Number.isFinite(x)) return fallback; return Math.max(0, Math.min(100, Math.round(x))); }

function analyzeTranscriptRuleBased(transcriptText, options = {}) {
  const text = String(transcriptText || '').trim();
  const words = text.toLowerCase().match(/\b[a-z']+\b/g) || [];
  const sentences = text.split(/[.!?]+/).map(s => s.trim()).filter(Boolean);
  const totalWords = words.length;
  const durationSeconds = Math.max(0, Number(options.durationSeconds) || 0);
  const mode = String(options.mode || 'free');
  const avgConfidence = (options.avgConfidence == null) ? null : Math.max(0, Math.min(1, Number(options.avgConfidence)));
  const speakingSeconds = Math.max(1, Number(options.speakingSeconds) || durationSeconds || 1);

  if (totalWords === 0) {
    return {
      overallScore: 0,
      grammarScore: 0,
      vocabularyScore: 0,
      fluencyScore: 0,
      communicationScore: 0,
      pronunciationScore: null,
      pronunciationNote: 'Pronunciation could not be measured because no speech was captured.',
      speakingSpeedWpm: 0,
      sentenceFormationScore: 0,
      mistakes: [],
      vocabularyLearned: [],
      strengths: [],
      improvements: ['Try speaking for a few sentences so we can analyze your English.'],
      summary: 'No speech was detected in this session.',
      recommendedTopic: 'Basic sentence building and daily routines'
    };
  }

  // 1. Vocabulary Score Calculation
  const uniqueWords = new Set(words);
  const typeTokenRatio = uniqueWords.size / totalWords; // 0.0 - 1.0
  const advancedWordsFound = [...uniqueWords].filter(w =>
    !KNOWN_TYPOS.has(w) &&
    !BASIC_LONG_WORDS.has(w) &&
    (ADVANCED_VOCABULARY_LIST.has(w) || w.length > 8)
  );
  const avgWordLen = words.reduce((sum, w) => sum + w.length, 0) / totalWords;

  // Base vocab on diversity and average length
  let vocabScore = Math.min(100, Math.round((typeTokenRatio * 50) + (avgWordLen * 6) + (Math.min(advancedWordsFound.length, 10) * 2.5)));
  vocabScore = Math.max(35, Math.min(98, vocabScore));

  // 2. Grammar Score Calculation & Mistakes Extraction
  const detectedMistakes = [];
  for (const rule of COMMON_GRAMMAR_RULES) {
    if (rule.regex.test(text)) {
      detectedMistakes.push({
        original: rule.original,
        correction: rule.correction,
        explanation: rule.explanation,
        mistakeType: 'grammar'
      });
    }
  }

  // Sentence completeness and punctuation check
  let grammarDeduction = detectedMistakes.length * 8;
  const shortFragmentCount = sentences.filter(s => s.split(/\s+/).length < 3).length;
  if (sentences.length > 0 && (shortFragmentCount / sentences.length) > 0.4) {
    grammarDeduction += 10;
  }
  let grammarScore = Math.max(40, Math.min(98, 92 - grammarDeduction));

  // 3. Fluency Score Calculation
  // Fluency from sentence flow, length variety, total volume spoken
  const avgSentenceLength = sentences.length > 0 ? (totalWords / sentences.length) : 0;
  let fluencyScore = 50;
  if (avgSentenceLength >= 5 && avgSentenceLength <= 20) {
    fluencyScore += 25;
  } else if (avgSentenceLength > 20) {
    fluencyScore += 15; // overly long run-on
  } else {
    fluencyScore += Math.round(avgSentenceLength * 4);
  }

  if (totalWords > 40) fluencyScore += 15;
  else if (totalWords > 20) fluencyScore += 10;
  else if (totalWords > 10) fluencyScore += 5;
  // Penalize very sparse speech for the time spent (hesitation proxy)
  const expectedWords = Math.max(10, (durationSeconds / 60) * 80); // ~80 wpm baseline
  if (durationSeconds >= 30 && totalWords < expectedWords * 0.35) fluencyScore -= 10;
  fluencyScore = Math.max(35, Math.min(96, fluencyScore));

  // Speaking speed (real metric): words per minute based on actual speaking duration
  const speakingSpeedWpm = Math.round((totalWords / speakingSeconds) * 60);

  // Sentence formation score
  let sentenceFormationScore = 55;
  if (sentences.length > 0) {
    const completeSentences = sentences.filter(s => s.split(/\s+/).length >= 4).length;
    const ratio = completeSentences / Math.max(1, sentences.length);
    sentenceFormationScore = Math.round(45 + (ratio * 35) + Math.min(15, avgSentenceLength * 0.8));
  }
  if (shortFragmentCount > 0) sentenceFormationScore -= Math.min(15, shortFragmentCount * 3);
  sentenceFormationScore = clampScore(sentenceFormationScore, 60);

  // 4. Communication Score Calculation
  // Measures expressiveness, elaboration, and engagement
  let communicationScore = Math.round((vocabScore * 0.35) + (fluencyScore * 0.35) + (sentenceFormationScore * 0.1) + (totalWords > 30 ? 20 : totalWords > 15 ? 12 : 5));
  communicationScore = Math.max(35, Math.min(98, communicationScore));

  // 5. Pronunciation score - audio-based when confidence is available; otherwise explicitly unavailable
  let pronunciationScore = null;
  let pronunciationNote = 'Pronunciation score is unavailable because no audio-based confidence signal was provided. Record audio for pronunciation analysis.';
  if (avgConfidence != null && Number.isFinite(avgConfidence)) {
    // avgConfidence expected 0-1 from speech recognition / transcription confidence
    pronunciationScore = clampScore(50 + (avgConfidence * 50));
    pronunciationNote = 'Pronunciation estimated from audio transcription confidence (audio-based signal).';
  }

  // 6. Overall Score Calculation (weighted average). Pronunciation included only when measured.
  const overallScore = pronunciationScore == null
    ? Math.round((grammarScore * 0.25) + (vocabScore * 0.2) + (fluencyScore * 0.2) + (communicationScore * 0.2) + (sentenceFormationScore * 0.15))
    : Math.round((grammarScore * 0.2) + (vocabScore * 0.15) + (fluencyScore * 0.15) + (communicationScore * 0.15) + (sentenceFormationScore * 0.15) + (pronunciationScore * 0.2));

  // Notable vocabulary learned / practiced
  const vocabularyLearned = advancedWordsFound.slice(0, 5).map(word => ({
    word: word.charAt(0).toUpperCase() + word.slice(1),
    context: `Used in practice conversation`,
    meaning: `Expressive English vocabulary word`
  }));

  // Strengths & Improvements
  const strengths = [];
  if (vocabScore >= 70) strengths.push('Good variety of descriptive vocabulary.');
  if (fluencyScore >= 70) strengths.push('Natural sentence rhythm and conversational flow.');
  if (grammarScore >= 75) strengths.push('Solid grammatical structure in responses.');
  if (strengths.length === 0) strengths.push('Actively participated and expressed key ideas clearly.');

  const improvements = [];
  if (detectedMistakes.length > 0) {
    improvements.push(`Review: ${detectedMistakes[0].explanation}`);
  }
  if (avgSentenceLength < 6) {
    improvements.push('Aim to connect your ideas with linking words like "because", "although", or "furthermore".');
  }
  if (vocabScore < 70) {
    improvements.push('Try introducing more precise adjectives and verbs into your answers.');
  }
  if (improvements.length === 0) {
    improvements.push('Continue expanding your idiomatic phrases and professional terminology.');
  }

  // Recommended topic based on weakest score
  let recommendedTopic = 'General conversation and daily reflections';
  const minScore = Math.min(grammarScore, vocabScore, fluencyScore, communicationScore);
  if (minScore === grammarScore) {
    recommendedTopic = 'Tenses & Prepositions: Speaking about past experiences and future plans';
  } else if (minScore === vocabScore) {
    recommendedTopic = 'Expressive Adjectives & Business Vocabulary in Workplace Scenarios';
  } else if (minScore === fluencyScore) {
    recommendedTopic = 'Connecting Thoughts smoothly with Linking Words and Discourse Markers';
  } else {
    recommendedTopic = 'Elaborating on Complex Topics: Defending an Opinion and Giving Examples';
  }

  return {
    overallScore,
    grammarScore,
    vocabularyScore: vocabScore,
    fluencyScore,
    communicationScore,
    pronunciationScore,
    pronunciationNote,
    speakingSpeedWpm,
    sentenceFormationScore,
    mode,
    mistakes: detectedMistakes,
    vocabularyLearned,
    strengths,
    improvements,
    summary: `Practice session evaluated. Overall rating: ${overallScore}/100.${pronunciationScore == null ? ' Pronunciation not measured (no audio confidence).' : ''}`,
    recommendedTopic
  };
}

function isPlaceholderText(str) {
  const s = String(str || '').trim().toLowerCase();
  if (!s || s === '...' || s.length < 2) return true;
  if (/^(short|useful|excellent|sample|example)\s+(tip|overall feedback|feedback|summary|rule|definition|word|phrase|topic)$/.test(s)) return true;
  return /^(short tip|useful tip|topic|1-2 short sentences|strength 1|concrete suggestion 1|2-sentence summary|next practice topic|exact wrong phrase|corrected sentence|simple rule explanation|notable\/improved word|short usage example|concise definition|0-100|wrong phrase|fixed phrase|short rule|useful word|short definition|short overall feedback|practice topic|excellent overall feedback)$/.test(s);
}

function mergeAnalysisResults(parsed, base) {
  const pickScore = (aiVal, baseVal) => {
    const n = Number(aiVal);
    if (!Number.isFinite(n) || n < 15 || n > 99) return baseVal;
    return Math.round(n);
  };

  const ruleMistakes = Array.isArray(base.mistakes) ? base.mistakes : [];
  const aiMistakes = Array.isArray(parsed.mistakes)
    ? parsed.mistakes.filter(m =>
        m &&
        m.original &&
        m.correction &&
        !isPlaceholderText(m.original) &&
        !isPlaceholderText(m.correction) &&
        String(m.original).trim().toLowerCase() !== String(m.correction).trim().toLowerCase()
      )
    : [];
  const seenOrig = new Set(aiMistakes.map(m => String(m.original || '').toLowerCase().trim()));
  const combinedMistakes = [...aiMistakes];
  for (const rm of ruleMistakes) {
    const k = String(rm.original || '').toLowerCase().trim();
    if (!seenOrig.has(k)) {
      combinedMistakes.push(rm);
      seenOrig.add(k);
    }
  }

  const ruleVocab = Array.isArray(base.vocabularyLearned) ? base.vocabularyLearned : [];
  const aiVocab = Array.isArray(parsed.vocabularyLearned)
    ? parsed.vocabularyLearned.filter(v => {
        const w = String(v?.word || (typeof v === 'string' ? v : '')).trim().toLowerCase();
        return w && !isPlaceholderText(w) && !KNOWN_TYPOS.has(w);
      })
    : [];
  const combinedVocab = aiVocab.length ? aiVocab : ruleVocab;

  const validImprovements = Array.isArray(parsed.improvements)
    ? parsed.improvements.filter(s => typeof s === 'string' && !isPlaceholderText(s))
    : [];
  const validStrengths = Array.isArray(parsed.strengths)
    ? parsed.strengths.filter(s => typeof s === 'string' && !isPlaceholderText(s))
    : [];
  const validSummary = parsed.summary && !isPlaceholderText(parsed.summary) ? String(parsed.summary) : base.summary;
  const validTopic = parsed.recommendedTopic && !isPlaceholderText(parsed.recommendedTopic) ? String(parsed.recommendedTopic) : base.recommendedTopic;

  // Ground scores in actual transcript evidence so a lenient local LLM cannot over-score error-heavy transcripts
  const llmGrammar = pickScore(parsed.grammarScore, base.grammarScore);
  const llmVocab = pickScore(parsed.vocabularyScore, base.vocabularyScore);
  const llmFluency = pickScore(parsed.fluencyScore, base.fluencyScore);
  const llmComm = pickScore(parsed.communicationScore, base.communicationScore);
  const llmSent = pickScore(parsed.sentenceFormationScore, base.sentenceFormationScore);

  const grammarCeiling = Math.max(32, 95 - (combinedMistakes.length * 8));
  const groundedGrammar = Math.max(30, Math.min(grammarCeiling, Math.round((base.grammarScore * 0.65) + (llmGrammar * 0.35))));
  const groundedVocab = clampScore(Math.round((base.vocabularyScore * 0.55) + (llmVocab * 0.45)), base.vocabularyScore);
  const groundedFluency = clampScore(Math.round((base.fluencyScore * 0.55) + (llmFluency * 0.45)), base.fluencyScore);
  const groundedComm = clampScore(Math.round((base.communicationScore * 0.55) + (llmComm * 0.45)), base.communicationScore);
  const groundedSent = clampScore(Math.round((base.sentenceFormationScore * 0.55) + (llmSent * 0.45)), base.sentenceFormationScore);

  const merged = {
    overallScore: base.overallScore,
    grammarScore: groundedGrammar,
    vocabularyScore: groundedVocab,
    fluencyScore: groundedFluency,
    communicationScore: groundedComm,
    sentenceFormationScore: groundedSent,
    pronunciationScore: base.pronunciationScore, // strictly from real audio confidence
    pronunciationNote: base.pronunciationNote,
    speakingSpeedWpm: base.speakingSpeedWpm,
    mistakes: combinedMistakes.slice(0, 10),
    vocabularyLearned: combinedVocab.slice(0, 10),
    strengths: validStrengths.length ? validStrengths.slice(0, 5) : base.strengths,
    improvements: validImprovements.length ? validImprovements.slice(0, 5) : base.improvements,
    summary: validSummary.slice(0, 1000),
    recommendedTopic: validTopic.slice(0, 200)
  };
  // Recompute overall strictly without fake pronunciation score unless real audio signal was present
  merged.overallScore = merged.pronunciationScore == null
    ? Math.round((merged.grammarScore * 0.25) + (merged.vocabularyScore * 0.2) + (merged.fluencyScore * 0.2) + (merged.communicationScore * 0.2) + (merged.sentenceFormationScore * 0.15))
    : Math.round((merged.grammarScore * 0.2) + (merged.vocabularyScore * 0.15) + (merged.fluencyScore * 0.15) + (merged.communicationScore * 0.15) + (merged.sentenceFormationScore * 0.15) + (merged.pronunciationScore * 0.2));
  return merged;
}

const { getAiProviderConfig, generateChatCompletion } = require('./aiProvider');

function parseJsonFromLlmText(rawText) {
  const raw = String(rawText || '').trim();
  const jsonStart = raw.indexOf('{');
  const jsonEnd = raw.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd === -1 || jsonEnd <= jsonStart) {
    throw new Error('AI provider returned non-JSON analysis');
  }
  return JSON.parse(raw.slice(jsonStart, jsonEnd + 1));
}

async function analyzeTranscript(transcriptText, options = {}) {
  const text = String(transcriptText || '').trim();
  const base = analyzeTranscriptRuleBased(text, options);
  if (text.length < 10) {
    return base;
  }

  const cfg = getAiProviderConfig();
  if (!cfg.isConfigured || cfg.provider === 'fallback' || cfg.provider === 'unconfigured') {
    return base;
  }

  const systemPrompt = cfg.provider === 'ollama'
    ? `Evaluate the English transcript below. Respond ONLY with valid JSON containing real integer scores (40-95) and real English feedback specific to this learner's text:
Keys: grammarScore, vocabularyScore, fluencyScore, communicationScore, sentenceFormationScore, mistakes ([{original, correction, explanation}]), vocabularyLearned ([{word, meaning}]), improvements ([string]), summary (string describing learner performance), recommendedTopic (string). Never copy key names as values.`
    : `You are an expert English language assessor.
Evaluate the English learner's transcript. You are given text only (not audio) unless an audio-confidence metric is provided separately.
Return JSON ONLY with this schema:
{
  "overallScore": number (0-100 integer),
  "grammarScore": number (0-100 integer),
  "vocabularyScore": number (0-100 integer),
  "fluencyScore": number (0-100 integer),
  "communicationScore": number (0-100 integer),
  "sentenceFormationScore": number (0-100 integer),
  "mistakes": [ { "original": string, "correction": string, "explanation": string, "mistakeType": string } ],
  "vocabularyLearned": [ { "word": string, "context": string, "meaning": string } ],
  "strengths": [string],
  "improvements": [string],
  "summary": string,
  "recommendedTopic": string
}
Rules: base scores only on evidence in the transcript. Never invent random values. Do NOT score pronunciation from text.`;

  try {
    const result = await generateChatCompletion(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: text.slice(0, cfg.provider === 'ollama' ? 2500 : 8000) }
      ],
      {
        maxTokens: cfg.provider === 'ollama' ? 450 : 1000,
        temperature: 0.1,
        jsonMode: cfg.provider === 'openai' || cfg.provider === 'ollama'
      }
    );
    const parsed = parseJsonFromLlmText(result.reply);
    return mergeAnalysisResults(parsed, base);
  } catch (err) {
    console.warn(`AI evaluation (${cfg.provider}) fallback to deterministic NLP analyzer:`, err.message);
    return base;
  }
}

module.exports = {
  analyzeTranscript,
  analyzeTranscriptRuleBased
};
