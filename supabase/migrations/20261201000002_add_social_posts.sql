-- Auto Posts & Reels Studio table and storage bucket
CREATE TABLE IF NOT EXISTS public.social_posts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    chatbot_id UUID NOT NULL REFERENCES public.chatbots(id) ON DELETE CASCADE,
    media_type TEXT NOT NULL DEFAULT 'image' CHECK (media_type IN ('image', 'reel', 'text')),
    media_url TEXT,
    caption TEXT NOT NULL,
    platforms TEXT[] NOT NULL DEFAULT ARRAY['facebook', 'instagram', 'tiktok'],
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'publishing', 'published', 'partial', 'failed')),
    scheduled_at TIMESTAMPTZ,
    published_at TIMESTAMPTZ,
    publish_results JSONB NOT NULL DEFAULT '{}'::jsonb,
    ai_generated BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_social_posts_schedule ON public.social_posts(status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_social_posts_chatbot ON public.social_posts(chatbot_id, created_at DESC);

ALTER TABLE public.social_posts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their chatbot posts" ON public.social_posts;
CREATE POLICY "Users can view their chatbot posts" ON public.social_posts FOR SELECT USING (chatbot_id IN (SELECT id FROM public.chatbots WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS "Users can manage their chatbot posts" ON public.social_posts;
CREATE POLICY "Users can manage their chatbot posts" ON public.social_posts FOR ALL USING (chatbot_id IN (SELECT id FROM public.chatbots WHERE user_id = auth.uid()));

DROP TRIGGER IF EXISTS update_social_posts_updated_at ON public.social_posts;
CREATE TRIGGER update_social_posts_updated_at BEFORE UPDATE ON public.social_posts FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

GRANT ALL ON TABLE public.social_posts TO anon, authenticated, service_role;

INSERT INTO storage.buckets (id, name, public) VALUES ('social-media', 'social-media', true) ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Public Access for Social Media" ON storage.objects;
CREATE POLICY "Public Access for Social Media" ON storage.objects FOR SELECT USING (bucket_id = 'social-media');

DROP POLICY IF EXISTS "Authenticated Upload for Social Media" ON storage.objects;
CREATE POLICY "Authenticated Upload for Social Media" ON storage.objects FOR INSERT WITH CHECK (bucket_id = 'social-media' AND auth.role() = 'authenticated');

DROP POLICY IF EXISTS "Authenticated Update for Social Media" ON storage.objects;
CREATE POLICY "Authenticated Update for Social Media" ON storage.objects FOR UPDATE USING (bucket_id = 'social-media' AND auth.role() = 'authenticated');

DROP POLICY IF EXISTS "Authenticated Delete for Social Media" ON storage.objects;
CREATE POLICY "Authenticated Delete for Social Media" ON storage.objects FOR DELETE USING (bucket_id = 'social-media' AND auth.role() = 'authenticated');

NOTIFY pgrst, 'reload schema';
