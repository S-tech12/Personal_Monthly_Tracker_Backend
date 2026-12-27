export const getModelChainFromEnv = () => {
  const chainEnv = (process.env.GEMINI_MODELS || '').trim();
  if (chainEnv) {
    return chainEnv
      .split(',')
      .map((s) => s.trim())
      .filter((s, i, arr) => s && arr.indexOf(s) === i);
  }
  const hasLegacyOverride =
    Boolean((process.env.GEMINI_MODEL_PRIMARY || '').trim()) ||
    Boolean((process.env.GEMINI_MODEL_FALLBACK || '').trim());
  if (hasLegacyOverride) {
    const primary = (process.env.GEMINI_MODEL_PRIMARY || 'gemini-3.8-flash').trim();
    const fallback = (process.env.GEMINI_MODEL_FALLBACK || 'gemini-3.5-flash-lite').trim();
    return [primary, fallback].filter((s, i, arr) => s && arr.indexOf(s) === i);
  }
  return ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash'];
};

export const getAiConfig = () => {
  const models = getModelChainFromEnv();
  return {
    apiKey: process.env.GEMINI_API_KEY || '',
    models,
    primaryModel: models[0] || 'gemini-3.5-flash-lite',
    fallbackModel: models[1] || models[0] || 'gemini-3.6-flash',
    dailyLimitPerUser: Math.max(1, Number(process.env.AI_DAILY_LIMIT_PER_USER) || 10),
    marketCloseTime: process.env.MARKET_CLOSE_TIME || '15:30',
    attemptTimeoutMs: Math.max(50, Number(process.env.AI_ATTEMPT_TIMEOUT_MS) || 25_000),
    totalDeadlineMs: Math.max(50, Number(process.env.AI_TOTAL_DEADLINE_MS) || 75_000),
    modelCooldownSeconds: Math.max(5, Number(process.env.AI_MODEL_COOLDOWN_SECONDS) || 120),
    maxOutputTokens: Math.max(256, Number(process.env.AI_MAX_OUTPUT_TOKENS) || 2048),
    maxImageBytes: 5 * 1024 * 1024,
    maxImagesPerRequest: 4
  };
};
