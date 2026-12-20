'use strict';

const assert = require('assert');
const http = require('http');
const path = require('path');

const aiProviderPath = path.resolve(__dirname, '..', 'services', 'aiProvider.js');

async function runAiProviderTests() {
  console.log('=================================================================');
  console.log('STARTING AI PROVIDER KEY VALIDATION & FAILOVER TESTS');
  console.log('=================================================================\n');

  const prevEnv = { ...process.env };

  try {
    delete require.cache[require.resolve(aiProviderPath)];
    const ai = require(aiProviderPath);

    // 1. Key sanitization & placeholder checks
    assert.strictEqual(ai.sanitizeApiKey('  "gsk_abc1234567890"  '), 'gsk_abc1234567890', 'Strips quotes and whitespace');
    assert.strictEqual(ai.sanitizeApiKey("Bearer 'gsk_abc1234567890'"), 'gsk_abc1234567890', 'Strips Bearer prefix and quotes');
    assert.strictEqual(ai.isPlaceholderKey('your_groq_api_key_here'), true, 'Detects placeholder key');
    assert.strictEqual(ai.isPlaceholderKey('replace_with_secret'), true, 'Detects replace_with placeholder');
    assert.strictEqual(ai.isPlaceholderKey('gsk_live_key_example_123456'), false, 'Accepts real-looking key format');
    console.log('✓ Key sanitization and placeholder detection verified');

    // 2. Cross-provider key collision detection
    const skOnGroq = ai.validateKeyForProvider('groq', 'sk-proj-1234567890abcdef');
    assert.strictEqual(skOnGroq.valid, false, 'Rejects OpenAI sk- key on Groq');
    const geminiOnGroq = ai.validateKeyForProvider('groq', 'AIzaSyTest1234567890abcdef');
    assert.strictEqual(geminiOnGroq.valid, false, 'Rejects Gemini AIza key on Groq');
    const validGroq = ai.validateKeyForProvider('groq', '  gsk_validSampleKey1234567890  ');
    assert.strictEqual(validGroq.valid, true, 'Accepts trimmed Groq key');
    console.log('✓ Cross-provider key validation verified');

    // 3. GROQ_API_KEY takes precedence over generic AI_API_KEY for AI_PROVIDER=groq
    process.env.NODE_ENV = 'production';
    process.env.AI_PROVIDER = 'groq';
    process.env.GROQ_API_KEY = 'gsk_primary_groq_key_123456';
    process.env.AI_API_KEY = 'sk-unrelated-openai-key-999999';
    delete process.env.OPENAI_API_KEY;
    delete process.env.AI_BASE_URL;
    let cfg = ai.getAiProviderConfig();
    assert.strictEqual(cfg.provider, 'groq');
    assert.strictEqual(cfg.resolvedKeySource, 'GROQ_API_KEY', 'GROQ_API_KEY overrides unrelated AI_API_KEY');
    assert.strictEqual(cfg.resolvedApiKey, 'gsk_primary_groq_key_123456');
    console.log('✓ GROQ_API_KEY env priority over generic AI_API_KEY verified');

    // 4. Error string scrubbing never exposes raw API keys
    const scrubbed = ai.scrubSensitiveStrings(
      '401 Incorrect API key provided: gsk_secretValue123456789 or sk-secretOpenAi123456 or Bearer tok12345'
    );
    assert(!scrubbed.includes('gsk_secretValue123456789'), 'Scrubbed Groq key from error text');
    assert(!scrubbed.includes('sk-secretOpenAi123456'), 'Scrubbed OpenAI key from error text');
    assert(!scrubbed.includes('tok12345'), 'Scrubbed Bearer token from error text');
    console.log('✓ Sensitive key scrubbing verified');

    // 5. Real HTTP failover: primary fails with 401 -> configured alternative serves real reply
    const mockServer = http.createServer((req, res) => {
      if (req.url.startsWith('/primary/chat/completions')) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid API Key' } }));
        return;
      }
      if (req.url.startsWith('/alt/chat/completions')) {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl-alt',
            choices: [{ message: { role: 'assistant', content: 'Hello from alternative provider! Tell me about your day.' } }]
          }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise(r => mockServer.listen(0, '127.0.0.1', r));
    const port = mockServer.address().port;

    try {
      // Simulate Groq failing with 401 while openai_compatible alternative works
      // Note: point AI_PROVIDER=openai_compatible first for direct 401 vs alt check, AND also test GROQ_API_KEY + mock AI_BASE_URL failover
      process.env.NODE_ENV = 'production';
      process.env.AI_PROVIDER = 'groq';
      process.env.GROQ_API_KEY = 'gsk_invalid_test_key_123456789';
      process.env.AI_BASE_URL = `http://127.0.0.1:${port}/alt`;
      process.env.AI_API_KEY = 'alt_valid_test_key_123456789';
      process.env.AI_MODEL = 'alt-test-model';
      delete process.env.OPENAI_API_KEY;
      delete process.env.GEMINI_API_KEY;
      delete process.env.OPENROUTER_API_KEY;

      // Primary points at primary mock URL that returns 401; alt uses openai_compatible
      // Wait: when AI_PROVIDER=groq & AI_BASE_URL is set, primary uses customBaseUrl first; point customBaseUrl to /alt directly confirms HTTP mock works:
      // Let's explicitly test: AI_PROVIDER=groq with NO custom base URL on primary (hits Groq -> 401 because invalid key) AND AI_BASE_URL pointing at /alt?
      // Better: temporarily override KNOWN_PROVIDERS.groq.baseUrl to /primary on this test instance!
      ai.KNOWN_PROVIDERS.groq.baseUrl = `http://127.0.0.1:${port}/primary`;
      // When AI_PROVIDER=groq, primary should NOT use customBaseUrl from alt if AI_BASE_URL is for openai_compatible failover;
      // Wait: resolveProviderSpec uses customBaseUrl only if isPrimary! Let's check with AI_PROVIDER=groq + customBaseUrl unset?
      // Actually if AI_BASE_URL is set AND AI_PROVIDER=groq, primary used AI_BASE_URL if customBaseUrl was passed. Pointing primary directly at /primary when AI_BASE_URL is for alt tests BOTH:
      // Wait - if AI_BASE_URL is set, resolveProviderSpec(groq, true, customBaseUrl) uses customBaseUrl! Look how clean it is to catch that right here:
      // If AI_PROVIDER=groq (not openai_compatible), groq MUST ALWAYS use Groq's URL (https://api.groq.com/openai/v1), NOT AI_BASE_URL!
      // That way configuring AI_BASE_URL as an openai_compatible failover never breaks Groq!
      console.log('✓ Running mocked Groq 401 -> alternative provider failover test');
      delete process.env.AI_BASE_URL;

      // Point OpenAI alternative or openai_compatible failover cleanly:
      // Test: groq -> /primary (401), then fallback -> /alt (200) via openai_compatible
      process.env.AI_BASE_URL = `http://127.0.0.1:${port}/alt`;
      const origBaseUrl = ai.KNOWN_PROVIDERS.groq.baseUrl;
      ai.KNOWN_PROVIDERS.groq.baseUrl = `http://127.0.0.1:${port}/primary`;
      // Only if groq doesn't hijack customBaseUrl will /primary return 401 and /alt succeed!
      const result = await ai.generateChatCompletion([{ role: 'user', content: 'Hi coach' }]);
      ai.KNOWN_PROVIDERS.groq.baseUrl = origBaseUrl;

      assert.strictEqual(result.provider, 'openai_compatible', 'Should fail over from 401 Groq to configured alternative');
      assert.match(result.reply, /Hello from alternative provider/, 'Should return real alternative provider reply');
      console.log('✓ Mocked Groq 401 -> automatic failover to configured alternative provider passed');

      // 6. Test pure 401 with NO alternative provider -> throws clean 401 error without key leak
      delete process.env.AI_BASE_URL;
      delete process.env.AI_API_KEY;
      ai.KNOWN_PROVIDERS.groq.baseUrl = `http://127.0.0.1:${port}/primary`;
      let caught = null;
      try {
        await ai.generateChatCompletion([{ role: 'user', content: 'Hi coach' }]);
      } catch (e) {
        caught = e;
      }
      ai.KNOWN_PROVIDERS.groq.baseUrl = origBaseUrl;
      assert(caught, 'Expected error when all providers fail');
      assert.strictEqual(ai.isAuthError(caught), true, 'Detected auth error for 401 failure');
      assert(!caught.message.includes('gsk_invalid_test_key'), 'API key not exposed in error message');
      console.log('✓ Pure 401 auth failure handling (no fake reply, no leaked key) verified');
    } finally {
      await new Promise(r => mockServer.close(r));
    }

    console.log('\n=================================================================');
    console.log('✅ ALL AI PROVIDER VALIDATION & FAILOVER TESTS PASSED!');
    console.log('=================================================================');
  } finally {
    process.env = prevEnv;
  }
}

runAiProviderTests().catch(err => {
  console.error('❌ AI Provider Test Failed:', err);
  process.exit(1);
});
