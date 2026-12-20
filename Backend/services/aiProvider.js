'use strict';

const KNOWN_PROVIDERS = {
  openai: {
    baseUrl: null,
    defaultModel: 'gpt-4.1-mini',
    modelEnv: 'OPENAI_MODEL',
    keyEnvs: ['OPENAI_API_KEY', 'AI_API_KEY'],
    nativeKeyEnv: 'OPENAI_API_KEY'
  },
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.1-8b-instant',
    modelEnv: 'GROQ_MODEL',
    keyEnvs: ['GROQ_API_KEY', 'AI_API_KEY'],
    nativeKeyEnv: 'GROQ_API_KEY'
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'meta-llama/llama-3.2-3b-instruct:free',
    modelEnv: 'OPENROUTER_MODEL',
    keyEnvs: ['OPENROUTER_API_KEY', 'AI_API_KEY'],
    nativeKeyEnv: 'OPENROUTER_API_KEY'
  },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    defaultModel: 'gemini-2.0-flash',
    modelEnv: 'GEMINI_MODEL',
    keyEnvs: ['GEMINI_API_KEY', 'AI_API_KEY'],
    nativeKeyEnv: 'GEMINI_API_KEY'
  },
  together: {
    baseUrl: 'https://api.together.xyz/v1',
    defaultModel: 'meta-llama/Llama-3.2-3B-Instruct-Turbo',
    modelEnv: 'TOGETHER_MODEL',
    keyEnvs: ['TOGETHER_API_KEY', 'AI_API_KEY'],
    nativeKeyEnv: 'TOGETHER_API_KEY'
  }
};

const HOSTED_FAILOVER_ORDER = ['groq', 'openrouter', 'gemini', 'together', 'openai', 'openai_compatible'];

let openAiQuotaCooldownUntil = 0;

function isProductionEnv() {
  return String(process.env.NODE_ENV || '').toLowerCase().trim() === 'production';
}

function isLocalHostname(url) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(String(url || '').trim());
}

function sanitizeApiKey(raw) {
  let v = String(raw || '').trim();
  const stripQuotes = s => ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
    ? s.slice(1, -1).trim()
    : s;
  v = stripQuotes(v);
  v = v.replace(/^Bearer\s+/i, '').trim();
  v = stripQuotes(v);
  return v;
}

function isPlaceholderKey(raw) {
  const v = sanitizeApiKey(raw);
  if (!v || v.length < 10 || /\s/.test(v)) return true;
  return /^(your_|replace_with_|paste_|example_|dummy|test_placeholder|changeme|none|null|undefined|<[^>]+>|x{6,})/i.test(v);
}

function validateKeyForProvider(provider, rawKey) {
  const key = sanitizeApiKey(rawKey);
  if (!key) {
    return { valid: false, key: '', reason: `${provider.toUpperCase()} API key is missing.` };
  }
  if (isPlaceholderKey(key)) {
    return { valid: false, key: '', reason: `${provider.toUpperCase()} API key appears to be a placeholder or malformed value.` };
  }
  if (provider === 'groq') {
    if (/^sk-(?!or-)/i.test(key)) {
      return { valid: false, key: '', reason: 'GROQ provider received an OpenAI-style key (sk-...). Set GROQ_API_KEY to a Groq key starting with gsk_.' };
    }
    if (/^AIza/i.test(key)) {
      return { valid: false, key: '', reason: 'GROQ provider received a Google Gemini key (AIza...). Set GROQ_API_KEY to a Groq key starting with gsk_.' };
    }
  }
  if (provider === 'openai' && /^gsk_/i.test(key)) {
    return { valid: false, key: '', reason: 'OpenAI provider received a Groq key (gsk_...). Set OPENAI_API_KEY to an OpenAI key.' };
  }
  if (provider === 'gemini' && /^(gsk_|sk-)/i.test(key)) {
    return { valid: false, key: '', reason: 'Gemini provider received a non-Gemini key format.' };
  }
  return { valid: true, key, reason: null };
}

function scrubSensitiveStrings(text) {
  return String(text || '')
    .replace(/\b(gsk_[A-Za-z0-9_-]{8,})\b/g, 'gsk_[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, 'sk-[REDACTED]')
    .replace(/\b(AIza[A-Za-z0-9_-]{8,})\b/g, 'AIza[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
}

function firstValidKeyFromEnvs(provider, envNames) {
  let firstError = null;
  for (const envName of envNames) {
    const raw = process.env[envName];
    if (!raw || !String(raw).trim()) continue;
    const check = validateKeyForProvider(provider, raw);
    if (check.valid) {
      return { key: check.key, envName, error: null };
    }
    if (!firstError) firstError = `${envName}: ${check.reason}`;
  }
  return { key: '', envName: null, error: firstError };
}

function isAuthError(err) {
  const msg = String(err?.message || '');
  return err?.status === 401 ||
    err?.status === 403 ||
    err?.code === 'invalid_api_key' ||
    /401|invalid api key|invalid_api_key|incorrect api key|authentication|unauthorized|missing or placeholder/i.test(msg);
}

function isQuotaError(err) {
  const msg = String(err?.message || '');
  return err?.status === 429 ||
    err?.code === 'insufficient_quota' ||
    /insufficient_quota|credit_balance|billing|quota|no credits remaining|rate limit/i.test(msg);
}

function isConfigOrAvailabilityError(err) {
  const msg = String(err?.message || '');
  return isAuthError(err) ||
    /No working LLM provider|No production AI provider|not configured|AI_API_KEY|AI_BASE_URL|OPENAI_API_KEY|GROQ_API_KEY|Ollama|Cannot reach|ENOTFOUND|ECONNREFUSED|unreachable|placeholder/i.test(msg);
}

function normalizeProviderName(raw) {
  const p = String(raw || 'auto').toLowerCase().trim();
  if (p === 'compatible' || p === 'custom') return 'openai_compatible';
  return p || 'auto';
}

function resolveProviderSpec(provider, isPrimary, customBaseUrl) {
  if (provider === 'openai_compatible') {
    const keyRes = firstValidKeyFromEnvs('openai_compatible', ['AI_API_KEY']);
    return {
      provider: 'openai_compatible',
      baseUrl: customBaseUrl || null,
      apiKey: keyRes.key,
      keySource: keyRes.envName,
      keyError: !customBaseUrl ? 'AI_BASE_URL is not configured.' : keyRes.error,
      model: sanitizeApiKey(process.env.AI_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini')
    };
  }

  const spec = KNOWN_PROVIDERS[provider];
  if (!spec) return null;

  // For the primary provider, allow generic AI_API_KEY if native key isn't set.
  // For failover providers, strictly require their own native key env (avoid reusing broken generic AI_API_KEY).
  const keyEnvs = isPrimary ? spec.keyEnvs : [spec.nativeKeyEnv];
  const keyRes = firstValidKeyFromEnvs(provider, keyEnvs);
  const model = isPrimary
    ? String(process.env.AI_MODEL || process.env[spec.modelEnv] || spec.defaultModel).trim()
    : String(process.env[spec.modelEnv] || spec.defaultModel).trim();

  // Only use generic AI_BASE_URL for openai_compatible; known providers keep their dedicated endpoint
  const providerBaseEnv = process.env[`${provider.toUpperCase()}_BASE_URL`];
  const resolvedUrl = providerBaseEnv ? String(providerBaseEnv).trim().replace(/\/$/, '') : spec.baseUrl;

  return {
    provider,
    baseUrl: resolvedUrl,
    apiKey: keyRes.key,
    keySource: keyRes.envName,
    keyError: keyRes.error,
    model
  };
}

function getAvailableHostedProviders(primaryProvider, customBaseUrl) {
  const list = [];
  for (const name of HOSTED_FAILOVER_ORDER) {
    const resolved = resolveProviderSpec(name, name === primaryProvider, customBaseUrl);
    if (!resolved) continue;
    if (name === 'openai_compatible' && !resolved.baseUrl) continue;
    if (resolved.apiKey) list.push(resolved.provider);
  }
  return list;
}

function getAiProviderConfig() {
  const isProd = isProductionEnv();
  const requested = normalizeProviderName(process.env.AI_PROVIDER);

  const explicitOllamaUrl = String(process.env.OLLAMA_BASE_URL || process.env.OLLAMA_URL || '').trim().replace(/\/$/, '');
  const ollamaUrl = explicitOllamaUrl || (isProd ? '' : 'http://127.0.0.1:11434');
  const ollamaModel = String(process.env.OLLAMA_MODEL || process.env.AI_MODEL || 'llama3.2:1b').trim();
  const remoteOllamaConfigured = !!(explicitOllamaUrl && !isLocalHostname(explicitOllamaUrl));
  const localOllamaConfigured = !!(!isProd && (explicitOllamaUrl || process.env.OLLAMA_MODEL));

  const customBaseUrl = String(process.env.AI_BASE_URL || '').trim().replace(/\/$/, '');
  const openaiModel = String(process.env.OPENAI_MODEL || process.env.AI_MODEL || 'gpt-4.1-mini').trim();
  const customModel = String(process.env.AI_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini').trim();

  const validGeneric = firstValidKeyFromEnvs('openai_compatible', ['AI_API_KEY']);
  const validGroq = firstValidKeyFromEnvs('groq', ['GROQ_API_KEY']);
  const validOpenRouter = firstValidKeyFromEnvs('openrouter', ['OPENROUTER_API_KEY']);
  const validGemini = firstValidKeyFromEnvs('gemini', ['GEMINI_API_KEY']);
  const validTogether = firstValidKeyFromEnvs('together', ['TOGETHER_API_KEY']);
  const validOpenAI = firstValidKeyFromEnvs('openai', ['OPENAI_API_KEY']);

  let provider = requested;
  if (provider === 'auto') {
    if (customBaseUrl && validGeneric.key) {
      provider = 'openai_compatible';
    } else if (!isProd && localOllamaConfigured) {
      provider = 'ollama';
    } else if (isProd && remoteOllamaConfigured) {
      provider = 'ollama';
    } else if (validGroq.key) {
      provider = 'groq';
    } else if (validOpenRouter.key) {
      provider = 'openrouter';
    } else if (validGemini.key) {
      provider = 'gemini';
    } else if (validTogether.key) {
      provider = 'together';
    } else if (validOpenAI.key || (!customBaseUrl && validGeneric.key)) {
      provider = 'openai';
    } else if (!isProd) {
      provider = 'ollama';
    } else {
      provider = 'unconfigured';
    }
  }

  let resolvedModel = customModel;
  let resolvedApiKey = validGeneric.key;
  let resolvedBaseUrl = customBaseUrl || null;
  let keyValidationError = null;
  let resolvedKeySource = validGeneric.envName;

  if (KNOWN_PROVIDERS[provider] || provider === 'openai_compatible') {
    const spec = resolveProviderSpec(provider, true, customBaseUrl);
    resolvedApiKey = spec.apiKey;
    resolvedBaseUrl = spec.baseUrl;
    resolvedModel = spec.model;
    keyValidationError = spec.keyError;
    resolvedKeySource = spec.keySource;
  } else if (provider === 'ollama') {
    resolvedModel = ollamaModel;
    resolvedBaseUrl = ollamaUrl || null;
  }

  const availableProviders = getAvailableHostedProviders(provider, customBaseUrl);
  if ((!isProd && ollamaUrl) || (isProd && remoteOllamaConfigured)) {
    availableProviders.push('ollama');
  }

  const isConfigured =
    provider === 'fallback' ||
    (provider === 'ollama' && !!ollamaUrl && (!isProd || !isLocalHostname(ollamaUrl))) ||
    (provider === 'openai_compatible' && !!customBaseUrl && !!resolvedApiKey) ||
    (!!KNOWN_PROVIDERS[provider] && !!resolvedApiKey);

  return {
    isProd,
    requested,
    provider,
    isConfigured,
    keyValidationError,
    resolvedKeySource,
    availableProviders,
    hasOpenAI: !!validOpenAI.key && Date.now() >= openAiQuotaCooldownUntil,
    rawHasOpenAI: !!validOpenAI.key,
    hasGroq: !!validGroq.key,
    hasOpenRouter: !!validOpenRouter.key,
    hasGemini: !!validGemini.key,
    ollamaUrl: ollamaUrl || null,
    ollamaModel,
    openaiModel,
    genericBaseUrl: customBaseUrl || null,
    genericApiKey: validGeneric.key,
    genericModel: customModel,
    resolvedBaseUrl,
    resolvedApiKey,
    resolvedModel
  };
}

function getClientHeadersForProvider(provider) {
  if (provider === 'openrouter') {
    return {
      'HTTP-Referer': String(process.env.CLIENT_ORIGIN || 'https://speakmate-ai.vercel.app').split(',')[0].trim(),
      'X-Title': 'SpeakMate AI'
    };
  }
  return undefined;
}

async function runOpenAICompatibleChat(messages, options = {}) {
  const {
    provider = 'openai',
    apiKey,
    baseURL = null,
    model,
    maxTokens = 350,
    temperature = 0.7,
    jsonMode = false
  } = options;

  if (!apiKey) {
    throw new Error(`${provider.toUpperCase()} API key is not configured.`);
  }

  const OpenAI = (await import('openai')).default;
  const clientConfig = { apiKey, timeout: 30000 };
  if (baseURL) clientConfig.baseURL = baseURL;
  const defaultHeaders = getClientHeadersForProvider(provider);
  if (defaultHeaders) clientConfig.defaultHeaders = defaultHeaders;

  const client = new OpenAI(clientConfig);
  const payload = {
    model,
    messages,
    temperature
  };

  if (provider === 'openai' && !baseURL) {
    payload.max_completion_tokens = maxTokens;
  } else {
    payload.max_tokens = maxTokens;
  }
  if (jsonMode) {
    payload.response_format = { type: 'json_object' };
  }

  const result = await client.chat.completions.create(payload);
  const reply = result.choices?.[0]?.message?.content?.trim();
  if (!reply) throw new Error('Empty AI response');
  return { reply, provider, model };
}

async function runOllamaChat(messages, cfg, options = {}) {
  const { maxTokens = 260, temperature = 0.7, jsonMode = false } = options;

  if (!cfg.ollamaUrl || (cfg.isProd && isLocalHostname(cfg.ollamaUrl))) {
    throw new Error(
      'Local Ollama (127.0.0.1:11434) is not available in production hosting. ' +
      'Configure a hosted AI provider (AI_PROVIDER=groq|openrouter|openai|gemini, GROQ_API_KEY / AI_API_KEY, AI_MODEL).'
    );
  }

  try {
    const body = {
      model: cfg.ollamaModel,
      messages,
      keep_alive: '15m',
      stream: false,
      options: { temperature, num_predict: maxTokens }
    };
    if (jsonMode) body.format = 'json';

    const native = await fetch(`${cfg.ollamaUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(45000),
      body: JSON.stringify(body)
    });
    if (native.ok) {
      const data = await native.json();
      const reply = (data.message?.content || data.response || '').trim();
      if (!reply) throw new Error('Empty Ollama response');
      return { reply, provider: 'ollama', model: cfg.ollamaModel };
    }

    const v1Body = {
      model: cfg.ollamaModel,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: false
    };
    const resp = await fetch(`${cfg.ollamaUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(45000),
      body: JSON.stringify(v1Body)
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`Ollama returned HTTP ${resp.status}: ${txt.slice(0, 200)}`);
    }
    const data = await resp.json();
    const reply = data.choices?.[0]?.message?.content?.trim();
    if (!reply) throw new Error('Empty Ollama response');
    return { reply, provider: 'ollama', model: cfg.ollamaModel };
  } catch (err) {
    const detail = err?.cause?.code || err?.cause?.message || err?.message || 'Unknown Ollama error';
    throw new Error(`Cannot reach Ollama at ${cfg.ollamaUrl} (${detail})`);
  }
}

async function tryCandidateProvider(candidate, cfg, messages, options) {
  const { maxTokens = 350, temperature = 0.7, jsonMode = false } = options;

  if (candidate.provider === 'ollama') {
    return await runOllamaChat(messages, cfg, { maxTokens: Math.min(maxTokens, 260), temperature, jsonMode });
  }
  if (candidate.provider === 'openai' && Date.now() < openAiQuotaCooldownUntil) {
    throw new Error('openai temporarily skipped after quota exhaustion (cooldown)');
  }
  try {
    return await runOpenAICompatibleChat(messages, {
      provider: candidate.provider,
      apiKey: candidate.apiKey,
      baseURL: candidate.baseUrl,
      model: candidate.model,
      maxTokens,
      temperature,
      jsonMode
    });
  } catch (err) {
    if (candidate.provider === 'openai' && isQuotaError(err)) {
      openAiQuotaCooldownUntil = Date.now() + 10 * 60 * 1000;
    }
    const cleanMsg = scrubSensitiveStrings(err?.message || 'Request failed');
    const wrapped = new Error(`${candidate.provider} provider failed: ${cleanMsg}`);
    wrapped.status = err?.status;
    wrapped.code = err?.code;
    throw wrapped;
  }
}

function buildProviderCandidates(cfg) {
  const customBaseUrl = cfg.genericBaseUrl || '';
  const candidates = [];
  const seen = new Set();

  const pushHosted = (name, isPrimary) => {
    if (seen.has(name)) return;
    const spec = resolveProviderSpec(name, isPrimary, customBaseUrl);
    if (!spec) return;
    if (name === 'openai_compatible' && !spec.baseUrl) return;
    if (!spec.apiKey) return;
    seen.add(name);
    candidates.push(spec);
  };

  if (cfg.provider === 'ollama') {
    seen.add('ollama');
    candidates.push({ provider: 'ollama' });
  } else if (cfg.provider !== 'unconfigured') {
    pushHosted(cfg.provider, true);
  }

  // Only allow failover to other real configured LLM providers (never fake/rule-based fallback).
  // Note: if AI_PROVIDER=ollama in production with no remote URL, preserve explicit error before trying anything only when no hosted keys exist.
  for (const alt of HOSTED_FAILOVER_ORDER) {
    pushHosted(alt, false);
  }

  const allowOllamaAlt = cfg.isProd
    ? !!(cfg.ollamaUrl && !isLocalHostname(cfg.ollamaUrl))
    : !!cfg.ollamaUrl;
  if (allowOllamaAlt && !seen.has('ollama') && cfg.requested === 'auto') {
    seen.add('ollama');
    candidates.push({ provider: 'ollama' });
  }

  return candidates;
}

async function generateChatCompletion(messages, options = {}) {
  const cfg = getAiProviderConfig();

  if (cfg.provider === 'fallback') {
    return { reply: '', provider: 'fallback', model: null, fallback: true };
  }

  const candidates = buildProviderCandidates(cfg);
  if (candidates.length === 0) {
    if (cfg.provider === 'ollama' && cfg.isProd) {
      throw new Error(
        'Local Ollama (127.0.0.1:11434) is not available in production hosting. ' +
        'Configure a hosted AI provider (AI_PROVIDER=groq|openrouter|openai|gemini, GROQ_API_KEY / AI_API_KEY, AI_MODEL).'
      );
    }
    const hint = cfg.keyValidationError ? ` (${scrubSensitiveStrings(cfg.keyValidationError)})` : '';
    throw new Error(
      cfg.isProd
        ? `No valid production AI provider is configured${hint}. Set AI_PROVIDER (groq, openrouter, openai, gemini, or openai_compatible), a valid API key (e.g. GROQ_API_KEY or AI_API_KEY), and AI_MODEL in your backend environment.`
        : `No working LLM provider is configured${hint}. Set AI_PROVIDER=ollama (with Ollama running locally) or configure a valid API key.`
    );
  }

  const errors = [];
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    try {
      const res = await tryCandidateProvider(candidate, cfg, messages, options);
      if (i > 0) {
        console.warn(`AI primary provider unavailable; served response via configured alternative '${candidate.provider}'.`);
      }
      return res;
    } catch (err) {
      const safeMsg = scrubSensitiveStrings(err.message);
      errors.push(safeMsg);
      const hasNext = i < candidates.length - 1;
      if (hasNext) {
        console.warn(`AI provider '${candidate.provider}' failed (${safeMsg}). Trying next configured provider...`);
      }
    }
  }

  const combined = scrubSensitiveStrings(errors.join(' | '));
  const finalErr = new Error(combined);
  if (errors.every(e => /401|invalid api key|invalid_api_key|incorrect api key|authentication/i.test(e))) {
    finalErr.status = 401;
    finalErr.code = 'invalid_api_key';
  }
  throw finalErr;
}

function getQuotaCooldownUntil() {
  return openAiQuotaCooldownUntil;
}

function setOpenAiQuotaCooldown(ms = 10 * 60 * 1000) {
  openAiQuotaCooldownUntil = Date.now() + ms;
}

module.exports = {
  KNOWN_PROVIDERS,
  isProductionEnv,
  isLocalHostname,
  sanitizeApiKey,
  isPlaceholderKey,
  validateKeyForProvider,
  scrubSensitiveStrings,
  isAuthError,
  isQuotaError,
  isConfigOrAvailabilityError,
  getAiProviderConfig,
  generateChatCompletion,
  getQuotaCooldownUntil,
  setOpenAiQuotaCooldown
};
