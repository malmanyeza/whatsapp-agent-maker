import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createResilientFetch,
    isRetryableNetworkError,
    isRetryableStatus,
    extractAiMessageText,
    callAiCompletionWithFallback,
} from '../utils/resilientFetch.js';

test('isRetryableNetworkError detects transient codes and messages', () => {
    assert.equal(isRetryableNetworkError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })), true);
    assert.equal(isRetryableNetworkError(new Error('request failed, reason: socket hang up')), true);
    assert.equal(isRetryableNetworkError(new Error('getaddrinfo ENOTFOUND example.com')), true);
    assert.equal(isRetryableNetworkError(new Error('Invalid JSON payload')), false);
});

test('isRetryableStatus identifies retryable HTTP statuses only', () => {
    assert.equal(isRetryableStatus(503), true);
    assert.equal(isRetryableStatus(429), true);
    assert.equal(isRetryableStatus(400), false);
    assert.equal(isRetryableStatus(401), false);
    assert.equal(isRetryableStatus(404), false);
});

test('retries on transient ECONNRESET and succeeds on attempt 3', async () => {
    let calls = 0;
    const mockFetch = async () => {
        calls++;
        if (calls < 3) {
            const err = new Error('request failed, reason: read ECONNRESET');
            err.code = 'ECONNRESET';
            throw err;
        }
        return {
            ok: true,
            status: 200,
            async json() {
                return { ok: true };
            },
        };
    };

    const rFetch = createResilientFetch({ fetchImpl: mockFetch, maxRetries: 3, baseDelayMs: 5, timeoutMs: 2000 });
    const res = await rFetch('https://example.com/data');
    assert.equal(calls, 3);
    assert.equal(res.status, 200);
});

test('retries on HTTP 503 for AI POST calls and succeeds on attempt 2', async () => {
    let calls = 0;
    const mockFetch = async () => {
        calls++;
        if (calls === 1) {
            return {
                ok: false,
                status: 503,
                async arrayBuffer() {
                    return new ArrayBuffer(0);
                },
            };
        }
        return {
            ok: true,
            status: 200,
        };
    };

    const rFetch = createResilientFetch({
        fetchImpl: mockFetch,
        maxRetries: 2,
        baseDelayMs: 5,
        allowRetryPost: true,
    });
    const res = await rFetch('https://api.caimex.ai/v1/chat/completions', { method: 'POST', body: '{}' });
    assert.equal(calls, 2);
    assert.equal(res.status, 200);
});

test('does NOT retry on HTTP 400/401/404', async () => {
    for (const status of [400, 401, 404]) {
        let calls = 0;
        const mockFetch = async () => {
            calls++;
            return { ok: false, status };
        };

        const rFetch = createResilientFetch({ fetchImpl: mockFetch, maxRetries: 3, baseDelayMs: 5 });
        const res = await rFetch('https://example.com/resource', { method: 'POST' });
        assert.equal(res.status, status);
        assert.equal(calls, 1);
    }
});

test('times out hung requests via timeoutMs and retries before failing cleanly', async () => {
    let calls = 0;
    const mockFetch = (_url, opts) => {
        calls++;
        return new Promise((_resolve, reject) => {
            opts.signal.addEventListener('abort', () => {
                const err = new Error('The user aborted a request.');
                err.name = 'AbortError';
                reject(err);
            });
        });
    };

    const rFetch = createResilientFetch({
        fetchImpl: mockFetch,
        maxRetries: 2,
        baseDelayMs: 5,
        timeoutMs: 25,
    });

    await assert.rejects(
        () => rFetch('https://example.com/slow'),
        (err) => err.name === 'TimeoutError' && err.code === 'ETIMEDOUT'
    );
    assert.equal(calls, 3);
});

test('extractAiMessageText handles plain strings, array content parts, and fenced/quoted captions', () => {
    assert.equal(extractAiMessageText({ choices: [{ message: { content: '  Hello Harare!  ' } }] }), 'Hello Harare!');

    assert.equal(
        extractAiMessageText({
            choices: [
                {
                    message: {
                        content: [
                            { type: 'text', text: 'Line 1' },
                            { type: 'text', text: 'Line 2' },
                        ],
                    },
                },
            ],
        }),
        'Line 1\nLine 2'
    );

    assert.equal(
        extractAiMessageText({
            choices: [{ message: { content: '```markdown\n"Solar Special Today!"\n```' } }],
        }),
        'Solar Special Today!'
    );

    assert.equal(extractAiMessageText({ choices: [] }), '');
});

test('callAiCompletionWithFallback falls back when primary model is disabled by admin', async () => {
    const modelsTried = [];
    const mockFetch = async (_url, opts) => {
        const parsed = JSON.parse(opts.body);
        modelsTried.push(parsed.model);
        if (parsed.model === 'gemini-3-flash-preview') {
            return {
                ok: false,
                status: 400,
                async text() {
                    return JSON.stringify({
                        error: { message: 'All models in the routing chain are currently disabled by an admin' },
                    });
                },
            };
        }
        return {
            ok: true,
            status: 200,
            async text() {
                return JSON.stringify({
                    choices: [{ message: { content: 'Working fallback reply' } }],
                });
            },
        };
    };

    const result = await callAiCompletionWithFallback(
        {
            endpoint: 'https://api.caimex.ai/v1/chat/completions',
            apiKey: 'test-key',
            model: 'gemini-3-flash-preview',
            fallbackModels: ['gemini-3-flash-preview', 'deepseek-v4-1-flash-1017'],
        },
        { messages: [{ role: 'user', content: 'Hi' }] },
        { fetchImpl: mockFetch }
    );

    assert.deepEqual(modelsTried, ['gemini-3-flash-preview', 'deepseek-v4-1-flash-1017']);
    assert.equal(result.modelUsed, 'deepseek-v4-1-flash-1017');
    assert.equal(extractAiMessageText(result.data), 'Working fallback reply');
});
