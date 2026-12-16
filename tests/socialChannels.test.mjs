import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildMetaOAuthUrl,
    buildTikTokOAuthUrl,
    parseMetaSocialWebhook,
    parseTikTokWebhook
} from '../utils/socialChannels.js';

test('buildMetaOAuthUrl and buildTikTokOAuthUrl generate valid authorization URLs', () => {
    const metaUrl = new URL(buildMetaOAuthUrl({
        appId: 'meta_app_123',
        redirectUri: 'http://localhost:3000/api/oauth/meta/callback',
        state: 'bot-1'
    }));
    assert.equal(metaUrl.hostname, 'www.facebook.com');
    assert.equal(metaUrl.searchParams.get('client_id'), 'meta_app_123');
    assert.ok(metaUrl.searchParams.get('scope')?.includes('instagram_manage_messages'));
    assert.ok(metaUrl.searchParams.get('scope')?.includes('pages_manage_metadata'));
    assert.ok(metaUrl.searchParams.get('scope')?.includes('pages_manage_engagement'));
    assert.ok(metaUrl.searchParams.get('scope')?.includes('pages_manage_posts'));
    assert.ok(metaUrl.searchParams.get('scope')?.includes('instagram_content_publish'));

    const ttUrl = new URL(buildTikTokOAuthUrl({
        clientKey: 'tt_key_456',
        redirectUri: 'http://localhost:3000/api/oauth/tiktok/callback',
        state: 'bot-1'
    }));
    assert.equal(ttUrl.hostname, 'www.tiktok.com');
    assert.equal(ttUrl.searchParams.get('client_key'), 'tt_key_456');
    assert.ok(ttUrl.searchParams.get('scope')?.includes('comment.list.manage'));
    assert.ok(ttUrl.searchParams.get('scope')?.includes('video.publish'));
});

test('parseMetaSocialWebhook parses Facebook Messenger DMs and Page comments while filtering echoes/self', () => {
    const events = parseMetaSocialWebhook({
        object: 'page',
        entry: [
            {
                id: 'page_100',
                messaging: [
                    { sender: { id: 'user_1' }, message: { mid: 'm1', text: 'How much for 5kVA?' } },
                    { sender: { id: 'page_100' }, message: { mid: 'm2', text: 'Echo', is_echo: true } }
                ],
                changes: [
                    {
                        field: 'feed',
                        value: {
                            item: 'comment',
                            verb: 'add',
                            comment_id: 'cmt_1',
                            post_id: 'post_1',
                            from: { id: 'user_2', name: 'Tendai' },
                            message: 'Price please'
                        }
                    },
                    {
                        field: 'feed',
                        value: {
                            item: 'comment',
                            verb: 'add',
                            comment_id: 'cmt_self',
                            from: { id: 'page_100', name: 'SunPower' },
                            message: 'Self reply'
                        }
                    }
                ]
            }
        ]
    });

    assert.equal(events.length, 2);
    assert.deepEqual(events[0], {
        platform: 'facebook',
        eventType: 'dm',
        accountId: 'page_100',
        eventId: 'm1',
        senderId: 'user_1',
        senderName: 'user_1',
        text: 'How much for 5kVA?'
    });
    assert.deepEqual(events[1], {
        platform: 'facebook',
        eventType: 'comment',
        accountId: 'page_100',
        eventId: 'cmt_1',
        commentId: 'cmt_1',
        mediaId: 'post_1',
        senderId: 'user_2',
        senderName: 'Tendai',
        text: 'Price please'
    });
});

test('parseMetaSocialWebhook parses Instagram DMs and Reel comments while ignoring self comments', () => {
    const events = parseMetaSocialWebhook({
        object: 'instagram',
        entry: [
            {
                id: 'ig_200',
                messaging: [
                    { sender: { id: 'ig_user_1' }, message: { mid: 'ig_m1', text: 'Send quote' } }
                ],
                changes: [
                    {
                        field: 'comments',
                        value: {
                            id: 'ig_cmt_1',
                            text: 'Do you install in Bulawayo?',
                            media: { id: 'reel_1' },
                            from: { id: 'ig_user_2', username: 'tinashe_zw' }
                        }
                    },
                    {
                        field: 'comments',
                        value: {
                            id: 'ig_cmt_self',
                            text: 'Check DM!',
                            from: { id: 'ig_200', username: 'sunpower' }
                        }
                    }
                ]
            }
        ]
    });

    assert.equal(events.length, 2);
    assert.equal(events[0].platform, 'instagram');
    assert.equal(events[0].eventType, 'dm');
    assert.equal(events[1].platform, 'instagram');
    assert.equal(events[1].eventType, 'comment');
    assert.equal(events[1].senderName, 'tinashe_zw');
});

test('parseTikTokWebhook parses TikTok DMs and comments and ignores self messages', () => {
    const dm = parseTikTokWebhook({
        event: 'direct_message',
        business_id: 'tt_biz_1',
        content: {
            message_id: 'tt_m1',
            from_user_id: 'tt_u1',
            username: 'ruvarashe',
            text: 'Need 3kVA solar'
        }
    });
    assert.equal(dm.length, 1);
    assert.equal(dm[0].platform, 'tiktok');
    assert.equal(dm[0].eventType, 'dm');

    const cmt = parseTikTokWebhook({
        event: 'video.comment.create',
        business_id: 'tt_biz_1',
        content: {
            comment_id: 'tt_c1',
            video_id: 'vid_9',
            from_user_id: 'tt_u2',
            text: 'Price?'
        }
    });
    assert.equal(cmt.length, 1);
    assert.equal(cmt[0].eventType, 'comment');
    assert.equal(cmt[0].mediaId, 'vid_9');

    const selfCmt = parseTikTokWebhook({
        event: 'video.comment.create',
        business_id: 'tt_biz_1',
        content: {
            comment_id: 'tt_c2',
            from_user_id: 'tt_biz_1',
            text: 'Reply from self'
        }
    });
    assert.equal(selfCmt.length, 0);
});
