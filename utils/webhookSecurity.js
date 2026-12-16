import crypto from 'crypto';

/**
 * Verify Meta webhook X-Hub-Signature-256 header against the raw request body.
 * @param {Buffer|string|undefined} rawBody
 * @param {string|undefined} signatureHeader
 * @param {string|undefined} appSecret
 * @returns {boolean}
 */
export function verifyMetaSignature(rawBody, signatureHeader, appSecret) {
    if (!rawBody || !signatureHeader || !appSecret || typeof signatureHeader !== 'string') {
        return false;
    }

    if (!signatureHeader.startsWith('sha256=')) {
        return false;
    }

    const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
    const expectedBuf = Buffer.from(expected, 'utf8');
    const actualBuf = Buffer.from(signatureHeader, 'utf8');

    if (expectedBuf.length !== actualBuf.length) {
        return false;
    }

    return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Resolve quote line items exclusively against authoritative catalog prices.
 * Any `price` supplied by the LLM tool call is ignored.
 * @param {Array<{name: string, qty: number}>} requestedItems
 * @param {Array<{name: string, description?: string, unit_price?: number, price?: number}>} catalogProducts
 * @returns {{ cleanItems: Array<{name: string, description: string, qty: number, unit_price: number, total: number}>, total: number }}
 */
export function resolveQuoteItems(requestedItems, catalogProducts) {
    if (!Array.isArray(requestedItems) || requestedItems.length === 0) {
        throw new Error('Quote must include at least one item.');
    }

    if (!Array.isArray(catalogProducts) || catalogProducts.length === 0) {
        throw new Error('No authoritative products are configured for this chatbot.');
    }

    const normalizedCatalog = catalogProducts
        .filter(p => p && typeof p.name === 'string' && p.name.trim().length > 0)
        .map(p => ({
            ...p,
            _normalizedName: p.name.trim().toLowerCase()
        }));

    const cleanItems = [];
    const unresolvedItems = [];
    let total = 0;

    for (const item of requestedItems) {
        const rawName = typeof item?.name === 'string' ? item.name.trim() : '';
        const qty = Number(item?.qty);

        if (!rawName) {
            throw new Error('Each quote item must include a valid product name.');
        }

        if (!Number.isInteger(qty) || qty < 1) {
            throw new Error(`Invalid quantity for "${rawName}": quantity must be a positive integer.`);
        }

        const query = rawName.toLowerCase();
        let matched = normalizedCatalog.find(p => p._normalizedName === query);

        if (!matched) {
            const partialMatches = normalizedCatalog.filter(p => p._normalizedName.includes(query));
            if (partialMatches.length === 1) {
                matched = partialMatches[0];
            } else if (partialMatches.length > 1) {
                unresolvedItems.push(`${rawName} (ambiguous match)`);
                continue;
            }
        }

        if (!matched) {
            unresolvedItems.push(`${rawName} (not found in catalog)`);
            continue;
        }

        const rawPrice = matched.unit_price ?? matched.price;
        const unitPrice = Number(rawPrice);
        if (rawPrice === null || rawPrice === undefined || rawPrice === '' || !Number.isFinite(unitPrice) || unitPrice < 0) {
            unresolvedItems.push(`${matched.name} (missing valid catalog price)`);
            continue;
        }

        const lineTotal = Number((unitPrice * qty).toFixed(2));
        total = Number((total + lineTotal).toFixed(2));

        cleanItems.push({
            name: matched.name,
            description: matched.description || '',
            qty,
            unit_price: unitPrice,
            total: lineTotal
        });
    }

    if (unresolvedItems.length > 0) {
        throw new Error(
            `Unable to resolve authoritative catalog pricing for: ${unresolvedItems.join(', ')}. ` +
            'Call get_products first and pass exact product names from the catalog.'
        );
    }

    return { cleanItems, total };
}

const DEFAULT_CAIMEX_FALLBACK_MODELS = [
    'deepseek-v4-1-flash-1017',
    'deepseek-v4-flash',
    'glm-5.3-flash'
];

/**
 * Resolve OpenAI-compatible AI provider settings, preferring CAIMEx when configured.
 * @param {Record<string, any>} chatbot
 * @param {Record<string, string | undefined>} env
 * @returns {{ provider: 'caimex' | 'openai', endpoint: string, apiKey: string | undefined, model: string, fallbackModels: string[] }}
 */
export function resolveAiProviderConfig(chatbot = {}, env = process.env) {
    const caimexBase = env.CAIMEX_BASE_URL || env.AI_BASE_URL;
    const caimexKey = env.CAIMEX_API_KEY || env.AI_API_KEY;

    if (caimexBase || caimexKey) {
        const baseUrl = (caimexBase || 'https://api.caimex.ai/v1').replace(/\/+$/, '');
        const endpoint = baseUrl.endsWith('/chat/completions')
            ? baseUrl
            : `${baseUrl}/chat/completions`;
        const apiKey = caimexKey || chatbot.openai_api_key || env.OPENAI_API_KEY;
        const model = env.CAIMEX_MODEL || env.AI_MODEL || chatbot.model || 'deepseek-v4-1-flash-1017';
        const configuredFallbacks = env.CAIMEX_FALLBACK_MODELS
            ? env.CAIMEX_FALLBACK_MODELS.split(',').map((m) => m.trim()).filter(Boolean)
            : DEFAULT_CAIMEX_FALLBACK_MODELS;
        const fallbackModels = Array.from(new Set([model, ...configuredFallbacks]));

        return {
            provider: 'caimex',
            endpoint,
            apiKey,
            model,
            fallbackModels
        };
    }

    const openaiModel = chatbot.model || 'gpt-4o';
    return {
        provider: 'openai',
        endpoint: 'https://api.openai.com/v1/chat/completions',
        apiKey: chatbot.openai_api_key || env.OPENAI_API_KEY,
        model: openaiModel,
        fallbackModels: [openaiModel]
    };
}
