'use strict';

const KNOWN_PROVIDERS = {
  openai: {
    baseUrl: null,
    defaultModel: 'gpt-4.1-mini',
    keyEnvs: ['AI_API_KEY', 'OPENAI_API_KEY']
  },
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.1-8b-instant',
    keyEnvs: ['AI_API_KEY', 'GROQ_API_KEY', 'OPENAI_API_KEY']
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'meta-llama/llama-3.2-3b-instruct:free',
    keyEnvs: ['AI_API_KEY', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY']
  },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    defaultModel: 'gemini-2.0-flash',
    keyEnvs: ['AI_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY']
  },
  together: {
    baseUrl: 'https://api.together.xyz/v1',
    defaultModel: 'meta-llama/Llama-3.2-3B-Instruct-Turbo',
    keyEnvs: ['AI_API_KEY', 'TOGETHER_API_KEY', 'OPENAI_API_KEY']
  }
};

let openAiQuotaCooldownUntil = 0;

function isProductionEnv() {
  return String(process.env.NODE_ENV || '').toLowerCase().trim() === 'production';
}

function isLocalHostname(url) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(String(url || '').trim());
}

function firstNonEmptyEnv(names) {
  for (const name of names) {
    const val = String(process.env[name] || '').trim();
    if (val) return val;
  }
  return '';
}

function isQuotaError(err) {
  const msg = String(err?.message || '');
  return err?.status === 429 ||
    err?.code === 'insufficient_quota' ||
    /insufficient_quota|credit_balance|billing|quota|no credits remaining|rate limit/i.test(msg);
}

function isConfigOrAvailabilityError(err) {
  const msg = String(err?.message || '');
  return /No working LLM provider|not configured|AI_API_KEY|AI_BASE_URL|OPENAI_API_KEY|Ollama|Cannot reach|ENOTFOUND|ECONNREFUSED|unreachable/i.test(msg);
}

function normalizeProviderName(raw) {
  const p = String(raw || 'auto').toLowerCase().trim();
  if (p === 'compatible' || p === 'custom') return 'openai_compatible';
  return p || 'auto';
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
  const genericApiKey = firstNonEmptyEnv(['AI_API_KEY', 'OPENAI_API_KEY']);
  const openaiKey = firstNonEmptyEnv(['OPENAI_API_KEY', 'AI_API_KEY']);
  const openaiModel = String(process.env.OPENAI_MODEL || process.env.AI_MODEL || 'gpt-4.1-mini').trim();
  const customModel = String(process.env.AI_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini').trim();

  let provider = requested;
  if (provider === 'auto') {
    if (customBaseUrl && genericApiKey) {
      provider = 'openai_compatible';
    } else if (!isProd && localOllamaConfigured) {
      provider = 'ollama';
    } else if (isProd && remoteOllamaConfigured) {
      provider = 'ollama';
    } else if (process.env.GROQ_API_KEY) {
      provider = 'groq';
    } else if (process.env.OPENROUTER_API_KEY) {
      provider = 'openrouter';
    } else if (process.env.GEMINI_API_KEY) {
      provider = 'gemini';
    } else if (openaiKey) {
      provider = 'openai';
    } else if (!isProd) {
      provider = 'ollama';
    } else {
      provider = 'unconfigured';
    }
  }

  let resolvedModel = customModel;
  let resolvedApiKey = genericApiKey;
  let resolvedBaseUrl = customBaseUrl || null;

  if (KNOWN_PROVIDERS[provider]) {
    const spec = KNOWN_PROVIDERS[provider];
    resolvedApiKey = firstNonEmptyEnv(spec.keyEnvs);
    resolvedBaseUrl = customBaseUrl || spec.baseUrl;
    resolvedModel = String(
      process.env.AI_MODEL ||
      (provider === 'openai' ? process.env.OPENAI_MODEL : '') ||
      spec.defaultModel
    ).trim();
  } else if (provider === 'ollama') {
    resolvedModel = ollamaModel;
    resolvedBaseUrl = ollamaUrl || null;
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
    hasOpenAI: !!process.env.OPENAI_API_KEY && Date.now() >= openAiQuotaCooldownUntil,
    rawHasOpenAI: !!process.env.OPENAI_API_KEY,
    ollamaUrl: ollamaUrl || null,
    ollamaModel,
    openaiModel,
    genericBaseUrl: customBaseUrl || null,
    genericApiKey,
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
    throw new Error(`${provider.toUpperCase()} API key is not configured. Set AI_API_KEY (or OPENAI_API_KEY).`);
  }

  const OpenAI = (await import('openai')).default;
  const clientConfig = { apiKey };
  if (baseURL) clientConfig.baseURL = baseURL;
  const defaultHeaders = getClientHeadersForProvider(provider);
  if (defaultHeaders) clientConfig.defaultHeaders = defaultHeaders;

  const client = new OpenAI(clientConfig);
  const payload = {
    model,
    messages,
    temperature
  };

  // Standard OpenAI supports max_completion_tokens; most third-party compatible endpoints use max_tokens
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
      'Configure a hosted AI provider (AI_PROVIDER=groq|openrouter|openai|gemini, AI_API_KEY, AI_MODEL).'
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

async function generateChatCompletion(messages, options = {}) {
  const cfg = getAiProviderConfig();
  const { maxTokens = 350, temperature = 0.7, jsonMode = false } = options;

  if (cfg.provider === 'fallback') {
    return { reply: '', provider: 'fallback', model: null, fallback: true };
  }

  if (cfg.provider === 'ollama') {
    return await runOllamaChat(messages, cfg, { maxTokens, temperature, jsonMode });
  }

  if (cfg.provider === 'openai_compatible') {
    if (!cfg.genericBaseUrl) throw new Error('AI_BASE_URL is not configured for openai_compatible provider.');
    if (!cfg.resolvedApiKey) throw new Error('AI_API_KEY is not configured for openai_compatible provider.');
    return await runOpenAICompatibleChat(messages, {
      provider: 'openai_compatible',
      apiKey: cfg.resolvedApiKey,
      baseURL: cfg.genericBaseUrl,
      model: cfg.resolvedModel,
      maxTokens,
      temperature,
      jsonMode
    });
  }

  if (KNOWN_PROVIDERS[cfg.provider]) {
    try {
      return await runOpenAICompatibleChat(messages, {
        provider: cfg.provider,
        apiKey: cfg.resolvedApiKey,
        baseURL: cfg.resolvedBaseUrl,
        model: cfg.resolvedModel,
        maxTokens,
        temperature,
        jsonMode
      });
    } catch (err) {
      if (cfg.provider === 'openai' && isQuotaError(err)) {
        openAiQuotaCooldownUntil = Date.now() + 10 * 60 * 1000;
      }
      throw new Error(`${cfg.provider} provider failed: ${err.message}`);
    }
  }

  // Unconfigured or explicit auto fallthrough without a working key
  throw new Error(
    cfg.isProd
      ? 'No production AI provider is configured. Set AI_PROVIDER (openai, groq, openrouter, gemini, or openai_compatible), AI_API_KEY, and AI_MODEL in your backend environment.'
      : 'No working LLM provider is configured. Set AI_PROVIDER=ollama (with Ollama running locally) or configure AI_PROVIDER / AI_API_KEY / AI_MODEL.'
  );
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
  isQuotaError,
  isConfigOrAvailabilityError,
  getAiProviderConfig,
  generateChatCompletion,
  getQuotaCooldownUntil,
  setOpenAiQuotaCooldown
};
