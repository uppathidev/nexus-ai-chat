import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// Serve static files (frontend)
app.use(express.static('./'));

// API endpoint to send messages to Groq
app.post('/api/chat', async (req, res) => {
    const { message } = req.body;

    if (!message || !message.trim()) {
        return res.status(400).json({ error: 'Message is required' });
    }

    const API_KEY = process.env.GROQ_API_KEY;

    if (!API_KEY || API_KEY === 'gsk_YOUR_GROQ_API_KEY_HERE' || API_KEY === 'YOUR_NEW_GROQ_API_KEY_HERE') {
        return res.status(500).json({ error: 'API key not configured on server. Please add your Groq API key to .env file.' });
    }

    try {
        const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${API_KEY}`
            },
            body: JSON.stringify({
                model: "groq/compound-mini",
                messages: [
                    { role: "system", content: "Answer queries with accuracy. Provide concise answers." },
                    { role: "user", content: message }
                ],
                temperature: 0.7,
                max_tokens: 512
            })
        });

        if (!response.ok) {
            const errorData = await response.text();
            console.error('Groq API Error:', errorData);
            return res.status(response.status).json({ error: `Groq API error: ${response.statusText}` });
        }

        const data = await response.json();
        res.json(data);
    } catch (error) {
        console.error('Server error:', error);
        res.status(500).json({ error: error.message || 'Server error' });
    }
});

app.listen(PORT, () => {
    console.log(`NexusChat server running on http://localhost:${PORT}`);
});
