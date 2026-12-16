-- Omnichannel connections for Facebook, Instagram, and TikTok
CREATE TABLE IF NOT EXISTS public.channel_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    chatbot_id UUID NOT NULL REFERENCES public.chatbots(id) ON DELETE CASCADE,
    platform TEXT NOT NULL CHECK (platform IN ('facebook', 'instagram', 'tiktok')),
    external_account_id TEXT NOT NULL,
    account_name TEXT,
    access_token TEXT NOT NULL,
    refresh_token TEXT,
    token_expires_at TIMESTAMPTZ,
    auto_reply_dms BOOLEAN NOT NULL DEFAULT true,
    auto_reply_comments BOOLEAN NOT NULL DEFAULT true,
    comment_to_dm_enabled BOOLEAN NOT NULL DEFAULT true,
    status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'disconnected', 'pending')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT channel_connections_chatbot_platform_key UNIQUE (chatbot_id, platform)
);

CREATE INDEX IF NOT EXISTS idx_channel_connections_lookup
    ON public.channel_connections(platform, external_account_id);

ALTER TABLE public.conversations
    ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'whatsapp';

ALTER TABLE public.channel_connections ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their chatbot channels" ON public.channel_connections;
CREATE POLICY "Users can view their chatbot channels"
    ON public.channel_connections FOR SELECT
    USING (chatbot_id IN (SELECT id FROM public.chatbots WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS "Users can manage their chatbot channels" ON public.channel_connections;
CREATE POLICY "Users can manage their chatbot channels"
    ON public.channel_connections FOR ALL
    USING (chatbot_id IN (SELECT id FROM public.chatbots WHERE user_id = auth.uid()));

DROP TRIGGER IF EXISTS update_channel_connections_updated_at ON public.channel_connections;
CREATE TRIGGER update_channel_connections_updated_at
BEFORE UPDATE ON public.channel_connections
FOR EACH ROW
EXECUTE FUNCTION public.update_updated_at_column();

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON TABLE public.channel_connections TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
