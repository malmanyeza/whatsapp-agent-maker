import test from 'node:test';
import assert from 'node:assert/strict';
import {
    extractPhoneFromChatId,
    formatWahaChatId,
    parseWahaWebhookEvent
} from '../utils/wahaClient.js';

test('extractPhoneFromChatId strips WhatsApp JID suffixes', () => {
    assert.equal(extractPhoneFromChatId('263771112233@c.us'), '263771112233');
    assert.equal(extractPhoneFromChatId('263771112233@s.whatsapp.net'), '263771112233');
    assert.equal(extractPhoneFromChatId('1234567890@lid'), '1234567890');
    assert.equal(extractPhoneFromChatId(''), '');
});

test('formatWahaChatId normalizes phone numbers and preserves existing JIDs', () => {
    assert.equal(formatWahaChatId('+263 77 111 2233'), '263771112233@c.us');
    assert.equal(formatWahaChatId('263771112233@c.us'), '263771112233@c.us');
    assert.equal(formatWahaChatId('99887766@lid'), '99887766@lid');
    assert.throws(() => formatWahaChatId(''), /required/);
    assert.throws(() => formatWahaChatId('abc'), /Invalid WhatsApp recipient/);
});

test('parseWahaWebhookEvent parses valid 1:1 inbound text messages', () => {
    const parsed = parseWahaWebhookEvent({
        event: 'message',
        session: 'default',
        payload: {
            id: 'msg-123',
            from: '263771112233@c.us',
            fromMe: false,
            body: '  Wadii, ndiri kuda solar  '
        }
    });

    assert.deepEqual(parsed, {
        session: 'default',
        messageId: 'msg-123',
        chatId: '263771112233@c.us',
        senderPhone: '263771112233',
        text: 'Wadii, ndiri kuda solar'
    });
});

test('parseWahaWebhookEvent ignores self messages, groups, broadcasts, non-message events, and empty text', () => {
    assert.equal(parseWahaWebhookEvent({ event: 'session.status', payload: {} }), null);
    assert.equal(parseWahaWebhookEvent({ event: 'message', payload: { from: '26377@c.us', fromMe: true, body: 'hi' } }), null);
    assert.equal(parseWahaWebhookEvent({ event: 'message', payload: { from: '12345@g.us', fromMe: false, body: 'hi' } }), null);
    assert.equal(parseWahaWebhookEvent({ event: 'message', payload: { from: 'status@broadcast', fromMe: false, body: 'hi' } }), null);
    assert.equal(parseWahaWebhookEvent({ event: 'message', payload: { from: '12345@newsletter', fromMe: false, body: 'hi' } }), null);
    assert.equal(parseWahaWebhookEvent({ event: 'message', payload: { from: '26377@c.us', fromMe: false, body: '   ' } }), null);
});
