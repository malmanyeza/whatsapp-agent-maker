# Production Launch & Social Media Expansion Roadmap

This guide covers:
1. Immediate 5-minute security steps before deploying or pushing
2. Required production environment variables
3. Plain-English Zimbabwe pricing & WhatsApp outreach script
4. Phase 2 technical blueprint for adding Facebook Messenger, Instagram DMs, and weekly social posting

---

## 1. Immediate 5-Minute Security Checklist (Do This Before Pushing)

Because `.env` was previously committed while the repository was public, treat any keys that were in `.env` as exposed:

1. **Rotate all exposed keys:**
   - Regenerate your Supabase `service_role` key (and anon/publishable key if needed) in Supabase Dashboard → Project Settings → API.
   - Revoke and recreate any OpenAI / Meta / WhatsApp tokens that appeared in `.env`.
2. **Switch the GitHub repository to Private:**
   - GitHub → `malmanyeza/whatsapp-agent-maker` → Settings → Danger Zone → Change repository visibility → Private.
3. **Optional — scrub `.env` from git history before pushing:**
   If you want to purge `.env` from all past commits (recommended even after making the repo private):
   ```bash
   # Back up your local .env outside the repo first, then run:
   git filter-repo --path .env --invert-paths
   # (or BFG Repo-Cleaner: bfg --delete-files .env)
   ```
   `.env` is now untracked locally and ignored in `.gitignore`, while `.env.example` documents every variable safely.
4. **Required production environment variables:**
   - `PORT` (default `3000`)
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `VITE_SUPABASE_URL`
   - `VITE_SUPABASE_PUBLISHABLE_KEY`
   - `OPENAI_API_KEY` (fallback key if not stored per-chatbot)
   - `VERIFY_TOKEN` (choose a strong random string; must match your Meta App Webhook config)
   - `META_APP_SECRET` (found in Meta App Dashboard → App Settings → Basic; enables `X-Hub-Signature-256` verification on all webhook POSTs)

---

## 2. Plain-English Zimbabwe Offer & Starter Pricing Sheet

**Rule:** Never pitch "AI", "agents", "LLMs", or "webhooks" to SME owners. Sell **speed, zero missed customers, and instant branded quotes**.

| Tier | Plain-English Name | What the Client Gets | Pilot Price (First 2 Clients) | Standard Price |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | **24/7 WhatsApp Sales & Quote Assistant** | Instant replies in English, Shona & Ndebele; answers FAQs & prices; generates branded PDF quotations; alerts staff on WhatsApp for complex questions | **\$0 setup + \$120–\$150/mo** | **\$250 setup + \$180–\$250/mo** |
| **Tier 2** | **Omnichannel Inbox + Weekly Social Pages** | Tier 1 + automatic replies on Facebook Messenger & Instagram DMs + weekly Facebook/IG posts built from 3–5 phone photos or a 1-min voice note | **\$150 setup + \$220/mo** | **\$350–\$450 setup + \$300–\$450/mo** |

### Ready-to-Paste WhatsApp Outreach Script
*(Test their page/WhatsApp at 7:30 PM first to see how long they take to reply, then message the next morning.)*

> Hi [Name], I noticed you get great inquiries on your page, especially people asking for prices.
>
> I built a 24/7 WhatsApp sales assistant for Zimbabwean businesses. When a customer messages your WhatsApp asking for prices—in English, Shona, or Ndebele—even at 9 PM or on Sunday, it replies in 5 seconds using your exact price list, sends them an official PDF quotation with your company logo, and alerts your team on WhatsApp when someone wants to pay or speak to a person.
>
> I'm taking 2 local pilot clients in Harare this month at a discounted starter rate to build case studies. Mind if I send you a 60-second screen recording of how it works on WhatsApp?

---

## 3. Phase 2 Technical Blueprint: Facebook/IG DMs & Weekly Social Posting

Once you have 1–2 paying WhatsApp clients, expand into full social media management without rebuilding your backend:

### A. Routing Facebook Messenger & Instagram DMs into `processMessage()`
Meta uses the exact same webhook URL (`/webhook`) and `X-Hub-Signature-256` verification for WhatsApp, Facebook Pages (`body.object === 'page'`), and Instagram (`body.object === 'instagram'`):

1. **Database extension:** Add nullable columns to `chatbots`:
   - `facebook_page_id` (text)
   - `instagram_account_id` (text)
   - `meta_page_access_token` (text)
2. **Webhook router (`handleWebhookPost` in `server.js`):**
   - Keep `whatsapp_business_account` as-is.
   - Add branches for `body.object === 'page'` and `body.object === 'instagram'` reading `entry.messaging[]` (`sender.id`, `recipient.id`, `message.text`).
   - Look up the matching `chatbot` by `facebook_page_id` or `instagram_account_id`.
3. **Channel adapter:** Extract a small `sendReply(channel, recipientId, text, pdfUrl?)` wrapper:
   - For `whatsapp`: calls `sendWhatsAppText` / `sendWhatsAppPDF`.
   - For `messenger` / `instagram`: `POST https://graph.facebook.com/v21.0/me/messages` with `recipient: { id: senderId }` and `message: { text }` (or attachment link for PDFs).
   - That lets all your existing **Shona/Ndebele localization, product lookup, quote generation, and human handover** work identically across all 3 channels.

### B. Lightweight Weekly Social Posting Flow (Zero "AI Slop")
Instead of generating fake AI posts from scratch (which Meta/LinkedIn throttle), keep it grounded in real business activity:

1. **Client sends raw material once a week on WhatsApp:** 3–5 real job/product photos or a 60-second voice note.
2. **Drafting:** Transcribe voice notes (Whisper API) + draft 3–4 natural captions via OpenAI using the client's `company_description` and optional English/Shona mix.
3. **One-Tap Approval:** Send the drafted captions back to the owner's WhatsApp (`Reply APPROVE to schedule, or reply with edits`).
4. **Auto-Publish:** On approval, schedule/publish to Facebook Page (`POST /{page_id}/photos` or `/feed`) and Instagram Business (`POST /{ig_user_id}/media` → `/media_publish`) via the Meta Graph API.
