# Import from Screenshot (Free Google Gemini API)

## 1. Creating a Free API Key in Google AI Studio
1. Sign in to [Google AI Studio](https://aistudio.google.com/).
2. Click **Get API key** → **Create API key** (select or create a free-tier project; **no billing** is required).
3. Copy the key and set `GEMINI_API_KEY` in `voicespend-backend/src/.env` (never commit it or put it in frontend code).

## 2. Checking Your Free-Tier Limits
- View your real-time quotas and RPM/RPD limits on the **Rate Limits** page in Google AI Studio.
- **Important:** Free-tier limits are enforced **per Google Cloud project and per model**. Creating a second API key in the same project does **not** increase your quota, and Google may adjust free-tier limits or model availability without prior notice.

## 3. Environment Variables (`voicespend-backend/src/.env`)
- `GEMINI_API_KEY`: Your Google AI Studio API key (backend only).
- `GEMINI_MODELS`: Comma-separated model chain (default: `gemini-3.5-flash-lite,gemini-3.6-flash,gemini-3.8-flash`).
- `GEMINI_MODEL_PRIMARY`: Legacy fallback if `GEMINI_MODELS` is unset (default: `gemini-3.5-flash-lite`).
- `GEMINI_MODEL_FALLBACK`: Legacy fallback if `GEMINI_MODELS` is unset (default: `gemini-3.6-flash`).
- `AI_DAILY_LIMIT_PER_USER`: Per-user daily app cap resetting at midnight IST (default: `10`).
- `AI_ATTEMPT_TIMEOUT_MS`: Per-attempt timeout in ms (default: `25000`).
- `AI_TOTAL_DEADLINE_MS`: Overall deadline across all retries/models in ms (default: `75000`).
- `AI_MODEL_COOLDOWN_SECONDS`: Circuit-breaker cooldown after 3 consecutive failures (default: `120`).
- `AI_MAX_OUTPUT_TOKENS`: Max output tokens per call (default: `2048`).
- `MARKET_CLOSE_TIME`: IST market close time `HH:mm` used for the "These may not be closing prices" warning (default: `15:30`).

## 4. Live Manual Test Checklist (1–2 real requests)
1. **Upcoming IPOs:** Go to **IPO Tracker → Upcoming IPOs**, click **Import from screenshot**, paste (`Ctrl+V`) or select 1 upcoming IPO screenshot, click **Read Screenshot**, verify the side-by-side preview + extracted table, click **Edit** on a row or **Add selected**, and confirm it appears in Upcoming IPOs.
2. **Daily Returns:** Go to **Daily Returns**, click **Import from screenshots**, upload 1 broker portfolio screenshot, select Account & Date, click **Read Screenshot**, verify Table A (Account Summary) and Table B (Companies), click **Confirm and save**, and verify Daily Returns + Company Report prices update immediately.
3. **Diagnostics:** Go to **Settings → AI Screenshot Import Usage** to verify today's count and optionally click **Test connection** once.
