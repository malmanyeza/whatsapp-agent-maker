import { runScheduledPostsOnce } from '../../server.js';

export default async () => {
    await runScheduledPostsOnce();
};

export const config = {
    schedule: '*/5 * * * *'
};
