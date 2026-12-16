import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { verifyMetaSignature, resolveQuoteItems, resolveAiProviderConfig } from '../utils/webhookSecurity.js';

test('verifyMetaSignature accepts valid HMAC-SHA256 signature', () => {
    const secret = 'test_app_secret';
    const rawBody = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account' }), 'utf8');
    const signature = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;

    assert.equal(verifyMetaSignature(rawBody, signature, secret), true);
});

test('verifyMetaSignature rejects wrong secret, tampered payload, or missing header', () => {
    const secret = 'test_app_secret';
    const rawBody = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account' }), 'utf8');
    const validSig = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;

    assert.equal(verifyMetaSignature(rawBody, validSig, 'wrong_secret'), false);
    assert.equal(verifyMetaSignature(Buffer.from('{"tampered":true}', 'utf8'), validSig, secret), false);
    assert.equal(verifyMetaSignature(rawBody, undefined, secret), false);
    assert.equal(verifyMetaSignature(rawBody, 'sha256=short', secret), false);
});

test('resolveQuoteItems overrides manipulated LLM prices with authoritative catalog prices', () => {
    const catalog = [
        { name: '5kVA Solar Kit', description: 'Inverter + battery', unit_price: 270, currency: 'USD' },
        { name: 'Installation', description: 'Standard setup', unit_price: 50, currency: 'USD' }
    ];

    const result = resolveQuoteItems(
        [
            { name: '  5kva solar kit ', qty: 2, price: 1 },
            { name: 'Installation', qty: 1, price: 0 }
        ],
        catalog
    );

    assert.equal(result.total, 590);
    assert.deepEqual(result.cleanItems, [
        {
            name: '5kVA Solar Kit',
            description: 'Inverter + battery',
            qty: 2,
            unit_price: 270,
            total: 540
        },
        {
            name: 'Installation',
            description: 'Standard setup',
            qty: 1,
            unit_price: 50,
            total: 50
        }
    ]);
});

test('resolveQuoteItems supports unique partial match and rejects unknown or invalid quantities', () => {
    const catalog = [
        { name: '5kVA Hybrid Inverter', unit_price: 450 }
    ];

    const partial = resolveQuoteItems([{ name: 'Hybrid Inverter', qty: 1 }], catalog);
    assert.equal(partial.total, 450);
    assert.equal(partial.cleanItems[0].name, '5kVA Hybrid Inverter');

    assert.throws(
        () => resolveQuoteItems([{ name: 'Nonexistent Product', qty: 1 }], catalog),
        /Unable to resolve authoritative catalog pricing/
    );

    assert.throws(
        () => resolveQuoteItems([{ name: '5kVA Hybrid Inverter', qty: 0 }], catalog),
        /positive integer/
    );

    assert.throws(
        () => resolveQuoteItems([{ name: '5kVA Hybrid Inverter', qty: -2 }], catalog),
        /positive integer/
    );
});

test('resolveAiProviderConfig prefers CAIMEx when CAIMEX_BASE_URL or CAIMEX_API_KEY is set', () => {
    const caimex = resolveAiProviderConfig(
        { model: 'gpt-4o', openai_api_key: 'legacy-key' },
        {
            CAIMEX_BASE_URL: 'https://caimex.example.com/v1/',
            CAIMEX_API_KEY: 'caimex-secret',
            CAIMEX_MODEL: 'gemini-2.5-flash'
        }
    );

    assert.deepEqual(caimex, {
        provider: 'caimex',
        endpoint: 'https://caimex.example.com/v1/chat/completions',
        apiKey: 'caimex-secret',
        model: 'gemini-2.5-flash',
        fallbackModels: [
            'gemini-2.5-flash',
            'deepseek-v4-1-flash-1017',
            'deepseek-v4-flash',
            'glm-5.3-flash'
        ]
    });

    const caimexFullEndpoint = resolveAiProviderConfig(
        {},
        {
            CAIMEX_BASE_URL: 'https://caimex.example.com/v1/chat/completions',
            CAIMEX_API_KEY: 'caimex-secret'
        }
    );
    assert.equal(caimexFullEndpoint.endpoint, 'https://caimex.example.com/v1/chat/completions');
    assert.equal(caimexFullEndpoint.model, 'deepseek-v4-1-flash-1017');

    const fallback = resolveAiProviderConfig(
        { model: 'gpt-4o', openai_api_key: 'bot-openai-key' },
        {}
    );
    assert.deepEqual(fallback, {
        provider: 'openai',
        endpoint: 'https://api.openai.com/v1/chat/completions',
        apiKey: 'bot-openai-key',
        model: 'gpt-4o',
        fallbackModels: ['gpt-4o']
    });
});
