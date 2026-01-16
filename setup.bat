@echo off
echo 🚀 NexusChat Setup
echo ==================
echo.

if not exist .env (
    echo Creating .env file...
    (
        echo GROQ_API_KEY=gsk_YOUR_API_KEY_HERE
        echo PORT=3000
    ) > .env
    echo ✅ Created .env file
) else (
    echo ✅ .env file found
)

echo.
echo 📝 Current .env contents:
type .env

echo.
echo ⚠️  IMPORTANT: Edit .env and replace YOUR_API_KEY_HERE with your actual Groq API key
echo.
echo Next steps:
echo 1. Edit .env file with your Groq API key
echo 2. Run: npm start
echo 3. Open: http://localhost:3000
echo.
echo For production deployment, see DEPLOYMENT_GUIDE.md
echo.
pause
