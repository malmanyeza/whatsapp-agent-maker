import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePostForPlatforms } from '../utils/socialPublisher.js';

test('validatePostForPlatforms accepts valid image, reel, and Facebook text posts', () => {
    const img = validatePostForPlatforms({
        mediaType: 'image',
        mediaUrl: 'https://example.supabase.co/storage/v1/object/public/social-media/solar.jpg',
        caption: '  5kVA Hybrid Solar Special in Harare!  ',
        platforms: ['facebook', 'instagram', 'tiktok', 'facebook']
    });

    assert.deepEqual(img, {
        mediaType: 'image',
        mediaUrl: 'https://example.supabase.co/storage/v1/object/public/social-media/solar.jpg',
        caption: '5kVA Hybrid Solar Special in Harare!',
        platforms: ['facebook', 'instagram', 'tiktok']
    });

    const reel = validatePostForPlatforms({
        mediaType: 'reel',
        mediaUrl: 'https://example.com/reel.mp4',
        caption: 'Watch how our 5kVA solar kit powers a full Harare home!',
        platforms: ['instagram', 'tiktok']
    });
    assert.equal(reel.mediaType, 'reel');

    const fbText = validatePostForPlatforms({
        mediaType: 'text',
        mediaUrl: null,
        caption: 'We are open Monday to Saturday in Harare!',
        platforms: ['facebook']
    });
    assert.equal(fbText.mediaUrl, null);
});

test('validatePostForPlatforms rejects invalid media, empty captions, or text-only on Instagram/TikTok', () => {
    assert.throws(
        () => validatePostForPlatforms({
            mediaType: 'text',
            mediaUrl: null,
            caption: 'Hello world',
            platforms: ['instagram']
        }),
        /Instagram and TikTok require/
    );

    assert.throws(
        () => validatePostForPlatforms({
            mediaType: 'text',
            mediaUrl: null,
            caption: 'Hello world',
            platforms: ['tiktok']
        }),
        /Instagram and TikTok require/
    );

    assert.throws(
        () => validatePostForPlatforms({
            mediaType: 'image',
            mediaUrl: 'ftp://invalid.com/pic.png',
            caption: 'Hello world',
            platforms: ['facebook']
        }),
        /http\(s\) mediaUrl is required/
    );

    assert.throws(
        () => validatePostForPlatforms({
            mediaType: 'reel',
            mediaUrl: '',
            caption: 'Hello world',
            platforms: ['tiktok']
        }),
        /http\(s\) mediaUrl is required/
    );

    assert.throws(
        () => validatePostForPlatforms({
            mediaType: 'image',
            mediaUrl: 'https://example.com/a.jpg',
            caption: '   ',
            platforms: ['facebook']
        }),
        /caption is required/
    );

    assert.throws(
        () => validatePostForPlatforms({
            mediaType: 'image',
            mediaUrl: 'https://example.com/a.jpg',
            caption: 'Valid',
            platforms: []
        }),
        /at least one target platform/
    );
});
