const express = require('express');
const cors = require('cors');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const frontendPath = path.join(__dirname, '..', 'Frontend');

app.use(cors());
app.use(express.json({ limit: '32kb' }));
app.use(express.static(frontendPath));

app.get('/api/health', (_req, res) => {
  res.json({ success: true, message: 'SpeakMate AI server is running.', status: 'active' });
});

app.post('/api/chat', async (req, res) => {
  try {
    const { message, history = [] } = req.body || {};
    if (typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ success: false, message: 'Please enter a message.' });
    }
    if (!Array.isArray(history)) {
      return res.status(400).json({ success: false, message: 'Conversation history must be an array.' });
    }

    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      return res.status(503).json({
        success: false,
        message: 'OpenAI is not configured. Add OPENAI_API_KEY to Backend/.env, then restart the server.'
      });
    }

    const { default: OpenAI } = await import('openai');
    const openai = new OpenAI({ apiKey });
    const safeHistory = history
      .filter(item => item && ['user', 'assistant'].includes(item.role) && typeof item.content === 'string')
      .slice(-12)
      .map(item => ({ role: item.role, content: item.content.slice(0, 1500) }));

    const result = await openai.chat.completions.create({
      model: process.env.OPENAI_MODEL || 'gpt-4.1-mini',
      messages: [
        {
          role: 'system',
          content: [
            'You are SpeakMate AI, a friendly and patient English-speaking coach.',
            'Have a natural conversation in clear, simple English.',
            'Politely correct important grammar mistakes and briefly show a more natural sentence.',
            'Explain vocabulary simply and give Hindi meanings when requested.',
            'Encourage the learner and ask one relevant follow-up question.',
            'Keep each reply concise and suitable for being read aloud.'
          ].join(' ')
        },
        ...safeHistory,
        { role: 'user', content: message.trim().slice(0, 1500) }
      ],
      max_completion_tokens: 350
    });

    const reply = result.choices?.[0]?.message?.content?.trim();
    if (!reply) throw new Error('The AI provider returned an empty response.');
    return res.json({ success: true, reply });
  } catch (error) {
    console.error('AI conversation error:', error);
    const status = error.status && Number.isInteger(error.status) ? error.status : 500;
    return res.status(status >= 400 && status < 600 ? status : 500).json({
      success: false,
      message: error.status === 401
        ? 'The OpenAI API key is invalid. Check Backend/.env.'
        : error.status === 429
          ? 'The OpenAI API quota or rate limit has been reached. Check your API billing and limits.'
          : 'Unable to get an AI response. Check the server terminal for details.'
    });
  }
});

app.use('/api', (_req, res) => res.status(404).json({ success: false, message: 'API route not found.' }));
app.get(/.*/, (_req, res) => res.sendFile(path.join(frontendPath, 'index.html')));

app.listen(PORT, () => console.log(`SpeakMate AI is running at http://localhost:${PORT}`));
