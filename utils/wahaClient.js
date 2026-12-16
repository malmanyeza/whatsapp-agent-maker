import fetch from 'node-fetch';

/**
 * Strip WAHA JID suffix (@c.us, @s.whatsapp.net, @lid) to a clean phone/ID string.
 * @param {string|undefined} chatId
 * @returns {string}
 */
export function extractPhoneFromChatId(chatId) {
    if (!chatId || typeof chatId !== 'string') return '';
    return chatId.replace(/@(c\.us|s\.whatsapp\.net|lid)$/i, '').trim();
}

/**
 * Normalize a phone number or WAHA chatId into a WAHA-compatible chatId.
 * @param {string|undefined} phoneOrChatId
 * @returns {string}
 */
export function formatWahaChatId(phoneOrChatId) {
    if (!phoneOrChatId || typeof phoneOrChatId !== 'string') {
        throw new Error('Recipient phone or chatId is required.');
    }
    const trimmed = phoneOrChatId.trim();
    if (trimmed.includes('@')) {
        return trimmed;
    }
    const digits = trimmed.replace(/\D/g, '');
    if (!digits) {
        throw new Error(`Invalid WhatsApp recipient: "${phoneOrChatId}"`);
    }
    return `${digits}@c.us`;
}

/**
 * Parse an incoming WAHA webhook event into a normalized inbound text message.
 * Ignores non-message events, self-sent messages, groups, broadcasts, and empty text.
 * @param {any} body
 * @returns {{ session: string, messageId: string, chatId: string, senderPhone: string, text: string } | null}
 */
export function parseWahaWebhookEvent(body) {
    if (!body || body.event !== 'message' || !body.payload) {
        return null;
    }

    const payload = body.payload;
    if (payload.fromMe === true) {
        return null;
    }

    const from = typeof payload.from === 'string' ? payload.from.trim() : '';
    if (!from || from === 'status@broadcast' || from.endsWith('@g.us') || from.endsWith('@newsletter')) {
        return null;
    }

    const text = typeof payload.body === 'string' ? payload.body.trim() : '';
    if (!text) {
        return null;
    }

    return {
        session: typeof body.session === 'string' && body.session.trim() ? body.session.trim() : 'default',
        messageId: typeof payload.id === 'string' && payload.id ? payload.id : `waha-${Date.now()}`,
        chatId: from,
        senderPhone: extractPhoneFromChatId(from),
        text
    };
}

/**
 * Build a WhatsApp transport adapter backed by a running WAHA instance.
 * @param {{ baseUrl?: string, apiKey?: string, session?: string }} config
 */
export function createWahaTransport({ baseUrl = 'http://localhost:3005', apiKey, session = 'default' } = {}) {
    const cleanBase = baseUrl.replace(/\/+$/, '');

    const request = async (endpointPath, payload) => {
        const headers = { 'Content-Type': 'application/json' };
        if (apiKey) {
            headers['X-Api-Key'] = apiKey;
        }

        const res = await fetch(`${cleanBase}${endpointPath}`, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload)
        });

        const textBody = await res.text();
        let data = textBody;
        try {
            data = textBody ? JSON.parse(textBody) : {};
        } catch {
            // Keep raw text for error diagnostics
        }

        if (!res.ok) {
            throw new Error(`WAHA ${endpointPath} failed (${res.status}): ${typeof data === 'string' ? data : JSON.stringify(data)}`);
        }
        return data;
    };

    const sendText = async (to, text) => {
        return request('/api/sendText', {
            session,
            chatId: formatWahaChatId(to),
            text
        });
    };

    return {
        async markRead(chatId) {
            try {
                await request('/api/sendSeen', {
                    session,
                    chatId: formatWahaChatId(chatId)
                });
            } catch (err) {
                console.warn('[WAHA] sendSeen skipped:', err.message);
            }
        },

        sendText,

        async sendPDF(to, pdfUrl, caption = 'Here is your quotation.') {
            const filename = pdfUrl.split('/').pop() || 'quotation.pdf';
            try {
                return await request('/api/sendFile', {
                    session,
                    chatId: formatWahaChatId(to),
                    file: {
                        url: pdfUrl,
                        filename,
                        mimetype: 'application/pdf'
                    },
                    caption
                });
            } catch (err) {
                console.warn('[WAHA] sendFile failed, falling back to text link:', err.message);
                return sendText(to, `${caption}\n${pdfUrl}`);
            }
        },

        async sendImage(to, imageUrl, caption = '') {
            return request('/api/sendImage', {
                session,
                chatId: formatWahaChatId(to),
                file: { url: imageUrl },
                caption
            });
        }
    };
}
