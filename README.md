# AI Reading Companion
Upload a PDF book → read it → select a word/sentence/paragraph → Gemini explains it simply → save it → spaced-repetition quizzes → daily reading reminder.

## Setup
1. Install Node 18+ and MongoDB (local, or a free MongoDB Atlas URI).
2. Get a free Gemini key: https://aistudio.google.com/apikey
3. Backend:
   cd server && cp .env.example .env   # paste GEMINI_API_KEY
   npm install && npm start            # http://localhost:3001
4. Frontend (new terminal):
   cd client && npm install && npm run dev   # http://localhost:5173

Open http://localhost:5173. Allow notifications when asked (for the daily reminder).
Note: PDFs must contain real text (not scanned images).
