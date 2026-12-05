import { describe, expect, it } from 'vitest'
import { classifyRateLimit, retryHintMs } from '../server/lib/askAiLimits'

// Bodies captured from the real providers on 2026-08-29.
const openRouterSharedPool = JSON.stringify({ error: { message: 'Provider returned error', code: 429, metadata: {
  raw: 'z-ai/glm-5.2:free is temporarily rate-limited upstream. Please retry shortly, or add your own key to accumulate your rate limits: https://openrouter.ai/settings/integrations',
  provider_name: 'Decart', is_byok: false, provider_error_code: 'upstream_429', limit_source: 'upstream_provider_shared_pool',
  remedy_hint: 'Retry shortly, add your own provider key, or route to another provider', retry_after_seconds: 5, retry_after_seconds_raw: 5, headers: { 'Retry-After': '5' } } } })
const openRouterUpstreamQuota = JSON.stringify({ error: { message: 'Provider returned error', code: 429, metadata: {
  raw: 'Rate limit exceeded. Quota for this model is temporarily unavailable, retry in a few seconds.', provider_name: 'Nvidia', limit_source: 'upstream_provider_shared_pool' } } })
const openRouterPerMinute = JSON.stringify({ error: { message: 'Rate limit exceeded: free-models-per-min. Limited to 20 requests per minute.', code: 429 } })
const openRouterPerDay = JSON.stringify({ error: { message: 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day', code: 429 } })
const openRouterKeyDaily = JSON.stringify({ error: { message: 'Key limit exceeded (daily limit)', code: 403 } })
const geminiPerMinute = `{ "error": { "code": 429, "message": "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.\\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 15, model: gemini-2.5-flash-lite\\n", "status": "RESOURCE_EXHAUSTED", "details": [ { "@type": "type.googleapis.com/google.rpc.QuotaFailure", "violations": [ { "quotaMetric": "generativelanguage.googleapis.com/generate_content_free_tier_requests", "quotaId": "GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "quotaDimensions": { "model": "gemini-2.5-flash-lite", "location": "global" }, "quotaValue": "15" } ] }, { "@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": "12s" } ] } }`
const geminiPerDay = geminiPerMinute.replace('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', 'GenerateRequestsPerDayPerProjectPerModel-FreeTier').replace('"quotaValue": "15"', '"quotaValue": "20"')

describe('classifyRateLimit', () => {
  it('treats a transient shared-pool 429 as a rate limit, not a lost day', () => {
    expect(classifyRateLimit(openRouterSharedPool)).toBe('rate')
    expect(classifyRateLimit(openRouterUpstreamQuota)).toBe('rate')
    expect(classifyRateLimit(openRouterPerMinute)).toBe('rate')
  })
  it('treats Gemini\'s per-minute "exceeded your current quota" as a rate limit', () => {
    expect(classifyRateLimit(geminiPerMinute)).toBe('rate')
  })
  it('recognises the genuine per-day signals', () => {
    expect(classifyRateLimit(openRouterPerDay)).toBe('daily')
    expect(classifyRateLimit(openRouterKeyDaily)).toBe('daily')
    expect(classifyRateLimit(geminiPerDay)).toBe('daily')
  })
  it('does not lose the day on an empty or non-JSON body', () => {
    expect(classifyRateLimit('')).toBe('rate')
    expect(classifyRateLimit('<html>429 Too Many Requests</html>')).toBe('rate')
  })
})

describe('retryHintMs', () => {
  it('prefers the Retry-After header', () => {
    expect(retryHintMs(openRouterSharedPool, '7')).toBe(7000)
  })
  it('reads OpenRouter retry_after_seconds and Gemini retryDelay from the body', () => {
    expect(retryHintMs(openRouterSharedPool, null)).toBe(5000)
    expect(retryHintMs(geminiPerMinute, null)).toBe(12000)
    expect(retryHintMs(geminiPerMinute.replace('"12s"', '"2.5s"'), null)).toBe(2500)
  })
  it('is 0 without a hint', () => {
    expect(retryHintMs(openRouterPerMinute, null)).toBe(0)
    expect(retryHintMs('', 'soon')).toBe(0)
  })
})
