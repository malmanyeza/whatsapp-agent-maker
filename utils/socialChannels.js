import { createResilientFetch } from './resilientFetch.js';

const fetch = createResilientFetch({ timeoutMs: 20000, maxRetries: 2, allowRetryPost: false });
const GRAPH_VERSION = 'v21.0';

/**
 * Build the 1-click Meta OAuth URL for Facebook Pages + Instagram Business accounts.
 * @param {{ appId: string, redirectUri: string, state: string }} params
 * @returns {string}
 */
export function buildMetaOAuthUrl({ appId, redirectUri, state }) {
    if (!appId || !redirectUri) {
        throw new Error('appId and redirectUri are required to build Meta OAuth URL.');
    }

    const scopes = [
        'pages_show_list',
        'pages_messaging',
        'pages_manage_metadata',
        'pages_read_engagement',
        'pages_manage_engagement',
        'pages_manage_posts',
        'instagram_basic',
        'instagram_manage_messages',
        'instagram_manage_comments',
        'instagram_content_publish'
    ].join(',');

    const params = new URLSearchParams({
        client_id: appId,
        redirect_uri: redirectUri,
        state: state || '',
        scope: scopes,
        response_type: 'code'
    });

    return `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth?${params.toString()}`;
}

/**
 * Fetch the linked Instagram Business account (if any) for a connected Facebook Page.
 * @param {{ pageId: string, pageAccessToken: string }} params
 * @returns {Promise<{ platform: 'instagram', external_account_id: string, account_name: string, access_token: string } | null>}
 */
export async function fetchLinkedInstagramForPage({ pageId, pageAccessToken }) {
    if (!pageId || !pageAccessToken) return null;

    const url =
        `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(pageId)}` +
        `?fields=id,name,instagram_business_account{id,username,name},connected_instagram_account{id,username,name}` +
        `&access_token=${encodeURIComponent(pageAccessToken)}`;

    const res = await fetch(url);
    const data = await res.json();
    if (!res.ok || data?.error) {
        throw new Error(`Failed to fetch linked Instagram for Page ${pageId}: ${JSON.stringify(data?.error || data)}`);
    }

    const ig = data?.instagram_business_account?.id
        ? data.instagram_business_account
        : (data?.connected_instagram_account?.id ? data.connected_instagram_account : null);

    if (!ig?.id) return null;

    return {
        platform: 'instagram',
        external_account_id: ig.id,
        account_name: ig.username ? `@${ig.username}` : (ig.name || `IG ${ig.id}`),
        access_token: pageAccessToken
    };
}

/**
 * Exchange Meta OAuth code for user token, fetch managed Pages + linked Instagram Business accounts,
 * and subscribe each Page to `messages,feed` webhooks.
 */
export async function exchangeMetaCodeForPages({ code, appId, appSecret, redirectUri }) {
    const tokenParams = new URLSearchParams({
        client_id: appId,
        client_secret: appSecret,
        redirect_uri: redirectUri,
        code
    });

    const tokenRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token?${tokenParams.toString()}`);
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || tokenData.error || !tokenData.access_token) {
        throw new Error(`Meta OAuth token exchange failed: ${JSON.stringify(tokenData.error || tokenData)}`);
    }

    const pagesRes = await fetch(
        `https://graph.facebook.com/${GRAPH_VERSION}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username,name},connected_instagram_account{id,username,name}&access_token=${encodeURIComponent(tokenData.access_token)}`
    );
    const pagesData = await pagesRes.json();
    if (!pagesRes.ok || pagesData.error) {
        throw new Error(`Failed to fetch Facebook Pages: ${JSON.stringify(pagesData.error || pagesData)}`);
    }

    let pages = Array.isArray(pagesData.data) ? pagesData.data : [];

    // Fallback for Facebook Login for Business granular grants when me/accounts is empty
    if (pages.length === 0) {
        try {
            const dbgRes = await fetch(
                `https://graph.facebook.com/${GRAPH_VERSION}/debug_token?input_token=${encodeURIComponent(tokenData.access_token)}&access_token=${encodeURIComponent(`${appId}|${appSecret}`)}`
            );
            const dbgData = await dbgRes.json();
            const granular = Array.isArray(dbgData?.data?.granular_scopes) ? dbgData.data.granular_scopes : [];
            const pageIds = new Set();
            for (const g of granular) {
                if (['pages_show_list', 'pages_manage_posts', 'pages_messaging'].includes(g?.scope) && Array.isArray(g.target_ids)) {
                    for (const pid of g.target_ids) {
                        if (pid) pageIds.add(String(pid));
                    }
                }
            }
            for (const pageId of pageIds) {
                const pRes = await fetch(
                    `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(pageId)}?fields=id,name,access_token,instagram_business_account{id,username,name},connected_instagram_account{id,username,name}&access_token=${encodeURIComponent(tokenData.access_token)}`
                );
                const pData = await pRes.json();
                if (pRes.ok && pData?.id && pData?.access_token) {
                    pages.push(pData);
                }
            }
        } catch (fbErr) {
            console.warn('[META] Granular page lookup fallback failed:', fbErr.message);
        }
    }

    const subscribeMetaObject = async (entityId, subscribedFields, accessToken, label) => {
        try {
            const subRes = await fetch(
                `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(entityId)}/subscribed_apps?subscribed_fields=${encodeURIComponent(subscribedFields)}&access_token=${encodeURIComponent(accessToken)}`,
                { method: 'POST' }
            );
            const subData = await subRes.json().catch(() => null);
            if (!subRes.ok || subData?.error) {
                console.warn(`[META] Could not subscribe ${label} ${entityId}:`, subData?.error?.message || subRes.status);
            }
        } catch (subErr) {
            console.warn(`[META] Could not subscribe ${label} ${entityId}:`, subErr.message);
        }
    };

    const results = [];
    for (const page of pages) {
        if (page.id && page.access_token) {
            await subscribeMetaObject(page.id, 'messages,feed', page.access_token, 'page');

            results.push({
                platform: 'facebook',
                external_account_id: page.id,
                account_name: page.name || `Page ${page.id}`,
                access_token: page.access_token
            });

            const ig = page.instagram_business_account?.id
                ? page.instagram_business_account
                : (page.connected_instagram_account?.id ? page.connected_instagram_account : null);

            if (ig?.id) {
                await subscribeMetaObject(ig.id, 'messages,comments', page.access_token, 'instagram');

                results.push({
                    platform: 'instagram',
                    external_account_id: ig.id,
                    account_name: ig.username ? `@${ig.username}` : (ig.name || `IG ${ig.id}`),
                    access_token: page.access_token
                });
            }
        }
    }

    return results;
}

/**
 * Build the 1-click TikTok Business OAuth URL.
 * @param {{ clientKey: string, redirectUri: string, state: string, scopes?: string | string[] }} params
 * @returns {string}
 */
export function buildTikTokOAuthUrl({ clientKey, redirectUri, state, scopes }) {
    if (!clientKey || !redirectUri) {
        throw new Error('clientKey and redirectUri are required to build TikTok OAuth URL.');
    }

    const resolvedScopes = Array.isArray(scopes) && scopes.length > 0
        ? scopes.join(',')
        : (typeof scopes === 'string' && scopes.trim()
            ? scopes.trim()
            : [
                'user.info.basic',
                'comment.list',
                'comment.list.manage',
                'message.list',
                'message.send',
                'video.publish'
            ].join(','));

    const params = new URLSearchParams({
        client_key: clientKey,
        redirect_uri: redirectUri,
        state: state || '',
        scope: resolvedScopes,
        response_type: 'code'
    });

    return `https://www.tiktok.com/v2/auth/authorize/?${params.toString()}`;
}

/**
 * Exchange TikTok authorization code for access/refresh tokens + account profile.
 */
export async function exchangeTikTokCode({ code, clientKey, clientSecret, redirectUri }) {
    const body = new URLSearchParams({
        client_key: clientKey,
        client_secret: clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri
    });

    const tokenRes = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
    });
    const tokenData = await tokenRes.json();

    if (!tokenRes.ok || tokenData.error || !tokenData.access_token) {
        throw new Error(`TikTok OAuth failed: ${JSON.stringify(tokenData)}`);
    }

    let accountName = `TikTok ${tokenData.open_id || 'Business'}`;
    try {
        const userRes = await fetch('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url', {
            headers: { Authorization: `Bearer ${tokenData.access_token}` }
        });
        const userJson = await userRes.json();
        const u = userJson?.data?.user;
        if (u?.username) accountName = `@${u.username}`;
        else if (u?.display_name) accountName = u.display_name;
    } catch {
        // Non-fatal fallback to open_id label
    }

    return {
        platform: 'tiktok',
        external_account_id: tokenData.open_id || `tt-${Date.now()}`,
        account_name: accountName,
        access_token: tokenData.access_token,
        refresh_token: tokenData.refresh_token || null,
        token_expires_at: tokenData.expires_in
            ? new Date(Date.now() + Number(tokenData.expires_in) * 1000).toISOString()
            : null
    };
}

/**
 * Parse Meta Facebook Page & Instagram webhooks into normalized DM and Comment events.
 * Filters out echoes and self-authored comments.
 * @param {any} body
 * @returns {Array<{
 *   platform: 'facebook' | 'instagram',
 *   eventType: 'dm' | 'comment',
 *   accountId: string,
 *   eventId: string,
 *   senderId: string,
 *   senderName: string,
 *   text: string,
 *   commentId?: string,
 *   mediaId?: string
 * }>}
 */
export function parseMetaSocialWebhook(body) {
    if (!body || (body.object !== 'page' && body.object !== 'instagram')) {
        return [];
    }

    const platform = body.object === 'instagram' ? 'instagram' : 'facebook';
    const events = [];

    for (const entry of body.entry || []) {
        const accountId = typeof entry?.id === 'string' ? entry.id : String(entry?.id || '');
        if (!accountId) continue;

        // 1. Direct Messages (Messenger / Instagram Messaging)
        for (const msgEvent of entry.messaging || []) {
            const msg = msgEvent?.message;
            if (!msg || msg.is_echo === true) continue;
            const text = typeof msg.text === 'string' ? msg.text.trim() : '';
            const senderId = msgEvent?.sender?.id ? String(msgEvent.sender.id) : '';
            if (!text || !senderId || senderId === accountId) continue;

            events.push({
                platform,
                eventType: 'dm',
                accountId,
                eventId: msg.mid || `meta-dm-${senderId}-${msgEvent.timestamp || Date.now()}`,
                senderId,
                senderName: senderId,
                text
            });
        }

        // 2. Comments (Facebook Feed comments / Instagram comments)
        for (const change of entry.changes || []) {
            const field = change?.field;
            const value = change?.value;
            if (!value) continue;

            if (platform === 'facebook' && field === 'feed') {
                if (value.item !== 'comment' || value.verb !== 'add') continue;
                const senderId = value.from?.id ? String(value.from.id) : '';
                const text = typeof value.message === 'string' ? value.message.trim() : '';
                const commentId = value.comment_id ? String(value.comment_id) : '';
                if (!text || !commentId || !senderId || senderId === accountId) continue;

                events.push({
                    platform: 'facebook',
                    eventType: 'comment',
                    accountId,
                    eventId: commentId,
                    commentId,
                    mediaId: value.post_id ? String(value.post_id) : undefined,
                    senderId,
                    senderName: value.from?.name || senderId,
                    text
                });
            }

            if (platform === 'instagram' && field === 'comments') {
                const senderId = value.from?.id ? String(value.from.id) : '';
                const text = typeof value.text === 'string' ? value.text.trim() : '';
                const commentId = value.id ? String(value.id) : '';
                if (!text || !commentId || !senderId || senderId === accountId) continue;

                events.push({
                    platform: 'instagram',
                    eventType: 'comment',
                    accountId,
                    eventId: commentId,
                    commentId,
                    mediaId: value.media?.id ? String(value.media.id) : undefined,
                    senderId,
                    senderName: value.from?.username || senderId,
                    text
                });
            }
        }
    }

    return events;
}

/**
 * Parse TikTok Business DM and Comment webhooks into normalized events.
 * @param {any} body
 */
export function parseTikTokWebhook(body) {
    if (!body || typeof body !== 'object') return [];

    const eventName = String(body.event || body.type || '').toLowerCase();
    const accountId = String(body.user_openid || body.business_id || body.to_user_id || '');
    const content = body.content && typeof body.content === 'object' ? body.content : body;

    const senderId = String(content.from_user_id || content.sender_openid || content.user_id || body.from_user_id || '');
    const text = typeof (content.text ?? content.message ?? content.comment_text) === 'string'
        ? (content.text ?? content.message ?? content.comment_text).trim()
        : '';

    if (!accountId || !text || !senderId || senderId === accountId) {
        return [];
    }

    if (eventName.includes('comment')) {
        const commentId = String(content.comment_id || content.id || `tt-cmt-${Date.now()}`);
        return [{
            platform: 'tiktok',
            eventType: 'comment',
            accountId,
            eventId: commentId,
            commentId,
            mediaId: content.video_id ? String(content.video_id) : undefined,
            senderId,
            senderName: content.username || content.display_name || senderId,
            text
        }];
    }

    if (eventName.includes('message') || eventName.includes('dm') || content.conversation_id) {
        const msgId = String(content.message_id || content.id || `tt-dm-${Date.now()}`);
        return [{
            platform: 'tiktok',
            eventType: 'dm',
            accountId,
            eventId: msgId,
            senderId,
            senderName: content.username || content.display_name || senderId,
            text
        }];
    }

    return [];
}

/**
 * Transport adapter for Facebook Page (Messenger DMs + Feed Comments).
 */
export function createFacebookTransport({ pageId, accessToken }) {
    const postJson = async (url, payload) => {
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${accessToken}`
            },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok || data.error) {
            throw new Error(`Facebook API error (${res.status}): ${JSON.stringify(data.error || data)}`);
        }
        return data;
    };

    return {
        async markRead() {},
        async sendText(recipientId, text) {
            return postJson(`https://graph.facebook.com/${GRAPH_VERSION}/${pageId}/messages`, {
                recipient: { id: recipientId },
                message: { text }
            });
        },
        async sendPDF(recipientId, pdfUrl, caption = 'Here is your quotation.') {
            return this.sendText(recipientId, `${caption}\n${pdfUrl}`);
        },
        async sendImage(recipientId, imageUrl, caption = '') {
            await postJson(`https://graph.facebook.com/${GRAPH_VERSION}/${pageId}/messages`, {
                recipient: { id: recipientId },
                message: {
                    attachment: {
                        type: 'image',
                        payload: { url: imageUrl, is_reusable: true }
                    }
                }
            });
            if (caption) {
                await this.sendText(recipientId, caption);
            }
        },
        async replyToComment(commentId, text) {
            return postJson(`https://graph.facebook.com/${GRAPH_VERSION}/${commentId}/comments`, {
                message: text
            });
        },
        async sendPrivateReplyToComment(commentId, text) {
            return postJson(`https://graph.facebook.com/${GRAPH_VERSION}/${pageId}/messages`, {
                recipient: { comment_id: commentId },
                message: { text }
            });
        }
    };
}

/**
 * Transport adapter for Instagram Professional Account (DMs + Comments + Private Replies).
 */
export function createInstagramTransport({ igAccountId, accessToken }) {
    const postJson = async (url, payload) => {
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${accessToken}`
            },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok || data.error) {
            throw new Error(`Instagram API error (${res.status}): ${JSON.stringify(data.error || data)}`);
        }
        return data;
    };

    return {
        async markRead() {},
        async sendText(recipientId, text) {
            return postJson(`https://graph.facebook.com/${GRAPH_VERSION}/${igAccountId}/messages`, {
                recipient: { id: recipientId },
                message: { text }
            });
        },
        async sendPDF(recipientId, pdfUrl, caption = 'Here is your quotation.') {
            return this.sendText(recipientId, `${caption}\n${pdfUrl}`);
        },
        async sendImage(recipientId, imageUrl, caption = '') {
            await postJson(`https://graph.facebook.com/${GRAPH_VERSION}/${igAccountId}/messages`, {
                recipient: { id: recipientId },
                message: {
                    attachment: {
                        type: 'image',
                        payload: { url: imageUrl }
                    }
                }
            });
            if (caption) {
                await this.sendText(recipientId, caption);
            }
        },
        async replyToComment(commentId, text) {
            return postJson(`https://graph.facebook.com/${GRAPH_VERSION}/${commentId}/replies`, {
                message: text
            });
        },
        async sendPrivateReplyToComment(commentId, text) {
            return postJson(`https://graph.facebook.com/${GRAPH_VERSION}/${igAccountId}/messages`, {
                recipient: { comment_id: commentId },
                message: { text }
            });
        }
    };
}

/**
 * Transport adapter for TikTok Business Messaging & Video Comments.
 */
export function createTikTokTransport({ businessId, accessToken }) {
    const postJson = async (url, payload) => {
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${accessToken}`
            },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok || (data.error && data.error.code && data.error.code !== 'ok')) {
            throw new Error(`TikTok API error (${res.status}): ${JSON.stringify(data)}`);
        }
        return data;
    };

    return {
        async markRead() {},
        async sendText(recipientId, text) {
            return postJson('https://business-api.tiktok.com/open_api/v1.3/business/message/send/', {
                business_id: businessId,
                recipient_type: 'CONVERSATION',
                recipient: recipientId,
                message_type: 'TEXT',
                text: { body: text }
            });
        },
        async sendPDF(recipientId, pdfUrl, caption = 'Here is your quotation.') {
            return this.sendText(recipientId, `${caption}\n${pdfUrl}`);
        },
        async sendImage(recipientId, imageUrl, caption = '') {
            return this.sendText(recipientId, caption ? `${caption}\n${imageUrl}` : imageUrl);
        },
        async replyToComment(commentId, text, videoId) {
            return postJson('https://business-api.tiktok.com/open_api/v1.3/business/comment/reply/create/', {
                business_id: businessId,
                video_id: videoId,
                comment_id: commentId,
                text
            });
        },
        async sendPrivateReplyToComment(recipientId, text) {
            return this.sendText(recipientId, text);
        }
    };
}
