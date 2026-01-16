#!/bin/bash
# NexusChat Setup Script

echo "🚀 NexusChat Setup"
echo "=================="
echo ""

# Check if .env exists
if [ ! -f .env ]; then
    echo "❌ .env file not found!"
    echo "Creating .env file..."
    echo "GROQ_API_KEY=gsk_YOUR_API_KEY_HERE" > .env
    echo "PORT=3000" >> .env
    echo "✅ Created .env file"
else
    echo "✅ .env file found"
fi

echo ""
echo "📝 Current .env contents:"
cat .env

echo ""
echo "⚠️  IMPORTANT: Edit .env and replace YOUR_API_KEY_HERE with your actual Groq API key"
echo ""
echo "Next steps:"
echo "1. Edit .env file with your Groq API key"
echo "2. Run: npm start"
echo "3. Open: http://localhost:3000"
echo ""
echo "For production deployment, see DEPLOYMENT_GUIDE.md"
