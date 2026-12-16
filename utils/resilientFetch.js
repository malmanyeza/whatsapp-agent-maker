import http from 'node:http';
import https from 'node:https';
import nodeFetch from 'node-fetch';

const RETRYABLE_NETWORK_CODES = new Set([
    'ECONNRESET',
    'ETIMEDOUT',
    'EPIPE',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
]);

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

const defaultHttpAgent = new http.Agent({ keepAlive: false });
const defaultHttpsAgent = new https.Agent({ keepAlive: false });

function selectFreshConnectionAgent(parsedUrl) {
    return parsedUrl.protocol === 'http:' ? defaultHttpAgent : defaultHttpsAgent;
}

/**
 * Check whether an error represents a transient network, socket, DNS, or timeout failure.
 * @param {any} err
 * @returns {boolean}
 */
export function isRetryableNetworkError(err) {
    if (!err) return false;
    if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;

    const codes = [err.code, err.errno, err.cause?.code, err.cause?.errno]
        .filter(Boolean)
        .map(String);
    if (codes.some((code) => RETRYABLE_NETWORK_CODES.has(code))) {
        return true;
    }

    const msg = `${err.message || ''} ${err.cause?.message || ''}`;
    if (!msg) return false;

    for (const token of RETRYABLE_NETWORK_CODES) {
        if (msg.includes(token)) return true;
    }
    return /socket hang up|network timeout|timed out|aborted/i.test(msg);
}

/**
 * Check whether an HTTP status code warrants a transient retry.
 * @param {number} status
 * @returns {boolean}
 */
export function isRetryableStatus(status) {
    return RETRYABLE_STATUSES.has(Number(status));
}

function computeDelayMs(baseDelayMs, attempt) {
    const exp = baseDelayMs * (2 ** attempt);
    const jitter = Math.floor(Math.random() * Math.min(150, Math.max(25, Math.floor(baseDelayMs / 2))));
    return Math.min(3000, exp + jitter);
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Create a fetch wrapper with per-attempt timeout, exponential backoff retries,
 * and non-keepalive agents by default to prevent stale TLS socket resets.
 */
export function createResilientFetch({
    fetchImpl = nodeFetch,
    maxRetries = 3,
    baseDelayMs = 350,
    timeoutMs = 20000,
    retryStatuses = true,
    allowRetryPost = true,
    retryNetworkErrorsOnPost = true,
} = {}) {
    return async function resilientFetch(url, options = {}) {
        const method = String(options.method || 'GET').toUpperCase();
        const isSafeIdempotentMethod = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
        const canRetryStatus = retryStatuses && (isSafeIdempotentMethod || allowRetryPost);
        const canRetryNetwork = isSafeIdempotentMethod || allowRetryPost || retryNetworkErrorsOnPost;
        const callerSignal = options.signal;

        let lastError = null;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            if (callerSignal?.aborted) {
                const abortErr = new Error('The operation was aborted.');
                abortErr.name = 'AbortError';
                throw abortErr;
            }

            const controller = new AbortController();
            let timedOut = false;

            const onCallerAbort = () => controller.abort();
            if (callerSignal) {
                callerSignal.addEventListener('abort', onCallerAbort, { once: true });
            }

            const timer = timeoutMs > 0
                ? setTimeout(() => {
                    timedOut = true;
                    controller.abort();
                }, timeoutMs)
                : null;

            const attemptOptions = {
                ...options,
                signal: controller.signal,
            };

            if (!attemptOptions.agent && fetchImpl === nodeFetch) {
                attemptOptions.agent = selectFreshConnectionAgent;
            }

            try {
                const response = await fetchImpl(url, attemptOptions);

                if (canRetryStatus && isRetryableStatus(response.status) && attempt < maxRetries) {
                    // Drain body if possible so sockets close cleanly before retry
                    try {
                        if (typeof response.arrayBuffer === 'function') {
                            await response.arrayBuffer();
                        }
                    } catch {
                        // Ignore body drain errors
                    }
                    await sleep(computeDelayMs(baseDelayMs, attempt));
                    continue;
                }

                return response;
            } catch (err) {
                if (timedOut) {
                    const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms`);
                    timeoutErr.name = 'TimeoutError';
                    timeoutErr.code = 'ETIMEDOUT';
                    lastError = timeoutErr;
                } else {
                    lastError = err;
                }

                if (callerSignal?.aborted) {
                    throw lastError;
                }

                if (canRetryNetwork && isRetryableNetworkError(lastError) && attempt < maxRetries) {
                    await sleep(computeDelayMs(baseDelayMs, attempt));
                    continue;
                }

                throw lastError;
            } finally {
                if (timer) clearTimeout(timer);
                if (callerSignal) {
                    callerSignal.removeEventListener('abort', onCallerAbort);
                }
            }
        }

        throw lastError || new Error('Request failed after retries');
    };
}

export const supabaseFetch = createResilientFetch({
    maxRetries: 3,
    timeoutMs: 15000,
    baseDelayMs: 300,
    allowRetryPost: false,
    retryNetworkErrorsOnPost: true,
});

export const aiFetch = createResilientFetch({
    maxRetries: 3,
    timeoutMs: 30000,
    baseDelayMs: 400,
    allowRetryPost: true,
    retryNetworkErrorsOnPost: true,
});

/**
 * Safely extract and normalize text from an OpenAI-compatible chat completion response.
 * Supports string content or array of text content parts, and strips wrapping code fences/quotes.
 * @param {any} aiData
 * @returns {string}
 */
export function extractAiMessageText(aiData) {
    const rawContent = aiData?.choices?.[0]?.message?.content;
    let text = '';

    if (typeof rawContent === 'string') {
        text = rawContent;
    } else if (Array.isArray(rawContent)) {
        text = rawContent
            .map((part) => {
                if (typeof part === 'string') return part;
                if (part && typeof part.text === 'string') return part.text;
                if (part && typeof part.content === 'string') return part.content;
                return '';
            })
            .filter(Boolean)
            .join('\n');
    }

    text = text.trim();

    // Strip accidental wrapping markdown code fences
    const fenceMatch = text.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/);
    if (fenceMatch) {
        text = fenceMatch[1].trim();
    }

    // Strip accidental matching outer quotes around the whole caption
    if (
        text.length >= 2 &&
        ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))
    ) {
        text = text.slice(1, -1).trim();
    }

    return text;
}

/**
 * Check whether an AI provider error indicates a disabled, unsupported, or missing model
 * that warrants trying the next candidate in `aiConfig.fallbackModels`.
 * @param {number} status
 * @param {string} errMsg
 * @returns {boolean}
 */
export function isModelUnavailableError(status, errMsg) {
    if (!errMsg && status !== 404 && status !== 400 && status !== 503) return false;
    return /disabled by an admin|routing chain|does not support tool calls|model.*not found|model.*does not exist|no available.*model|not allowed.*model/i.test(
        String(errMsg || '')
    );
}

/**
 * Call an OpenAI-compatible chat completions endpoint with resilient retries and
 * automatic model fallback when the configured model is disabled or unavailable.
 */
export async function callAiCompletionWithFallback(aiConfig, bodyPayload, { fetchImpl = aiFetch } = {}) {
    const candidates = Array.isArray(aiConfig?.fallbackModels) && aiConfig.fallbackModels.length > 0
        ? Array.from(new Set(aiConfig.fallbackModels.filter(Boolean)))
        : [aiConfig?.model].filter(Boolean);

    let lastResult = null;

    for (let i = 0; i < candidates.length; i++) {
        const candidateModel = candidates[i];
        const res = await fetchImpl(aiConfig.endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${aiConfig.apiKey}`
            },
            body: JSON.stringify({
                ...bodyPayload,
                model: candidateModel
            })
        });

        const rawText = await res.text();
        let data = null;
        try {
            data = rawText ? JSON.parse(rawText) : null;
        } catch {
            throw new Error(`AI provider returned non-JSON response (${res.status}): ${rawText.slice(0, 180)}`);
        }

        const errMsg = data?.error?.message || (typeof data?.error === 'string' ? data.error : '');
        lastResult = { res, data, modelUsed: candidateModel };

        if (res.ok && !data?.error) {
            return lastResult;
        }

        if (isModelUnavailableError(res.status, errMsg) && i < candidates.length - 1) {
            console.warn(`[AI] Model ${candidateModel} unavailable (${errMsg}), falling back to ${candidates[i + 1]}...`);
            continue;
        }

        return lastResult;
    }

    return lastResult;
}
