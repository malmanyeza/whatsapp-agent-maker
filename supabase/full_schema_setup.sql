-- =============================================================================
-- WhatsApp Agent Maker - Combined Idempotent Schema Setup
-- Consolidated from supabase/migrations/* (excluding sample Nash Paints seed)
-- =============================================================================

-- 1. Profiles & Chatbots
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL UNIQUE,
  email TEXT,
  full_name TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own profile" ON public.profiles;
CREATE POLICY "Users can view their own profile"
ON public.profiles FOR SELECT
USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert their own profile" ON public.profiles;
CREATE POLICY "Users can insert their own profile"
ON public.profiles FOR INSERT
WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update their own profile" ON public.profiles;
CREATE POLICY "Users can update their own profile"
ON public.profiles FOR UPDATE
USING (auth.uid() = user_id);

-- Backfill profiles for any users already signed up before schema setup
INSERT INTO public.profiles (user_id, email, full_name)
SELECT id, email, raw_user_meta_data ->> 'full_name'
FROM auth.users
ON CONFLICT (user_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.chatbots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  company_name TEXT NOT NULL,
  company_description TEXT NOT NULL,
  services_offered TEXT NOT NULL,
  whatsapp_phone_number_id TEXT NOT NULL,
  meta_app_id TEXT NOT NULL,
  meta_app_secret TEXT NOT NULL,
  access_token TEXT NOT NULL,
  openai_api_key TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT 'gpt-4o-mini',
  system_instructions TEXT NOT NULL,
  tone TEXT NOT NULL DEFAULT 'professional',
  allowed_actions JSONB NOT NULL DEFAULT '{"answerQuestions": true, "generateQuotations": false, "collectLeads": true}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('connected', 'disconnected', 'pending')),
  company_logo_url TEXT,
  currency_symbol TEXT DEFAULT '$',
  external_product_api_url TEXT,
  external_product_api_key TEXT,
  logo_url TEXT,
  customer_service_contacts JSONB DEFAULT '[]',
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

ALTER TABLE public.chatbots ADD COLUMN IF NOT EXISTS company_logo_url TEXT;
ALTER TABLE public.chatbots ADD COLUMN IF NOT EXISTS currency_symbol TEXT DEFAULT '$';
ALTER TABLE public.chatbots ADD COLUMN IF NOT EXISTS external_product_api_url TEXT;
ALTER TABLE public.chatbots ADD COLUMN IF NOT EXISTS external_product_api_key TEXT;
ALTER TABLE public.chatbots ADD COLUMN IF NOT EXISTS logo_url TEXT;
ALTER TABLE public.chatbots ADD COLUMN IF NOT EXISTS customer_service_contacts JSONB DEFAULT '[]';

ALTER TABLE public.chatbots ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own chatbots" ON public.chatbots;
CREATE POLICY "Users can view their own chatbots"
ON public.chatbots FOR SELECT
USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can create their own chatbots" ON public.chatbots;
CREATE POLICY "Users can create their own chatbots"
ON public.chatbots FOR INSERT
WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update their own chatbots" ON public.chatbots;
CREATE POLICY "Users can update their own chatbots"
ON public.chatbots FOR UPDATE
USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete their own chatbots" ON public.chatbots;
CREATE POLICY "Users can delete their own chatbots"
ON public.chatbots FOR DELETE
USING (auth.uid() = user_id);

CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public;

DROP TRIGGER IF EXISTS update_profiles_updated_at ON public.profiles;
CREATE TRIGGER update_profiles_updated_at
BEFORE UPDATE ON public.profiles
FOR EACH ROW
EXECUTE FUNCTION public.update_updated_at_column();

DROP TRIGGER IF EXISTS update_chatbots_updated_at ON public.chatbots;
CREATE TRIGGER update_chatbots_updated_at
BEFORE UPDATE ON public.chatbots
FOR EACH ROW
EXECUTE FUNCTION public.update_updated_at_column();

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.profiles (user_id, email, full_name)
  VALUES (NEW.id, NEW.email, NEW.raw_user_meta_data ->> 'full_name')
  ON CONFLICT (user_id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
AFTER INSERT ON auth.users
FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- 2. Conversations, Messages & Error Logs
CREATE TABLE IF NOT EXISTS public.conversations (
    id UUID NOT NULL DEFAULT gen_random_uuid(),
    chatbot_id UUID NOT NULL REFERENCES public.chatbots(id) ON DELETE CASCADE,
    customer_phone TEXT NOT NULL,
    customer_name TEXT,
    status TEXT NOT NULL DEFAULT 'bot' CHECK (status IN ('bot', 'human', 'resolved')),
    assigned_agent_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
    last_message_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
    CONSTRAINT conversations_pkey PRIMARY KEY (id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_unique_active
    ON public.conversations(chatbot_id, customer_phone)
    WHERE status != 'resolved';

CREATE INDEX IF NOT EXISTS idx_conversations_chatbot_status ON public.conversations(chatbot_id, status);
CREATE INDEX IF NOT EXISTS idx_conversations_phone ON public.conversations(customer_phone);
CREATE INDEX IF NOT EXISTS idx_conversations_last_message ON public.conversations(last_message_at DESC);

ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their chatbot conversations" ON public.conversations;
CREATE POLICY "Users can view their chatbot conversations"
    ON public.conversations FOR SELECT
    USING (chatbot_id IN (SELECT id FROM public.chatbots WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS "Users can update their chatbot conversations" ON public.conversations;
CREATE POLICY "Users can update their chatbot conversations"
    ON public.conversations FOR UPDATE
    USING (chatbot_id IN (SELECT id FROM public.chatbots WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS "Service role can manage all conversations" ON public.conversations;
CREATE POLICY "Service role can manage all conversations"
    ON public.conversations FOR ALL
    USING (auth.role() = 'service_role');

CREATE TABLE IF NOT EXISTS public.messages (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  chatbot_id UUID NOT NULL REFERENCES public.chatbots(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound', 'incoming', 'outgoing')),
  content TEXT NOT NULL,
  whatsapp_user_phone TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'delivered', 'read', 'received', 'failed')),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS conversation_id UUID REFERENCES public.conversations(id) ON DELETE SET NULL;
ALTER TABLE public.messages DROP CONSTRAINT IF EXISTS messages_direction_check;
ALTER TABLE public.messages ADD CONSTRAINT messages_direction_check CHECK (direction IN ('inbound', 'outbound', 'incoming', 'outgoing'));
ALTER TABLE public.messages DROP CONSTRAINT IF EXISTS messages_status_check;
ALTER TABLE public.messages ADD CONSTRAINT messages_status_check CHECK (status IN ('pending', 'sent', 'delivered', 'read', 'received', 'failed'));

CREATE TABLE IF NOT EXISTS public.error_logs (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  chatbot_id UUID NOT NULL REFERENCES public.chatbots(id) ON DELETE CASCADE,
  error_type TEXT NOT NULL,
  error_message TEXT NOT NULL,
  context JSONB,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.error_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view messages for their chatbots" ON public.messages;
CREATE POLICY "Users can view messages for their chatbots"
ON public.messages FOR SELECT
USING (chatbot_id IN (SELECT id FROM public.chatbots WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS "Users can insert messages for their chatbots" ON public.messages;
CREATE POLICY "Users can insert messages for their chatbots"
ON public.messages FOR INSERT
WITH CHECK (chatbot_id IN (SELECT id FROM public.chatbots WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS "Users can view error logs for their chatbots" ON public.error_logs;
CREATE POLICY "Users can view error logs for their chatbots"
ON public.error_logs FOR SELECT
USING (chatbot_id IN (SELECT id FROM public.chatbots WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS "Users can insert error logs for their chatbots" ON public.error_logs;
CREATE POLICY "Users can insert error logs for their chatbots"
ON public.error_logs FOR INSERT
WITH CHECK (chatbot_id IN (SELECT id FROM public.chatbots WHERE user_id = auth.uid()));

CREATE INDEX IF NOT EXISTS idx_messages_chatbot_id ON public.messages(chatbot_id);
CREATE INDEX IF NOT EXISTS idx_messages_created_at ON public.messages(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_context ON public.messages (chatbot_id, whatsapp_user_phone, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON public.messages(conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_error_logs_chatbot_id ON public.error_logs(chatbot_id);
CREATE INDEX IF NOT EXISTS idx_error_logs_created_at ON public.error_logs(created_at DESC);

-- 3. Products & Quotes
CREATE TABLE IF NOT EXISTS public.products (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  chatbot_id uuid NOT NULL REFERENCES public.chatbots (id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NULL,
  unit_price numeric NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'USD',
  image_url TEXT,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT products_pkey PRIMARY KEY (id)
);

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS image_url TEXT;
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Enable read access for all users" ON public.products;
CREATE POLICY "Enable read access for all users"
  ON public.products FOR SELECT USING (true);

DROP POLICY IF EXISTS "Enable insert for authenticated users only" ON public.products;
CREATE POLICY "Enable insert for authenticated users only"
  ON public.products FOR INSERT WITH CHECK (auth.role() = 'authenticated');

DROP POLICY IF EXISTS "Enable update for authenticated users only" ON public.products;
CREATE POLICY "Enable update for authenticated users only"
  ON public.products FOR UPDATE USING (auth.role() = 'authenticated');

DROP POLICY IF EXISTS "Enable delete for authenticated users only" ON public.products;
CREATE POLICY "Enable delete for authenticated users only"
  ON public.products FOR DELETE USING (auth.role() = 'authenticated');

CREATE TABLE IF NOT EXISTS public.quotes (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  chatbot_id uuid NOT NULL REFERENCES public.chatbots (id) ON DELETE CASCADE,
  customer_name text NULL,
  customer_phone text NULL,
  total_amount numeric NOT NULL DEFAULT 0,
  pdf_url text NULL,
  items jsonb DEFAULT '[]'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  constraint quotes_pkey PRIMARY KEY (id)
);

ALTER TABLE public.quotes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Enable read access for all users" ON public.quotes;
CREATE POLICY "Enable read access for all users"
  ON public.quotes FOR SELECT USING (true);

DROP POLICY IF EXISTS "Enable insert for all users" ON public.quotes;
CREATE POLICY "Enable insert for all users"
  ON public.quotes FOR INSERT WITH CHECK (true);

-- 4. RPC Fetch Config
CREATE OR REPLACE FUNCTION public.get_chatbot_config(phone_id text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  result json;
BEGIN
  SELECT json_build_object(
    'id', id,
    'company_name', company_name,
    'company_description', company_description,
    'services_offered', services_offered,
    'whatsapp_phone_number_id', whatsapp_phone_number_id,
    'meta_app_id', meta_app_id,
    'meta_app_secret', meta_app_secret,
    'access_token', access_token,
    'openai_api_key', openai_api_key,
    'model', model,
    'system_instructions', system_instructions,
    'currency_symbol', currency_symbol
  ) INTO result
  FROM public.chatbots
  WHERE whatsapp_phone_number_id = phone_id
  LIMIT 1;

  RETURN result;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_chatbot_config(text) TO anon;
GRANT EXECUTE ON FUNCTION public.get_chatbot_config(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_chatbot_config(text) TO service_role;

-- 5. Customer Service Notifications
CREATE TABLE IF NOT EXISTS public.customer_service_notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    chatbot_id UUID NOT NULL REFERENCES public.chatbots(id) ON DELETE CASCADE,
    agent_phone TEXT NOT NULL,
    agent_name TEXT,
    customer_phone TEXT NOT NULL,
    reason TEXT NOT NULL,
    urgency TEXT DEFAULT 'medium',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cs_notifications_agent
ON public.customer_service_notifications(chatbot_id, agent_phone, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cs_notifications_customer
ON public.customer_service_notifications(chatbot_id, customer_phone);

ALTER TABLE public.customer_service_notifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view notifications for their chatbots" ON public.customer_service_notifications;
CREATE POLICY "Users can view notifications for their chatbots"
ON public.customer_service_notifications FOR SELECT
USING (chatbot_id IN (SELECT id FROM public.chatbots WHERE user_id = auth.uid()));

-- 6. Storage Buckets & Policies (distinct policy names)
INSERT INTO storage.buckets (id, name, public) VALUES ('quotes', 'quotes', true) ON CONFLICT (id) DO NOTHING;
INSERT INTO storage.buckets (id, name, public) VALUES ('chatbot-logos', 'chatbot-logos', true) ON CONFLICT (id) DO NOTHING;
INSERT INTO storage.buckets (id, name, public) VALUES ('product-images', 'product-images', true) ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Public Access for Quotes" ON storage.objects;
CREATE POLICY "Public Access for Quotes"
  ON storage.objects FOR SELECT USING (bucket_id = 'quotes');

DROP POLICY IF EXISTS "Service Role Write for Quotes" ON storage.objects;
CREATE POLICY "Service Role Write for Quotes"
  ON storage.objects FOR INSERT WITH CHECK (bucket_id = 'quotes');

DROP POLICY IF EXISTS "Public Access for Chatbot Logos" ON storage.objects;
CREATE POLICY "Public Access for Chatbot Logos"
  ON storage.objects FOR SELECT USING (bucket_id = 'chatbot-logos');

DROP POLICY IF EXISTS "Authenticated Upload for Chatbot Logos" ON storage.objects;
CREATE POLICY "Authenticated Upload for Chatbot Logos"
  ON storage.objects FOR INSERT WITH CHECK (bucket_id = 'chatbot-logos' AND auth.role() = 'authenticated');

DROP POLICY IF EXISTS "Users can update own logos" ON storage.objects;
CREATE POLICY "Users can update own logos"
  ON storage.objects FOR UPDATE USING (bucket_id = 'chatbot-logos' AND auth.uid() = owner);

DROP POLICY IF EXISTS "Users can delete own logos" ON storage.objects;
CREATE POLICY "Users can delete own logos"
  ON storage.objects FOR DELETE USING (bucket_id = 'chatbot-logos' AND auth.uid() = owner);

DROP POLICY IF EXISTS "Public Access for Product Images" ON storage.objects;
CREATE POLICY "Public Access for Product Images"
  ON storage.objects FOR SELECT USING (bucket_id = 'product-images');

DROP POLICY IF EXISTS "Authenticated Upload for Product Images" ON storage.objects;
CREATE POLICY "Authenticated Upload for Product Images"
  ON storage.objects FOR INSERT WITH CHECK (bucket_id = 'product-images' AND auth.role() = 'authenticated');

DROP POLICY IF EXISTS "Authenticated Update for Product Images" ON storage.objects;
CREATE POLICY "Authenticated Update for Product Images"
  ON storage.objects FOR UPDATE USING (bucket_id = 'product-images' AND auth.role() = 'authenticated');

DROP POLICY IF EXISTS "Authenticated Delete for Product Images" ON storage.objects;
CREATE POLICY "Authenticated Delete for Product Images"
  ON storage.objects FOR DELETE USING (bucket_id = 'product-images' AND auth.role() = 'authenticated');

-- 7. Ensure schema & table privileges for Supabase API roles (RLS still enforces row-level access)
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL ROUTINES IN SCHEMA public TO anon, authenticated, service_role;

-- 8. Omnichannel social connections (Facebook, Instagram, TikTok)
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

GRANT ALL ON TABLE public.channel_connections TO anon, authenticated, service_role;

-- 9. Auto Posts & Reels Studio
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
