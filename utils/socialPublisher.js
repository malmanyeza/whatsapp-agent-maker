import fetch from 'node-fetch';

const GRAPH_VERSION = 'v21.0';
const VALID_MEDIA_TYPES = new Set(['image', 'reel', 'text']);
const VALID_PLATFORMS = new Set(['facebook', 'instagram', 'tiktok']);

function isHttpUrl(value) {
    if (!value || typeof value !== 'string') return false;
    try {
        const parsed = new URL(value.trim());
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

/**
 * Validate a post payload against platform constraints before saving or publishing.
 * @param {{ mediaType: string, mediaUrl?: string | null, caption: string, platforms: string[] }} input
 */
export function validatePostForPlatforms({ mediaType, mediaUrl, caption, platforms }) {
    if (!VALID_MEDIA_TYPES.has(mediaType)) {
        throw new Error(`Invalid mediaType "${mediaType}". Must be "image", "reel", or "text".`);
    }

    if (!caption || typeof caption !== 'string' || !caption.trim()) {
        throw new Error('Post caption is required.');
    }

    if (!Array.isArray(platforms) || platforms.length === 0) {
        throw new Error('Select at least one target platform (facebook, instagram, or tiktok).');
    }

    const cleanPlatforms = [...new Set(platforms.map(p => String(p).trim().toLowerCase()))];
    for (const p of cleanPlatforms) {
        if (!VALID_PLATFORMS.has(p)) {
            throw new Error(`Unsupported platform "${p}".`);
        }
    }

    if (mediaType !== 'text' && !isHttpUrl(mediaUrl)) {
        throw new Error(`A valid http(s) mediaUrl is required for "${mediaType}" posts.`);
    }

    if (mediaType === 'text' && (cleanPlatforms.includes('instagram') || cleanPlatforms.includes('tiktok'))) {
        throw new Error('Instagram and TikTok require an image or reel video (text-only is only supported on Facebook).');
    }

    return {
        mediaType,
        mediaUrl: mediaType === 'text' ? null : mediaUrl.trim(),
        caption: caption.trim(),
        platforms: cleanPlatforms
    };
}

/**
 * Publish an image, reel/video, or text post to a Facebook Page.
 */
export async function publishToFacebook({ pageId, accessToken, mediaType, mediaUrl, caption }) {
    const postGraph = async (endpoint, body) => {
        const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${endpoint}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${accessToken}`
            },
            body: JSON.stringify(body)
        });
        const data = await res.json();
        if (!res.ok || data.error) {
            throw new Error(`Facebook publish error (${res.status}): ${JSON.stringify(data.error || data)}`);
        }
        return data;
    };

    if (mediaType === 'text') {
        const raw = await postGraph(`${pageId}/feed`, { message: caption });
        return { externalId: raw.id, raw };
    }

    if (mediaType === 'image') {
        const raw = await postGraph(`${pageId}/photos`, {
            url: mediaUrl,
            caption,
            published: true
        });
        return { externalId: raw.post_id || raw.id, raw };
    }

    const raw = await postGraph(`${pageId}/videos`, {
        file_url: mediaUrl,
        description: caption
    });
    return { externalId: raw.id, raw };
}

/**
 * Publish an image or Reel to an Instagram Business/Creator account via Graph API.
 */
export async function publishToInstagram({ igAccountId, accessToken, mediaType, mediaUrl, caption }) {
    if (mediaType === 'text') {
        throw new Error('Instagram does not support text-only posts.');
    }

    const createPayload = mediaType === 'reel'
        ? {
            media_type: 'REELS',
            video_url: mediaUrl,
            caption,
            share_to_feed: true
        }
        : {
            image_url: mediaUrl,
            caption
        };

    const containerRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${igAccountId}/media`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify(createPayload)
    });
    const containerData = await containerRes.json();
    if (!containerRes.ok || containerData.error || !containerData.id) {
        throw new Error(`Instagram container error (${containerRes.status}): ${JSON.stringify(containerData.error || containerData)}`);
    }

    const creationId = containerData.id;

    if (mediaType === 'reel') {
        for (let attempt = 0; attempt < 10; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 3000));
            const statusRes = await fetch(
                `https://graph.facebook.com/${GRAPH_VERSION}/${creationId}?fields=status_code`,
                { headers: { Authorization: `Bearer ${accessToken}` } }
            );
            const statusData = await statusRes.json();
            if (statusData?.status_code === 'FINISHED') break;
            if (statusData?.status_code === 'ERROR') {
                throw new Error(`Instagram reel processing failed: ${JSON.stringify(statusData)}`);
            }
        }
    }

    const publishRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${igAccountId}/media_publish`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({ creation_id: creationId })
    });
    const publishData = await publishRes.json();
    if (!publishRes.ok || publishData.error || !publishData.id) {
        throw new Error(`Instagram media_publish error (${publishRes.status}): ${JSON.stringify(publishData.error || publishData)}`);
    }

    return { externalId: publishData.id, raw: publishData };
}

/**
 * Publish a video/Reel or photo post to TikTok via Content Posting API v2 (PULL_FROM_URL).
 */
export async function publishToTikTok({ accessToken, mediaType, mediaUrl, caption, privacyLevel = 'SELF_ONLY' }) {
    if (mediaType === 'text') {
        throw new Error('TikTok does not support text-only posts.');
    }

    const endpoint = mediaType === 'reel'
        ? 'https://open.tiktokapis.com/v2/post/publish/video/init/'
        : 'https://open.tiktokapis.com/v2/post/publish/content/init/';

    const payload = mediaType === 'reel'
        ? {
            post_info: {
                title: caption.slice(0, 2200),
                privacy_level: privacyLevel,
                disable_duet: false,
                disable_comment: false,
                disable_stitch: false
            },
            source_info: {
                source: 'PULL_FROM_URL',
                video_url: mediaUrl
            }
        }
        : {
            media_type: 'PHOTO',
            post_mode: 'DIRECT_POST',
            post_info: {
                title: caption.slice(0, 90),
                description: caption.slice(0, 4000),
                privacy_level: privacyLevel,
                auto_add_music: true
            },
            source_info: {
                source: 'PULL_FROM_URL',
                photo_cover_index: 0,
                photo_images: [mediaUrl]
            }
        };

    const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            Authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok || (data.error?.code && data.error.code !== 'ok')) {
        throw new Error(`TikTok publish error (${res.status}): ${JSON.stringify(data)}`);
    }

    return {
        externalId: data.data?.publish_id || null,
        raw: data
    };
}
