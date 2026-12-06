// llm/providers.js — online LLM providers (owned by the AI-layer engineer).
// Each provider: { id, label, settingKey, model, hasKey(settings), run(task, { apiKey, signal }) → { data, model },
//                  testKey(apiKey) → { ok, model } }. Errors are Error objects with Korean .message and .code
// (no-key, offline, invalid-key, permission, billing, rate-limit, overloaded, not-found, bad-request, refusal,
//  max-tokens, bad-json, server, network, aborted, region, api, unknown) and .provider.
//
// Keys are the user's own, read from settings at call time, sent only to the provider's own API host, never logged.
//   claude → @anthropic-ai/sdk (vendor/anthropic/sdk.js)  model claude-opus-5-5, beta server-side fallback,
//            output_config { effort, format: json_schema }  (no thinking param)
//   gpt    → openai SDK 7.71.0 (vendor/openai/sdk.js)      model gpt-6.2-astra (OpenAI docs: flagship / default),
//            Responses API, text.format json_schema strict, reasoning.effort, store:false
//   gemini → REST Interactions API (Google docs: recommended API; generateContent is legacy)
//            POST https://generativelanguage.googleapis.com/v1beta/interactions, model gemini-4-hydrogen
//            (Google docs: recommended default for new projects), response_format { mime_type: application/json, schema }

import { parseJsonLoose, taskError } from './tasks.js';

export const CLAUDE_MODEL = 'claude-opus-5-5';
export const GPT_MODEL = 'gpt-6.2-astra';
export const GEMINI_MODEL = 'gemini-4-hydrogen';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const ANTHROPIC_SDK = new URL('../../../vendor/anthropic/sdk.js', import.meta.url).href;
const OPENAI_SDK = new URL('../../../vendor/openai/sdk.js', import.meta.url).href;

export const isOnline = () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false);
const keyOf = (s, k) => String(s?.[k] || '').trim();
const E = (provider, message, code, extra = {}) => Object.assign(new Error(message), { code, provider, ...extra });

function lazy(url) {
  let p = null;
  return () => (p ||= import(url).catch((e) => { p = null; throw e; }));
}
const loadAnthropic = lazy(ANTHROPIC_SDK);
const loadOpenAI = lazy(OPENAI_SDK);

function preflight(provider, label, apiKey) {
  if (!apiKey) throw E(provider, `${label} API 키가 없어요. 설정 → AI 연결에서 키를 넣어 주세요.`, 'no-key');
  if (!isOnline()) throw E(provider, '인터넷에 연결되어 있지 않아요.', 'offline');
}
const passThrough = (e) => e && e.provider && typeof e.message === 'string' && /[가-힣]/.test(e.message);

// ───────────────────────────── Claude ─────────────────────────────
export function claudeError(e, Anthropic) {
  const P = 'claude';
  const X = (m, code) => E(P, m, code, { status: e?.status, cause: e });
  if (passThrough(e)) return e;
  if (!Anthropic) return X('Claude 요청 중 오류가 났어요: ' + (e?.message || e), 'unknown');
  if (e instanceof Anthropic.APIUserAbortError || e?.name === 'AbortError') return X('취소했어요.', 'aborted');
  if (e instanceof Anthropic.AuthenticationError) return X('Claude API 키가 올바르지 않아요. 키를 다시 확인해 주세요.', 'invalid-key');
  if (e instanceof Anthropic.PermissionDeniedError) return X('이 Claude API 키로는 이 모델을 쓸 권한이 없어요. Anthropic 콘솔에서 키·워크스페이스 권한을 확인해 주세요.', 'permission');
  if (Anthropic.PaymentRequiredError && e instanceof Anthropic.PaymentRequiredError) return X('Anthropic 크레딧(잔액)이 부족해요. 콘솔에서 결제 정보를 확인해 주세요.', 'billing');
  if (e instanceof Anthropic.NotFoundError) return X('요청한 Claude 모델을 찾을 수 없어요.', 'not-found');
  if (e instanceof Anthropic.RateLimitError) return X('Claude 요청이 너무 많아요(사용 한도). 잠시 후 다시 시도해 주세요.', 'rate-limit');
  if (Anthropic.OverloadedError && e instanceof Anthropic.OverloadedError) return X('Claude 서버가 바빠요. 잠시 후 다시 시도해 주세요.', 'overloaded');
  if (e instanceof Anthropic.BadRequestError) {
    if (e?.error?.error?.type === 'billing_error' || /credit balance/i.test(e?.message || '')) return X('Anthropic 크레딧(잔액)이 부족해요. 콘솔에서 결제 정보를 확인해 주세요.', 'billing');
    return X('Claude가 요청을 처리하지 못했어요: ' + (e?.error?.error?.message || e.message), 'bad-request');
  }
  if (e instanceof Anthropic.InternalServerError) return X('Claude 서버 오류예요. 잠시 후 다시 시도해 주세요.', 'server');
  if (e instanceof Anthropic.APIConnectionError) return X('Claude에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.', 'network');
  if (e instanceof Anthropic.APIError) return X(`Claude 오류(${e.status ?? '?'}): ${e.message}`, 'api');
  return X('Claude 요청 중 오류가 났어요: ' + (e?.message || e), 'unknown');
}

async function claudeClient(apiKey) {
  preflight('claude', 'Claude(Anthropic)', apiKey);
  const mod = await loadAnthropic();
  const Anthropic = mod.default || mod.Anthropic;
  return { Anthropic, client: new Anthropic({ apiKey, dangerouslyAllowBrowser: true }) };
}

/** Claude request body for a task (exported for tests). */
export function claudeBody(task) {
  return {
    model: CLAUDE_MODEL,
    max_tokens: task.maxTokens || 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: task.effort || 'medium', format: { type: 'json_schema', schema: task.schema } },
    system: task.system,
    messages: [{ role: 'user', content: task.user }],
  };
}

export function claudeParse(msg, task) {
  if (msg.stop_reason === 'refusal') {
    throw E('claude', `Claude가 이 요청으로는 ${task.label || '결과'}을(를) 만들지 않겠다고 했어요. 주제나 표현을 바꿔 다시 시도해 주세요.`, 'refusal', { category: msg.stop_details?.category ?? null });
  }
  if (msg.stop_reason === 'max_tokens') throw E('claude', '결과가 너무 길어 중간에 끊겼어요. 분량을 줄여 다시 시도해 주세요.', 'max-tokens');
  const raw = (msg.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  try { return parseJsonLoose(raw); } catch { throw E('claude', 'Claude의 응답을 읽지 못했어요. 다시 시도해 주세요.', 'bad-json'); }
}

const claude = {
  id: 'claude',
  label: 'Claude',
  settingKey: 'anthropicApiKey',
  model: CLAUDE_MODEL,
  hasKey: (s) => !!keyOf(s, 'anthropicApiKey'),
  async run(task, { apiKey, signal } = {}) {
    const { Anthropic, client } = await claudeClient(apiKey);
    try {
      const msg = await client.beta.messages.stream(claudeBody(task), { signal }).finalMessage();
      return { data: claudeParse(msg, task), model: msg.model || CLAUDE_MODEL };
    } catch (e) { throw claudeError(e, Anthropic); }
  },
  async testKey(apiKey) {
    const { Anthropic, client } = await claudeClient(apiKey);
    try {
      const m = await client.models.retrieve(CLAUDE_MODEL); // free: proves key + model access
      return { ok: true, provider: 'claude', model: m.id, displayName: m.display_name || null };
    } catch (e) { throw claudeError(e, Anthropic); }
  },
};

// ───────────────────────────── OpenAI (GPT) ─────────────────────────────
export function openaiError(e, OpenAI) {
  const P = 'gpt';
  const X = (m, code) => E(P, m, code, { status: e?.status, cause: e });
  if (passThrough(e)) return e;
  const code = e?.code || e?.error?.code || '';
  if (!OpenAI) return X('GPT 요청 중 오류가 났어요: ' + (e?.message || e), 'unknown');
  if (e instanceof OpenAI.APIUserAbortError || e?.name === 'AbortError') return X('취소했어요.', 'aborted');
  if (e instanceof OpenAI.AuthenticationError) return X('OpenAI API 키가 올바르지 않아요. 키를 다시 확인해 주세요.', 'invalid-key');
  if (e instanceof OpenAI.PermissionDeniedError) {
    if (code === 'unsupported_country_region_territory') return X('이 지역에서는 OpenAI API를 쓸 수 없어요.', 'region');
    return X('이 OpenAI API 키로는 이 모델을 쓸 권한이 없어요. OpenAI 대시보드에서 프로젝트·키 권한을 확인해 주세요.', 'permission');
  }
  if (e instanceof OpenAI.NotFoundError) return X(`OpenAI 모델(${GPT_MODEL})을 찾을 수 없어요. 이 키의 프로젝트에서 모델 접근을 확인해 주세요.`, 'not-found');
  if (e instanceof OpenAI.RateLimitError) {
    if (code === 'insufficient_quota') return X('OpenAI 크레딧(사용 한도)이 부족해요. 결제 정보를 확인해 주세요.', 'billing');
    return X('GPT 요청이 너무 많아요(사용 한도). 잠시 후 다시 시도해 주세요.', 'rate-limit');
  }
  if (e instanceof OpenAI.BadRequestError || (OpenAI.UnprocessableEntityError && e instanceof OpenAI.UnprocessableEntityError)) {
    return X('GPT가 요청을 처리하지 못했어요: ' + (e?.error?.message || e.message), 'bad-request');
  }
  if (e instanceof OpenAI.InternalServerError) return X('OpenAI 서버 오류예요. 잠시 후 다시 시도해 주세요.', 'server');
  if (e instanceof OpenAI.APIConnectionError) return X('OpenAI에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.', 'network');
  if (e instanceof OpenAI.APIError) {
    if (e.status === 402) return X('OpenAI 크레딧이 부족해요. 결제 정보를 확인해 주세요.', 'billing');
    return X(`OpenAI 오류(${e.status ?? '?'}): ${e.message}`, 'api');
  }
  return X('GPT 요청 중 오류가 났어요: ' + (e?.message || e), 'unknown');
}

async function openaiClient(apiKey) {
  preflight('gpt', 'OpenAI', apiKey);
  const mod = await loadOpenAI();
  const OpenAI = mod.default || mod.OpenAI;
  return { OpenAI, client: new OpenAI({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 1 }) };
}

/** OpenAI Responses body for a task (exported for tests). */
export function openaiBody(task) {
  return {
    model: GPT_MODEL,
    input: [
      { role: 'developer', content: task.system },
      { role: 'user', content: task.user },
    ],
    text: { format: { type: 'json_schema', name: task.schemaName || 'result', schema: task.schema, strict: true } },
    reasoning: { effort: task.effort === 'low' ? 'low' : 'medium' },
    max_output_tokens: Math.min(task.maxTokens || 16000, 32000),
    store: false,
  };
}

export function openaiParse(resp, task) {
  for (const item of resp.output || []) {
    if (item.type !== 'message') continue;
    for (const c of item.content || []) {
      if (c.type === 'refusal') throw E('gpt', `GPT가 이 요청으로는 ${task.label || '결과'}을(를) 만들지 않겠다고 했어요. 주제나 표현을 바꿔 다시 시도해 주세요.`, 'refusal', { refusal: c.refusal });
    }
  }
  if (resp.status === 'incomplete') {
    const why = resp.incomplete_details?.reason;
    if (why === 'content_filter') throw E('gpt', 'GPT의 안전 필터에 걸려 결과를 받지 못했어요. 표현을 바꿔 다시 시도해 주세요.', 'refusal');
    throw E('gpt', '결과가 너무 길어 중간에 끊겼어요. 분량을 줄여 다시 시도해 주세요.', 'max-tokens');
  }
  const raw = resp.output_text ?? (resp.output || []).flatMap((i) => (i.content || []).filter((c) => c.type === 'output_text').map((c) => c.text)).join('');
  try { return parseJsonLoose(raw); } catch { throw E('gpt', 'GPT의 응답을 읽지 못했어요. 다시 시도해 주세요.', 'bad-json'); }
}

const gpt = {
  id: 'gpt',
  label: 'GPT',
  settingKey: 'openaiApiKey',
  model: GPT_MODEL,
  hasKey: (s) => !!keyOf(s, 'openaiApiKey'),
  async run(task, { apiKey, signal } = {}) {
    const { OpenAI, client } = await openaiClient(apiKey);
    try {
      const resp = await client.responses.create(openaiBody(task), { signal });
      return { data: openaiParse(resp, task), model: resp.model || GPT_MODEL };
    } catch (e) {
      // OpenAI's POST /v1/responses answers a bad key with a 401 that has NO CORS header (verified 2026-12-06),
      // so the browser only sees a network error. Diagnose with the free GET (which does carry CORS headers).
      if (e instanceof OpenAI.APIConnectionError && !(e instanceof OpenAI.APIUserAbortError) && isOnline() && !signal?.aborted) {
        try { await client.models.retrieve(GPT_MODEL); } catch (e2) {
          if (!(e2 instanceof OpenAI.APIConnectionError)) throw openaiError(e2, OpenAI);
        }
      }
      throw openaiError(e, OpenAI);
    }
  },
  async testKey(apiKey) {
    const { OpenAI, client } = await openaiClient(apiKey);
    try {
      const m = await client.models.retrieve(GPT_MODEL); // free
      return { ok: true, provider: 'gpt', model: m.id };
    } catch (e) { throw openaiError(e, OpenAI); }
  },
};

// ───────────────────────────── Gemini (REST) ─────────────────────────────
export function geminiError({ status, body, cause } = {}) {
  const P = 'gemini';
  const X = (m, code) => E(P, m, code, { status, cause });
  if (passThrough(cause)) return cause;
  if (cause?.name === 'AbortError') return X('취소했어요.', 'aborted');
  if (!status) return X('Gemini에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.', 'network');
  const b = Array.isArray(body) ? body[0] : body; // streaming-style endpoints wrap the error in an array
  const err = b?.error || {};
  const gstatus = err.status || '';
  const reasons = (err.details || []).map((d) => d.reason).filter(Boolean);
  const msg = err.message || '';
  if (reasons.includes('API_KEY_INVALID') || /api key not valid|API_KEY_INVALID/i.test(msg) || status === 401) return X('Gemini API 키가 올바르지 않아요. 키를 다시 확인해 주세요.', 'invalid-key');
  if (/location is not supported|User location/i.test(msg) || gstatus === 'FAILED_PRECONDITION') return X('이 지역(또는 무료 등급)에서는 Gemini API를 쓸 수 없어요. Google AI Studio에서 결제·지역 설정을 확인해 주세요.', 'region');
  if (status === 403 || gstatus === 'PERMISSION_DENIED') return X('이 Gemini API 키로는 이 기능을 쓸 권한이 없어요. Google AI Studio에서 키·프로젝트를 확인해 주세요.', 'permission');
  if (status === 404 || gstatus === 'NOT_FOUND') return X(`Gemini 모델(${GEMINI_MODEL})을 찾을 수 없어요.`, 'not-found');
  if (status === 429 || gstatus === 'RESOURCE_EXHAUSTED') return X('Gemini 사용 한도를 넘었어요. 잠시 후 다시 시도하거나 Google AI Studio에서 한도를 확인해 주세요.', 'rate-limit');
  if (status === 400 || gstatus === 'INVALID_ARGUMENT') return X('Gemini가 요청을 처리하지 못했어요: ' + msg, 'bad-request');
  if (status === 503 || gstatus === 'UNAVAILABLE') return X('Gemini 서버가 바빠요. 잠시 후 다시 시도해 주세요.', 'overloaded');
  if (status >= 500) return X('Gemini 서버 오류예요. 잠시 후 다시 시도해 주세요.', 'server');
  return X(`Gemini 오류(${status}): ${msg}`, 'api');
}

async function geminiFetch(path, { apiKey, method = 'GET', body, signal } = {}) {
  preflight('gemini', 'Gemini', apiKey);
  let res;
  try {
    res = await fetch(`${GEMINI_BASE}${path}`, {
      method,
      signal,
      // NOTE: no 'Api-Revision' header — Google's CORS preflight rejects it (403); verified 2026-12-06
      headers: { 'x-goog-api-key': apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (cause) { throw geminiError({ cause }); }
  let json = null;
  try { json = await res.json(); } catch { /* empty / non-JSON */ }
  if (!res.ok) throw geminiError({ status: res.status, body: json });
  return json || {};
}

/** Gemini Interactions body for a task (exported for tests). */
export function geminiBody(task) {
  return {
    model: GEMINI_MODEL,
    system_instruction: task.system,
    input: task.user,
    response_format: { type: 'text', mime_type: 'application/json', schema: task.schema },
    generation_config: { thinking_level: task.effort === 'low' ? 'low' : 'medium', max_output_tokens: Math.min(task.maxTokens || 16000, 32000) },
    store: false,
  };
}

export function geminiParse(it, task) {
  if (it.status === 'failed') throw E('gemini', 'Gemini가 결과를 만들지 못했어요. 다시 시도해 주세요.', 'server');
  if (it.status === 'incomplete') throw E('gemini', '결과가 너무 길어 중간에 끊겼어요. 분량을 줄여 다시 시도해 주세요.', 'max-tokens');
  const raw = it.output_text ?? (it.steps || [])
    .filter((s) => s.type === 'model_output')
    .flatMap((s) => (s.content || []).filter((c) => c.type === 'text').map((c) => c.text)).join('');
  if (!String(raw || '').trim()) throw E('gemini', `Gemini가 이 요청으로는 ${task.label || '결과'}을(를) 만들지 않았어요(안전 필터 등). 표현을 바꿔 다시 시도해 주세요.`, 'refusal');
  try { return parseJsonLoose(raw); } catch { throw E('gemini', 'Gemini의 응답을 읽지 못했어요. 다시 시도해 주세요.', 'bad-json'); }
}

const gemini = {
  id: 'gemini',
  label: 'Gemini',
  settingKey: 'geminiApiKey',
  model: GEMINI_MODEL,
  hasKey: (s) => !!keyOf(s, 'geminiApiKey'),
  async run(task, { apiKey, signal } = {}) {
    const it = await geminiFetch('/interactions', { apiKey, method: 'POST', body: geminiBody(task), signal });
    return { data: geminiParse(it, task), model: it.model || GEMINI_MODEL };
  },
  async testKey(apiKey) {
    const m = await geminiFetch(`/models/${GEMINI_MODEL}`, { apiKey }); // free metadata call
    return { ok: true, provider: 'gemini', model: String(m.name || GEMINI_MODEL).replace(/^models\//, ''), displayName: m.displayName || m.display_name || null };
  },
};

export const PROVIDERS = { claude, gpt, gemini };
export const ONLINE_ORDER = ['claude', 'gpt', 'gemini'];
export { taskError };
