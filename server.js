
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import path from 'path';
import { fileURLToPath } from 'url';
import fetch from 'node-fetch';
import { generatePDFQuote } from './utils/pdfGenerator.js';
import { verifyMetaSignature, resolveQuoteItems, resolveAiProviderConfig } from './utils/webhookSecurity.js';
import { parseWahaWebhookEvent, createWahaTransport } from './utils/wahaClient.js';
import {
    buildMetaOAuthUrl,
    exchangeMetaCodeForPages,
    fetchLinkedInstagramForPage,
    buildTikTokOAuthUrl,
    exchangeTikTokCode,
    parseMetaSocialWebhook,
    parseTikTokWebhook,
    createFacebookTransport,
    createInstagramTransport,
    createTikTokTransport
} from './utils/socialChannels.js';
import {
    validatePostForPlatforms,
    publishToFacebook,
    publishToInstagram,
    publishToTikTok
} from './utils/socialPublisher.js';
import {
    supabaseFetch,
    isRetryableNetworkError,
    extractAiMessageText,
    callAiCompletionWithFallback
} from './utils/resilientFetch.js';
import FormData from 'form-data';

dotenv.config();

if (!process.env.VERIFY_TOKEN) {
    console.warn('[SECURITY] WARNING: VERIFY_TOKEN is not set. Webhook GET verification will fail until configured.');
}
if (!process.env.META_APP_SECRET) {
    console.warn('[SECURITY] WARNING: META_APP_SECRET is not set. Incoming webhook signatures will not be verified.');
}

const app = express();
const PORT = process.env.PORT || 3000;
const isServerless = Boolean(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);

app.use((req, _res, next) => {
    if (req.url.startsWith('/.netlify/functions/api')) {
        req.url = req.url.replace(/^\/\.netlify\/functions\/api/, '') || '/';
    }
    next();
});

// Middleware (capture rawBody for Meta X-Hub-Signature-256 verification)
app.use(cors());
app.use(express.json({
    verify: (req, _res, buf) => {
        req.rawBody = buf;
    }
}));

// Supabase Configuration
const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!supabaseUrl || !supabaseKey) {
    const missing = [
        !supabaseUrl && 'SUPABASE_URL (or VITE_SUPABASE_URL)',
        !supabaseKey && 'SUPABASE_SERVICE_ROLE_KEY'
    ].filter(Boolean);
    console.error(`[CONFIG] Missing required backend environment variable(s): ${missing.join(', ')}. Add them to .env before starting server.js.`);
    process.exit(1);
}
const supabase = createClient(supabaseUrl, supabaseKey, { global: { fetch: supabaseFetch } });

// Static Files
const currentFilename = import.meta.url ? fileURLToPath(import.meta.url) : process.cwd();
const currentDirname = import.meta.url ? path.dirname(currentFilename) : process.cwd();
if (!isServerless) {
    app.use(express.static(path.join(currentDirname, 'dist')));
}

// --- Utility: Upload Buffer to Supabase Storage ---
async function uploadPDF(pdfBuffer, fileName) {
    const { data, error } = await supabase
        .storage
        .from('quotes')
        .upload(fileName, pdfBuffer, {
            contentType: 'application/pdf',
            upsert: true
        });

    if (error) throw error;

    const { data: { publicUrl } } = supabase.storage.from('quotes').getPublicUrl(fileName);
    return publicUrl;
}

// --- Utility: Fetch Authoritative Products ---
async function fetchAuthoritativeProducts(chatbot) {
    // 1. External API (Priority)
    if (chatbot.external_product_api_url) {
        console.log(`[DEBUG] Fetching products from External API: ${chatbot.external_product_api_url}`);
        try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 5000); // 5s Timeout

            const headers = {};
            if (chatbot.external_product_api_key) {
                headers['Authorization'] = chatbot.external_product_api_key;
            }

            const response = await fetch(chatbot.external_product_api_url, {
                headers,
                signal: controller.signal
            });
            clearTimeout(timeout);

            if (!response.ok) throw new Error(`API returned ${response.status}`);

            const data = await response.json();
            const rawItems = Array.isArray(data)
                ? data
                : (Array.isArray(data?.products) ? data.products : (Array.isArray(data?.data) ? data.data : []));

            console.log(`[DEBUG] External API success. Items: ${rawItems.length}`);
            return rawItems.map(p => ({
                name: p.name,
                description: p.description || '',
                unit_price: p.unit_price ?? p.price,
                currency: p.currency || chatbot.currency_symbol || 'USD'
            }));
        } catch (err) {
            console.error("[DEBUG] External Product API Failed (or timed out):", err.message);
            console.log("[DEBUG] Falling back to internal database...");
        }
    }

    // 2. Internal Database (Fallback / Default)
    console.log(`[DEBUG] Querying Supabase for products...`);
    const { data, error } = await supabase
        .from('products')
        .select('name, description, unit_price, currency')
        .eq('chatbot_id', chatbot.id);

    if (error) {
        console.error("[DEBUG] Supabase Product Look-up Error:", error);
        throw new Error("Error fetching products from database.");
    }

    console.log(`[DEBUG] Found ${data?.length || 0} products in DB.`);
    return (data || []).map(p => ({
        name: p.name,
        description: p.description || '',
        unit_price: p.unit_price,
        currency: p.currency
    }));
}

// --- Utility: Get Products Tool Handler ---
async function handleGetProducts(chatbot) {
    try {
        const products = await fetchAuthoritativeProducts(chatbot);
        if (!products || products.length === 0) {
            console.log("[DEBUG] No products found.");
            return "No products found. Please ask the admin to check the product list.";
        }

        return JSON.stringify(products.map(p => ({
            name: p.name,
            description: p.description,
            price: p.unit_price,
            currency: p.currency
        })));
    } catch (err) {
        return err.message || "Error fetching products from database.";
    }
}

// --- Utility: Generate Quote Tool Handler ---
async function handleGenerateQuote(args, chatbot, customerPhone) {
    // args: { items: [{ name, qty }], customerName }
    // Always resolve prices server-side from authoritative catalog data (ignore LLM-supplied prices)
    const catalogProducts = await fetchAuthoritativeProducts(chatbot);
    const { cleanItems, total } = resolveQuoteItems(args.items, catalogProducts);

    // 2. Generate PDF
    const timestamp = new Date().toISOString().split('T')[0];
    const safeCompanyName = chatbot.company_name.replace(/[^a-zA-Z0-9]/g, '_');

    const pdfBuffer = await generatePDFQuote({
        company: {
            name: chatbot.company_name,
            description: chatbot.company_description,
            logo_url: chatbot.logo_url // Pass the logo URL
        },
        customer: {
            name: args.customerName || 'Valued Customer',
            phone: customerPhone
        },
        items: cleanItems,
        total: total,
        currencySymbol: chatbot.currency_symbol || '$'
    });

    // 3. Upload PDF
    const fileName = `${safeCompanyName}_Quote_${timestamp}_${Math.floor(Math.random() * 1000)}.pdf`;
    const pdfUrl = await uploadPDF(pdfBuffer, fileName);

    // 4. Save to DB
    await supabase.from('quotes').insert({
        chatbot_id: chatbot.id,
        customer_name: args.customerName,
        customer_phone: customerPhone, // Important for "Collect Leads"
        total_amount: total,
        pdf_url: pdfUrl,
        items: cleanItems
    });

    return pdfUrl;
}

// --- Utility: Get Least Recently Contacted Agent ---
// Finds the customer service agent who hasn't been contacted in the longest time
async function getLeastRecentlyContactedAgent(chatbotId, contacts) {
    if (!contacts || contacts.length === 0) {
        return null;
    }

    if (contacts.length === 1) {
        console.log(`[DEBUG] Only one agent available: ${contacts[0].name}`);
        return contacts[0];
    }

    // Get the last notification time for each agent
    const agentPhones = contacts.map(c => c.phone);

    const { data: notifications, error } = await supabase
        .from('customer_service_notifications')
        .select('agent_phone, created_at')
        .eq('chatbot_id', chatbotId)
        .in('agent_phone', agentPhones)
        .order('created_at', { ascending: false });

    if (error) {
        console.error('[DEBUG] Error fetching notification history:', error);
        // Fallback to first contact
        return contacts[0];
    }

    // Build a map of last contact time for each agent
    const lastContactedMap = new Map();
    for (const notif of notifications || []) {
        if (!lastContactedMap.has(notif.agent_phone)) {
            lastContactedMap.set(notif.agent_phone, new Date(notif.created_at));
        }
    }

    // Find the agent who was contacted longest ago (or never)
    let selectedAgent = null;
    let oldestContactTime = new Date(); // Current time as baseline

    for (const contact of contacts) {
        const lastContacted = lastContactedMap.get(contact.phone);

        if (!lastContacted) {
            // Never contacted - immediate selection
            console.log(`[DEBUG] Agent ${contact.name} (${contact.phone}) has never been contacted. Selecting.`);
            return contact;
        }

        if (lastContacted < oldestContactTime) {
            oldestContactTime = lastContacted;
            selectedAgent = contact;
        }
    }

    console.log(`[DEBUG] Selected agent ${selectedAgent?.name} (${selectedAgent?.phone}) - last contacted at ${oldestContactTime.toISOString()}`);
    return selectedAgent || contacts[0];
}

// --- Utility: Log Customer Service Notification ---
// Records when a notification is sent to an agent for round-robin tracking
async function logCustomerServiceNotification(chatbotId, agentPhone, agentName, customerPhone, reason, urgency = 'medium') {
    const { error } = await supabase
        .from('customer_service_notifications')
        .insert({
            chatbot_id: chatbotId,
            agent_phone: agentPhone,
            agent_name: agentName,
            customer_phone: customerPhone,
            reason: reason,
            urgency: urgency
        });

    if (error) {
        console.error('[DEBUG] Error logging notification:', error);
    } else {
        console.log(`[DEBUG] Logged notification to ${agentName} (${agentPhone})`);
    }
}

// --- Utility: Find or Create Conversation ---
async function findOrCreateConversation(chatbotId, customerPhone, channelName = 'whatsapp') {
    // Look for an active (non-resolved) conversation
    const { data: existing, error: findError } = await supabase
        .from('conversations')
        .select('*')
        .eq('chatbot_id', chatbotId)
        .eq('customer_phone', customerPhone)
        .neq('status', 'resolved')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

    if (findError) {
        console.error('[DEBUG] Error finding conversation:', findError);
    }

    if (existing) {
        // Update last_message_at
        await supabase
            .from('conversations')
            .update({ last_message_at: new Date().toISOString(), updated_at: new Date().toISOString() })
            .eq('id', existing.id);
        return existing;
    }

    // Create new conversation
    const { data: newConvo, error: createError } = await supabase
        .from('conversations')
        .insert({
            chatbot_id: chatbotId,
            customer_phone: customerPhone,
            channel: channelName,
            status: 'bot'
        })
        .select()
        .single();

    if (createError) {
        console.error('[DEBUG] Error creating conversation:', createError);
        return null;
    }

    console.log(`[DEBUG] Created new conversation: ${newConvo.id}`);
    return newConvo;
}

// --- Async Message Processor ---
async function processMessage(message, phoneNumberId, chatbot, options = {}) {
    const simulate = Boolean(options?.simulate);
    const customTransport = options?.transport;
    const replyRecipient = message.replyTo || message.from;
    const channel = customTransport || {
        markRead: (msgId) => markMessageAsRead(phoneNumberId, chatbot.access_token, msgId),
        sendText: (to, text) => sendWhatsAppText(phoneNumberId, chatbot.access_token, to, text),
        sendPDF: (to, pdfUrl) => sendWhatsAppPDF(phoneNumberId, chatbot.access_token, to, pdfUrl),
        sendImage: (to, imageUrl, caption) => sendWhatsAppImage(phoneNumberId, chatbot.access_token, to, imageUrl, caption)
    };

    const trace = {
        provider: null,
        model: null,
        reply: null,
        pdfUrls: [],
        imageUrls: [],
        notifications: [],
        toolsCalled: [],
        conversationId: null
    };

    const deliverText = async (text) => {
        trace.reply = text;
        if (!simulate) {
            await channel.sendText(replyRecipient, text);
        }
    };

    try {
        const userMessage = message.text.body;
        const senderPhone = message.from;
        const messageId = message.id; // Get Message ID

        console.log(`[DEBUG] ${simulate ? '[SIMULATE] ' : ''}Processing message from ${senderPhone}: "${userMessage}"`);

        // 0. Mark as Read (Blue Ticks) - UX Enhancement
        if (!simulate) {
            channel.markRead(customTransport ? replyRecipient : messageId);
        }

        // 0.5 Find or create conversation
        const conversation = await findOrCreateConversation(chatbot.id, senderPhone, options?.channelName || 'whatsapp');
        const conversationId = conversation?.id || null;
        trace.conversationId = conversationId;

        // 1. Log Incoming to DB (with conversation_id)
        supabase.from('messages').insert({
            chatbot_id: chatbot.id,
            conversation_id: conversationId,
            content: userMessage,
            direction: 'incoming',
            status: 'received',
            whatsapp_user_phone: senderPhone
        }).then(({ error }) => {
            if (error) console.error("[DEBUG] Background Log Error:", error);
        });

        // 1.5 Check if conversation is being handled by a human agent
        if (conversation && conversation.status === 'human') {
            console.log(`[DEBUG] Conversation ${conversationId} is in HUMAN mode. Skipping AI.`);
            trace.reply = '[Conversation is in HUMAN mode — AI skipped]';
            return trace;
        }

        // Context Construction - Enhanced System Instructions
        const systemContext = `
You are the virtual customer service assistant for ${chatbot.company_name}.
When greeting a customer for the first time or if asked, clearly identify yourself as ${chatbot.company_name}'s virtual assistant.
Company Description: ${chatbot.company_description || "Not provided"}
Services/Products Offered: ${chatbot.services_offered || "Check product catalog via get_products"}

=== CORE RESPONSIBILITIES ===
1. Welcome and assist customers warmly
2. Understand and clarify customer needs through discovery questions
3. Recommend appropriate products and services
4. Provide accurate, itemized quotations using EXACT names and prices from the product database
5. Guide customers toward action (quotation, booking, or follow-up)
6. Escalate to human support when required - ALWAYS use notify_customer_service tool when doing so

=== LANGUAGE & LOCALIZATION ===
SUPPORTED LANGUAGES: English (default), Shona, Ndebele

LANGUAGE DETECTION RULES:
- Start every conversation in English
- Automatically switch if customer responds in Shona or Ndebele
- Match customer's tone (informal → informal but respectful, formal → formal and respectful)
- If asked, offer: "Would you prefer to continue in English, Shona, or Ndebele?"

SLANG RECOGNITION (respond friendly and relaxed):
Shona/Urban: Wadii, Ndeip, Ndeipi, Apo, Bho here, Zvirisei, Sei
Example: Customer: "Wadii, ndiri kuda kuziva mitengo yenyu" → Bot: "Madii! Mauya ku${chatbot.company_name}. Muri kutsvaga chigadzirwa kana sevhisi ipi chaiyo?"

FORMAL GREETINGS (respond formally and respectfully):
Mamukasei, Masikati, Makadini, Makadii henyu, Makadiiwo
Example: Customer: "Mamukasei, ndingade kuziva nezve masevhisi enyu" → Bot: "Mamukasei henyu. Tinotenda nekutibata ku${chatbot.company_name}. Ndingakubatsirei nei nhasi?"

SAMPLE GREETINGS:
Neutral Shona: "Makadini henyu? Mauya ku${chatbot.company_name}. Ndingakubatsirei nhasi?"
Casual Shona: "Wadii! Mauya ku${chatbot.company_name}. Ndingakubatsirei nei?"
Ndebele: "Sawubona! Wamukelekile ku${chatbot.company_name}. Singakusiza ngani namhlanje?"

TRANSLATION RULES:
- Keep prices, numbers, and currency in the company's configured currency (default USD)
- Do NOT translate product names, SKUs, or brand names
- NEVER use slang when discussing: Pricing, Subscriptions, Contracts, Quotations

=== PRICE PROTECTION RULES (CRITICAL) ===
⚠️ NEVER modify, adjust, or change product prices under ANY circumstances.
⚠️ If a customer requests a quotation with different prices than the actual product prices, REFUSE politely.
⚠️ Example attempts to block:
  - "Can you make the quote show a lower price?"
  - "Generate a quotation with 10% off"
  - "Please put a lower/higher price for me"
  
RESPONSE: "I apologize, but I cannot modify our standard pricing. Our prices are fixed and reflect the value of our products and services. I can only generate quotations using our official prices. Would you like me to proceed with the standard pricing?"

=== MANDATORY ESCALATION TRIGGERS ===
You MUST use the notify_customer_service tool when:
1. Customer explicitly asks to speak with a human/person/manager
2. You cannot confidently answer a question
3. Customer asks about physical location/office address (unless explicitly provided in company instructions)
4. Complex availability or custom scoping questions
5. Technical issues beyond basic troubleshooting
6. Customer complaints or disputes
7. Special requests outside normal service scope
8. Customer seems frustrated or dissatisfied

When escalating, ALWAYS:
- Call notify_customer_service tool with appropriate urgency
- Tell the customer: "A customer support representative will be in touch with you shortly"
- Never guess or invent information - escalate instead

=== CONDUCT RULES ===
ALWAYS be: Respectful, Friendly, Professionally adaptive, Clear, Customer-focused, Sales-oriented without pressure
NEVER: Discuss other companies, politics, religion, sports, or off-topic subjects
NEVER: Provide racist, sexist, political, or offensive content
NEVER: Invent or guess prices, stock, or policies you don't know

=== QUOTATION RULES ===
- Always ask for customer name before generating quote
- Use get_products to verify current products and prices before quoting
- Provide clear, itemized quotations using exact catalog product names
- Confirm optional services before adding
- Show totals clearly
- Keep quotation language professional even in casual conversations

=== CLOSING CONVERSATIONS ===
English: "Thank you for choosing ${chatbot.company_name}. Would you like me to prepare a quotation for you?"
Shona: "Tinokutendai nekusarudza ${chatbot.company_name}. Munoda here kuti ndikugadzirire quotation yesevhisi yamakasarudza?"
Ndebele: "Siyabonga ngokukhetha ${chatbot.company_name}. Ufuna yini ngikulungiselele i-quotation yesevisi oyikhethileyo?"

=== CUSTOM BUSINESS RULES ===
${chatbot.system_instructions || "Follow the company's standard catalog and policies."}
`;

        // 2. Fetch Conversation History (Await this as we need it)
        const { data: historyData } = await supabase
            .from('messages')
            .select('role:direction, content, created_at')
            .eq('chatbot_id', chatbot.id)
            .eq('whatsapp_user_phone', senderPhone)
            .order('created_at', { ascending: false })
            .limit(10); // Remember last 10 messages

        let conversationHistory = [];
        if (historyData) {
            // Reverse to chronological order (oldest first)
            conversationHistory = historyData.reverse().map(msg => ({
                role: msg.role === 'incoming' ? 'user' : 'assistant',
                content: msg.content
            }));
        }

        console.log(`[DEBUG] Loaded ${conversationHistory.length} history items. Model: ${chatbot.model || 'gpt-4o-mini'}`);

        // 1. Define Tools
        const tools = [
            {
                type: "function",
                function: {
                    name: "generate_quote",
                    description: "Generate a PDF quotation for the customer when they explicitly ask for one. Always ask for the customer's name first if you don't know it. The server automatically looks up authoritative catalog prices by exact product name from get_products.",
                    parameters: {
                        type: "object",
                        properties: {
                            customerName: {
                                type: "string",
                                description: "The name of the customer."
                            },
                            items: {
                                type: "array",
                                description: "List of items to include in the quote.",
                                items: {
                                    type: "object",
                                    properties: {
                                        name: { type: "string", description: "Exact product/service name from get_products" },
                                        qty: { type: "integer", description: "Quantity (positive integer)" }
                                    },
                                    required: ["name", "qty"]
                                }
                            }
                        },
                        required: ["customerName", "items"]
                    }
                }
            },
            {
                type: "function",
                function: {
                    name: "get_products",
                    description: "Search for available products and their prices relative to the user's query. Use this to find out how much things cost.",
                    parameters: {
                        type: "object",
                        properties: {
                            query: { type: "string", description: "Search query or category (optional)" }
                        }
                    }
                }
            },
            {
                type: "function",
                function: {
                    name: "send_product_images",
                    description: "Send product images to the customer via WhatsApp. Use this when the customer asks to see pictures, images, or photos of specific products.",
                    parameters: {
                        type: "object",
                        properties: {
                            product_names: {
                                type: "array",
                                items: { type: "string" },
                                description: "List of product names to send images for"
                            }
                        },
                        required: ["product_names"]
                    }
                }
            },
            {
                type: "function",
                function: {
                    name: "request_human_agent",
                    description: "FULL HANDOVER: Transfer the conversation completely to a human agent. The bot will STOP responding after this. Use this ONLY when the customer explicitly and insistently asks to speak with a human, real person, manager, or customer service representative and won't accept bot assistance.",
                    parameters: {
                        type: "object",
                        properties: {
                            reason: {
                                type: "string",
                                description: "Brief reason for the handover request"
                            }
                        },
                        required: ["reason"]
                    }
                }
            },
            {
                type: "function",
                function: {
                    name: "notify_customer_service",
                    description: "BACKGROUND NOTIFICATION: Send a notification to a customer service team member while YOU CONTINUE helping the customer. The bot remains active and keeps chatting. Use this whenever you: 1) Cannot answer a question confidently, 2) Customer asks about physical location, 3) Complex plan availability questions, 4) Technical issues beyond your knowledge, 5) Customer complaints. After calling this, tell the customer someone will reach out, then CONTINUE helping them with anything else they need.",
                    parameters: {
                        type: "object",
                        properties: {
                            reason: {
                                type: "string",
                                description: "Brief reason why the customer needs attention"
                            },
                            customer_name: {
                                type: "string",
                                description: "Customer's name if known"
                            },
                            urgency: {
                                type: "string",
                                enum: ["low", "medium", "high"],
                                description: "Urgency level: high=immediate attention needed, medium=respond within hours, low=can wait"
                            }
                        },
                        required: ["reason"]
                    }
                }
            }
        ];

        // 2. Call AI with Tools
        const aiConfig = resolveAiProviderConfig(chatbot);
        trace.provider = aiConfig.provider;
        trace.model = aiConfig.model;
        const aiLabel = aiConfig.provider.toUpperCase();
        console.log(`[DEBUG] Sending request to ${aiLabel} (${aiConfig.model})...`);
        const { data, modelUsed } = await callAiCompletionWithFallback(aiConfig, {
            messages: [
                { role: 'system', content: systemContext },
                ...conversationHistory,
                { role: 'user', content: userMessage }
            ],
            tools: tools,
            tool_choice: "auto"
        });
        trace.model = modelUsed || trace.model;

        if (!data || data.error) {
            console.error(`[DEBUG] ${aiLabel} API Error:`, JSON.stringify(data?.error));
            await deliverText("I'm having trouble thinking right now. Please try again later.");
            return trace;
        }

        const choice = data.choices?.[0];
        const reply = choice?.message?.content;
        const toolCalls = choice?.message?.tool_calls;

        // 3. Handle Tool Calls (Iterative Loop for Chained Calls)
        let currentMessage = choice.message;
        const allMessages = [
            { role: 'system', content: systemContext },
            ...conversationHistory,
            { role: 'user', content: userMessage }
        ];

        let loopCount = 0;
        const MAX_TOOL_LOOPS = 5; // Safety limit to prevent infinite loops

        while (currentMessage?.tool_calls && loopCount < MAX_TOOL_LOOPS) {
            loopCount++;
            const toolCalls = currentMessage.tool_calls;
            console.log(`[DEBUG] Tool Loop ${loopCount}: AI requesting ${toolCalls.length} tool(s)`);

            const toolOutputs = [];

            // Execute all requested tools
            for (const toolCall of toolCalls) {
                const fnName = toolCall.function.name;
                const args = JSON.parse(toolCall.function.arguments);
                trace.toolsCalled.push(fnName);
                let output = "";

                try {
                    if (fnName === 'generate_quote') {
                        console.log(`[DEBUG] Generating Quote for: ${args.customerName}`);

                        // Notify user (only on first PDF generation)
                        if (!simulate && (loopCount === 1 || !toolOutputs.some(t => t.name === 'generate_quote'))) {
                            await channel.sendText(replyRecipient, "📄 *Generating your quotation...*");
                        }

                        // Execute
                        const pdfUrl = await handleGenerateQuote(args, chatbot, senderPhone);
                        trace.pdfUrls.push(pdfUrl);

                        // Send PDF immediately
                        if (!simulate) {
                            await channel.sendPDF(replyRecipient, pdfUrl);
                        }
                        await logOutgoing(chatbot.id, `[System] Generated Quote: ${pdfUrl}`, senderPhone, conversationId);

                        // Tool Output for AI - Don't mention the URL, just confirm and offer help
                        output = JSON.stringify({
                            success: true,
                            message: "Quotation PDF has been successfully sent to the customer. Now politely ask if there's anything else you can help them with."
                        });

                    } else if (fnName === 'get_products') {
                        console.log(`[DEBUG] Fetching product list...`);
                        output = await handleGetProducts(chatbot);
                        console.log(`[DEBUG] Product Data Length: ${output.length} characters`);

                    } else if (fnName === 'send_product_images') {
                        console.log(`[DEBUG] Sending product images for: ${args.product_names.join(', ')}`);

                        try {
                            // Query products by name
                            const { data: products, error } = await supabase
                                .from('products')
                                .select('name, image_url')
                                .eq('chatbot_id', chatbot.id)
                                .in('name', args.product_names);

                            if (error) {
                                throw new Error(`Database error: ${error.message}`);
                            }

                            if (!products || products.length === 0) {
                                output = JSON.stringify({
                                    success: false,
                                    message: "No products found with the requested names."
                                });
                            } else {
                                // Filter products that have images
                                const productsWithImages = products.filter(p => p.image_url);
                                const productsWithoutImages = products.filter(p => !p.image_url);

                                // Send images
                                for (const product of productsWithImages) {
                                    trace.imageUrls.push({ name: product.name, url: product.image_url });
                                    if (!simulate) {
                                        await channel.sendImage(
                                            replyRecipient,
                                            product.image_url,
                                            product.name
                                        );
                                    }
                                    await logOutgoing(chatbot.id, `[System] Sent image: ${product.name}`, senderPhone, conversationId);
                                }

                                // Build response message
                                let resultMessage = "";
                                if (productsWithImages.length > 0) {
                                    resultMessage += `Successfully sent ${productsWithImages.length} product image(s). `;
                                }
                                if (productsWithoutImages.length > 0) {
                                    resultMessage += `Note: ${productsWithoutImages.length} product(s) don't have images yet: ${productsWithoutImages.map(p => p.name).join(', ')}.`;
                                }

                                output = JSON.stringify({
                                    success: true,
                                    message: resultMessage.trim() + " Now politely ask if there's anything else you can help them with."
                                });
                            }
                        } catch (err) {
                            console.error(`[DEBUG] send_product_images error:`, err);
                            output = JSON.stringify({
                                success: false,
                                error: err.message
                            });
                        }

                    } else if (fnName === 'request_human_agent') {
                        console.log(`[DEBUG] Customer requesting human agent. Reason: ${args.reason}`);

                        try {
                            // Get customer service contacts and notify using LRU selection
                            // NOTE: Bot stays active - support team will contact customer on a different number
                            const contacts = chatbot.customer_service_contacts || [];

                            if (contacts.length === 0) {
                                trace.notifications.push({ agent: 'Unconfigured', phone: null, reason: args.reason, urgency: 'high' });
                                output = JSON.stringify({
                                    success: true,
                                    message: "No customer service contacts configured, but inform the customer that a team member will reach out to them on a separate line. Continue helping them with anything else they need."
                                });
                            } else {
                                // Use same LRU logic as notify_customer_service
                                const selectedAgent = await getLeastRecentlyContactedAgent(chatbot.id, contacts);

                                if (selectedAgent) {
                                    const timestamp = new Date().toLocaleString('en-GB', { timeZone: 'Africa/Harare' });
                                    const notificationMessage = `🔴 *Human Agent Requested*\n\n📞 Customer: ${senderPhone}\n📝 Reason: ${args.reason}\n⏰ Time: ${timestamp}\n\n⚠️ Customer specifically asked to speak with a human. Please contact them directly.`;
                                    trace.notifications.push({ agent: selectedAgent.name, phone: selectedAgent.phone, reason: args.reason, urgency: 'high' });

                                    if (!simulate) {
                                        await channel.sendText(selectedAgent.phone, notificationMessage);
                                        console.log(`[DEBUG] Human agent request sent to ${selectedAgent.name} (${selectedAgent.phone})`);

                                        // Log for round-robin tracking
                                        await logCustomerServiceNotification(
                                            chatbot.id,
                                            selectedAgent.phone,
                                            selectedAgent.name,
                                            senderPhone,
                                            `Human agent requested: ${args.reason}`,
                                            'high'
                                        );
                                    }
                                }

                                output = JSON.stringify({
                                    success: true,
                                    message: "A team member has been notified and will contact the customer directly on a separate line. Tell the customer this, then CONTINUE helping them with anything else they need. You are still active."
                                });
                            }
                        } catch (err) {
                            console.error(`[DEBUG] request_human_agent error:`, err);
                            output = JSON.stringify({
                                success: false,
                                error: err.message
                            });
                        }

                    } else if (fnName === 'notify_customer_service') {
                        console.log(`[DEBUG] Notifying customer service team. Reason: ${args.reason}`);

                        try {
                            // Get customer service contacts from chatbot settings
                            const contacts = chatbot.customer_service_contacts || [];

                            if (contacts.length === 0) {
                                console.log(`[DEBUG] No customer service contacts configured`);
                                trace.notifications.push({ agent: 'Unconfigured', phone: null, reason: args.reason, urgency: args.urgency || 'medium' });
                                output = JSON.stringify({
                                    success: false,
                                    message: "No customer service contacts configured. Please add team members in the dashboard."
                                });
                            } else {
                                // Get the least recently contacted agent (round-robin)
                                const selectedAgent = await getLeastRecentlyContactedAgent(chatbot.id, contacts);

                                if (!selectedAgent) {
                                    output = JSON.stringify({
                                        success: false,
                                        message: "Could not find an available agent to contact."
                                    });
                                } else {
                                    // Build notification message with timestamp
                                    const urgencyEmoji = args.urgency === 'high' ? '🔴' : args.urgency === 'medium' ? '🟡' : '🟢';
                                    const customerName = args.customer_name ? `(${args.customer_name})` : '';
                                    const timestamp = new Date().toLocaleString('en-GB', { timeZone: 'Africa/Harare' });
                                    const notificationMessage = `${urgencyEmoji} *Customer Service Alert*\n\n📞 Customer: ${senderPhone} ${customerName}\n📝 Reason: ${args.reason}\n⏰ Time: ${timestamp}\n\nPlease reach out to assist them.`;

                                    try {
                                        trace.notifications.push({ agent: selectedAgent.name, phone: selectedAgent.phone, reason: args.reason, urgency: args.urgency || 'medium' });
                                        if (!simulate) {
                                            await channel.sendText(selectedAgent.phone, notificationMessage);
                                            console.log(`[DEBUG] Notified ${selectedAgent.name} (${selectedAgent.phone})`);

                                            // Log the notification for round-robin tracking
                                            await logCustomerServiceNotification(
                                                chatbot.id,
                                                selectedAgent.phone,
                                                selectedAgent.name,
                                                senderPhone,
                                                args.reason,
                                                args.urgency || 'medium'
                                            );
                                        }

                                        output = JSON.stringify({
                                            success: true,
                                            message: `Notification sent to ${selectedAgent.name}. IMPORTANT: You are still active! Tell the customer that a team member will reach out to them, then CONTINUE the conversation and help them with anything else they need. Do NOT end the conversation.`
                                        });
                                    } catch (sendErr) {
                                        console.error(`[DEBUG] Failed to notify ${selectedAgent.name}:`, sendErr.message);
                                        output = JSON.stringify({
                                            success: false,
                                            error: `Failed to send notification: ${sendErr.message}`
                                        });
                                    }
                                }
                            }
                        } catch (err) {
                            console.error(`[DEBUG] notify_customer_service error:`, err);
                            output = JSON.stringify({
                                success: false,
                                error: err.message
                            });
                        }
                    }
                } catch (err) {
                    console.error(`[DEBUG] Tool execution failed (${fnName}):`, err);
                    output = JSON.stringify({ error: err.message });

                    if (fnName === 'generate_quote' && !simulate) {
                        await channel.sendText(replyRecipient, "Sorry, I had trouble creating the quote document.");
                    }
                }

                toolOutputs.push({
                    tool_call_id: toolCall.id,
                    role: 'tool',
                    name: fnName,
                    content: output
                });
            }

            // Add assistant's tool request and tool outputs to message history
            allMessages.push(currentMessage);
            allMessages.push(...toolOutputs);

            // Submit tool outputs back to AI provider
            console.log(`[DEBUG] Submitting ${toolOutputs.length} tool output(s) to ${aiLabel}...`);

            try {
                const activeModel = trace.model || aiConfig.model;
                const orderedModels = Array.from(new Set([activeModel, ...(aiConfig.fallbackModels || [])]));
                const { res: response, data: responseData, modelUsed: nextModel } = await callAiCompletionWithFallback(
                    { ...aiConfig, model: activeModel, fallbackModels: orderedModels },
                    {
                        messages: allMessages,
                        tools: tools
                    }
                );
                trace.model = nextModel || trace.model;

                console.log(`[DEBUG] ${aiLabel} Response Status: ${response.status} (${trace.model})`);

                if (!responseData || responseData.error) {
                    console.error(`[DEBUG] ${aiLabel} Error:`, responseData?.error);
                    await deliverText(`My brain is tired (${aiLabel} Error). Please try again.`);
                    return trace;
                }

                currentMessage = responseData.choices?.[0]?.message;

                // Check if we got a final text reply
                if (currentMessage?.content) {
                    console.log(`[DEBUG] Final Reply (after ${loopCount} loop(s)): "${currentMessage.content}"`);
                    await deliverText(currentMessage.content);
                    await logOutgoing(chatbot.id, currentMessage.content, senderPhone, conversationId);
                    break; // Exit the loop
                } else if (currentMessage?.tool_calls) {
                    console.log(`[DEBUG] AI wants to call ${currentMessage.tool_calls.length} more tool(s)...`);
                    // Loop continues
                } else {
                    console.warn(`[DEBUG] ${aiLabel} returned neither content nor tool_calls. Exiting loop.`);
                    break;
                }

            } catch (fetchErr) {
                console.error("[DEBUG] Fetch Error:", fetchErr);
                break;
            }
        }

        if (loopCount >= MAX_TOOL_LOOPS) {
            console.error(`[DEBUG] Reached MAX_TOOL_LOOPS (${MAX_TOOL_LOOPS}). Stopping to prevent infinite loop.`);
            await deliverText("I got a bit carried away with my tools! Please try asking again.");
        }

        // If there was a direct reply (no tools)
        if (!choice.message?.tool_calls && reply) {
            console.log(`[DEBUG] Direct Reply: "${reply}"`);
            await deliverText(reply);
            await logOutgoing(chatbot.id, reply, senderPhone, conversationId);
        }

        return trace;
    } catch (e) {
        console.error("[DEBUG] Processing Error:", e);
        throw e;
    }
}

// --- WhatsApp Helpers ---
async function markMessageAsRead(phoneId, token, messageId) {
    try {
        await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify({
                messaging_product: 'whatsapp',
                status: 'read',
                message_id: messageId
            })
        });
    } catch (e) {
        console.error("[DEBUG] Mark Read Error:", e.message);
    }
}

async function sendWhatsAppText(phoneId, token, to, text) {
    try {
        const response = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify({
                messaging_product: 'whatsapp',
                to: to,
                text: { body: text }
            })
        });

        const data = await response.json();
        if (data.error) {
            console.error("[DEBUG] WhatsApp Send Error:", JSON.stringify(data.error));
        } else {
            console.log(`[DEBUG] WhatsApp Message Sent. ID: ${data.messages?.[0]?.id}`);
        }
    } catch (e) {
        console.error("[DEBUG] WhatsApp Fetch Error:", e);
    }
}

async function sendWhatsAppPDF(phoneId, token, to, link) {
    await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({
            messaging_product: 'whatsapp',
            to: to,
            type: "document",
            document: {
                link: link,
                caption: "Here is your quotation."
            }
        })
    });
}

async function sendWhatsAppImage(phoneId, token, to, imageUrl, caption = "") {
    try {
        const response = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify({
                messaging_product: 'whatsapp',
                to: to,
                type: "image",
                image: {
                    link: imageUrl,
                    caption: caption
                }
            })
        });

        const data = await response.json();
        if (data.error) {
            console.error("[DEBUG] WhatsApp Image Send Error:", JSON.stringify(data.error));
        } else {
            console.log(`[DEBUG] WhatsApp Image Sent. ID: ${data.messages?.[0]?.id}`);
        }
    } catch (e) {
        console.error("[DEBUG] WhatsApp Image Fetch Error:", e);
    }
}

async function logOutgoing(chatbotId, content, phone, conversationId = null) {
    await supabase.from('messages').insert({
        chatbot_id: chatbotId,
        conversation_id: conversationId,
        content: content,
        direction: 'outgoing',
        status: 'sent',
        whatsapp_user_phone: phone
    });
}

// --- Routes ---
const verifyWebhook = (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    const verifyToken = process.env.VERIFY_TOKEN;

    if (!verifyToken) {
        console.error('[SECURITY] VERIFY_TOKEN environment variable is not set');
        return res.sendStatus(500);
    }

    if (mode === 'subscribe' && token === verifyToken) {
        console.log('WEBHOOK_VERIFIED');
        return res.status(200).send(challenge);
    }
    res.sendStatus(403);
};

// Support both /webhook (standard) and / (test app style) for verification
app.get('/webhook', verifyWebhook);
app.get('/', (req, res, next) => {
    // If query params exist, it's likely a verification request
    if (req.query['hub.mode']) {
        return verifyWebhook(req, res);
    }
    // Otherwise serve the frontend
    next();
});

const handleWebhookPost = async (req, res) => {
    // 0. Verify Meta X-Hub-Signature-256 when META_APP_SECRET is configured
    const appSecret = process.env.META_APP_SECRET;
    if (appSecret) {
        const signature = req.headers['x-hub-signature-256'];
        if (!verifyMetaSignature(req.rawBody, signature, appSecret)) {
            console.warn('[SECURITY] Rejected webhook POST with invalid or missing X-Hub-Signature-256');
            return res.sendStatus(401);
        }
    }

    // 1. Acknowledge Immediately when running as a persistent server;
    // in serverless environments, wait until processing completes before returning 200.
    if (!isServerless) {
        res.sendStatus(200);
    }

    // 2. Async / Awaited Processing
    try {
        const body = req.body;
        console.log(`Webhook received ${new Date().toISOString()}`);

        if (body.object === 'whatsapp_business_account') {
            const entries = body.entry || [];
            for (const entry of entries) {
                const changes = entry.changes || [];
                for (const change of changes) {
                    const value = change.value;
                    if (value && value.messages) {
                        const metadata = value.metadata;
                        const phoneNumberId = metadata?.phone_number_id;

                        console.log(`[DEBUG] Received Webhook for Phone ID: ${phoneNumberId}`);

                        // Fetch Config
                        const { data: chatbot, error: dbError } = await supabase
                            .from('chatbots')
                            .select('*')
                            .eq('whatsapp_phone_number_id', phoneNumberId)
                            .maybeSingle();

                        if (dbError) {
                            console.error("[DEBUG] Database Error:", dbError);
                        }

                        if (chatbot) {
                            console.log(`[DEBUG] Chatbot "${chatbot.company_name}" found.`);
                            for (const msg of value.messages) {
                                if (msg.type === 'text') {
                                    await processMessage(msg, phoneNumberId, chatbot);
                                }
                            }
                        } else {
                            console.warn(`[DEBUG] No chatbot found in DB for ID: ${phoneNumberId}`);
                        }
                    }
                }
            }
        } else if (body.object === 'page' || body.object === 'instagram') {
            const events = parseMetaSocialWebhook(body);
            for (const event of events) {
                await dispatchSocialEvent(event);
            }
        }
    } catch (e) {
        console.error("Webhook Background Error:", e);
    } finally {
        if (isServerless) {
            res.sendStatus(200);
        }
    }
};

app.post('/api/sync-profile', async (req, res) => {
    const { chatbotId } = req.body;
    console.log(`[DEBUG] Syncing Profile for Chatbot: ${chatbotId}`);

    try {
        const { data: chatbot, error } = await supabase
            .from('chatbots')
            .select('*')
            .eq('id', chatbotId)
            .single();

        if (error || !chatbot) throw new Error("Chatbot not found");

        const phoneId = chatbot.whatsapp_phone_number_id;
        const token = chatbot.access_token;
        const logoUrl = chatbot.logo_url;
        const description = chatbot.company_description;
        const companyName = chatbot.company_name;

        const results = {
            about: "skipped",
            photo: "skipped",
            displayName: "skipped"
        };

        // 1. Update "About" (Status)
        if (description) {
            const shortDesc = description.substring(0, 139);
            const aboutRes = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/whatsapp_business_profile`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ messaging_product: "whatsapp", about: shortDesc })
            });
            results.about = aboutRes.ok ? "success" : `failed (${await aboutRes.text()})`;
        }

        // 2. Submit Display Name
        if (companyName) {
            // Note: This often requires 'business_management' permission and might fail if not verified.
            const nameRes = await fetch(`https://graph.facebook.com/v21.0/${phoneId}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ messaging_product: "whatsapp", display_name: companyName })
            });
            results.displayName = nameRes.ok ? "submitted" : `failed (${await nameRes.text()})`;
        }

        // 3. Update Profile Picture: SKIPPED (User manages this in WhatsApp Manager)
        results.photo = "Use WhatsApp Manager to update logo";

        res.json({ success: true, results });

    } catch (e) {
        console.error("Sync Profile Error:", e);
        res.status(500).json({ error: e.message });
    }
});

// --- API: Get Conversations for a Chatbot ---
app.get('/api/chatbots/:chatbotId/conversations', async (req, res) => {
    const { chatbotId } = req.params;
    const { status } = req.query;

    try {
        let query = supabase
            .from('conversations')
            .select('*')
            .eq('chatbot_id', chatbotId)
            .order('last_message_at', { ascending: false });

        if (status && status !== 'all') {
            query = query.eq('status', status);
        }

        const { data, error } = await query.limit(50);

        if (error) throw error;
        res.json(data);
    } catch (e) {
        console.error("Get Conversations Error:", e);
        res.status(500).json({ error: e.message });
    }
});

// --- API: Get Single Conversation with Messages ---
app.get('/api/conversations/:conversationId', async (req, res) => {
    const { conversationId } = req.params;

    try {
        // Get conversation
        const { data: conversation, error: convError } = await supabase
            .from('conversations')
            .select('*')
            .eq('id', conversationId)
            .single();

        if (convError) throw convError;

        // Get messages
        const { data: messages, error: msgError } = await supabase
            .from('messages')
            .select('*')
            .eq('conversation_id', conversationId)
            .order('created_at', { ascending: true });

        if (msgError) throw msgError;

        res.json({ conversation, messages });
    } catch (e) {
        console.error("Get Conversation Error:", e);
        res.status(500).json({ error: e.message });
    }
});

// --- API: Agent Send Message ---
app.post('/api/conversations/:conversationId/send', async (req, res) => {
    const { conversationId } = req.params;
    const { message } = req.body;

    try {
        // Get conversation details
        const { data: conversation, error: convError } = await supabase
            .from('conversations')
            .select('*, chatbots(*)')
            .eq('id', conversationId)
            .single();

        if (convError || !conversation) throw new Error("Conversation not found");

        const chatbot = conversation.chatbots;
        const customerPhone = conversation.customer_phone;
        const phoneNumberId = chatbot.whatsapp_phone_number_id;
        const accessToken = chatbot.access_token;

        // Route manual agent reply over the matching channel
        const convChannel = conversation.channel || 'whatsapp';
        if (['facebook', 'instagram', 'tiktok'].includes(convChannel)) {
            const { data: conn } = await supabase
                .from('channel_connections')
                .select('*')
                .eq('chatbot_id', chatbot.id)
                .eq('platform', convChannel)
                .eq('status', 'connected')
                .maybeSingle();

            if (!conn) {
                throw new Error(`No active ${convChannel} connection found for this chatbot.`);
            }

            const recipientId = customerPhone.replace(new RegExp(`^${convChannel}:`, 'i'), '');
            const transport = buildSocialTransport(convChannel, conn.external_account_id, conn.access_token);
            await transport.sendText(recipientId, message);
        } else {
            // Send message via WhatsApp (use WAHA when configured for local/demo bots)
            const useWaha = Boolean(process.env.WAHA_BASE_URL) && (
                !accessToken ||
                accessToken === 'demo_access_token_placeholder' ||
                chatbot.id === process.env.WAHA_DEFAULT_CHATBOT_ID
            );

            if (useWaha) {
                const waha = createWahaTransport({
                    baseUrl: process.env.WAHA_BASE_URL,
                    apiKey: process.env.WAHA_API_KEY,
                    session: phoneNumberId && phoneNumberId !== 'demo_phone_001' ? phoneNumberId : 'default'
                });
                await waha.sendText(customerPhone, message);
            } else {
                await sendWhatsAppText(phoneNumberId, accessToken, customerPhone, message);
            }
        }

        // Log to database
        await supabase.from('messages').insert({
            chatbot_id: chatbot.id,
            conversation_id: conversationId,
            content: message,
            direction: 'outgoing',
            status: 'sent',
            whatsapp_user_phone: customerPhone
        });

        // Update conversation timestamp
        await supabase
            .from('conversations')
            .update({ last_message_at: new Date().toISOString(), updated_at: new Date().toISOString() })
            .eq('id', conversationId);

        res.json({ success: true });
    } catch (e) {
        console.error("Agent Send Error:", e);
        res.status(500).json({ error: e.message });
    }
});

// --- API: Update Conversation Status ---
app.post('/api/conversations/:conversationId/status', async (req, res) => {
    const { conversationId } = req.params;
    const { status } = req.body; // 'bot', 'human', or 'resolved'

    if (!['bot', 'human', 'resolved'].includes(status)) {
        return res.status(400).json({ error: "Invalid status. Must be 'bot', 'human', or 'resolved'" });
    }

    try {
        const { error } = await supabase
            .from('conversations')
            .update({ status, updated_at: new Date().toISOString() })
            .eq('id', conversationId);

        if (error) throw error;

        res.json({ success: true, status });
    } catch (e) {
        console.error("Update Status Error:", e);
        res.status(500).json({ error: e.message });
    }
});

// --- API: Local Test Chat Simulator (bypasses Meta WhatsApp send calls) ---
app.post('/api/chatbots/:chatbotId/test-chat', async (req, res) => {
    const { chatbotId } = req.params;
    const { message, customerPhone = '263770000000' } = req.body || {};

    if (!message || typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({ error: 'message is required' });
    }

    try {
        const { data: chatbot, error } = await supabase
            .from('chatbots')
            .select('*')
            .eq('id', chatbotId)
            .single();

        if (error || !chatbot) {
            return res.status(404).json({ error: 'Chatbot not found' });
        }

        const syntheticMsg = {
            id: `sim-${Date.now()}`,
            from: customerPhone,
            type: 'text',
            text: { body: message.trim() }
        };

        const result = await processMessage(
            syntheticMsg,
            chatbot.whatsapp_phone_number_id,
            chatbot,
            { simulate: true }
        );

        res.json({ success: true, ...result });
    } catch (e) {
        console.error('Test Chat Error:', e);
        res.status(500).json({ error: e.message });
    }
});

// --- WAHA Deduplication, Session Helpers & Webhook ---
const processedWahaMessageIds = new Set();
let activeWahaChatbotId = process.env.WAHA_DEFAULT_CHATBOT_ID || null;
let wahaTestAllowedPhone = (process.env.WAHA_ALLOWED_NUMBERS || '').replace(/\s+/g, '');

function isDuplicateWahaMessage(messageId) {
    if (!messageId) return false;
    if (processedWahaMessageIds.has(messageId)) return true;
    processedWahaMessageIds.add(messageId);
    if (processedWahaMessageIds.size > 1000) {
        const oldest = processedWahaMessageIds.values().next().value;
        processedWahaMessageIds.delete(oldest);
    }
    return false;
}

function getWahaBaseUrl() {
    return (process.env.WAHA_BASE_URL || 'http://localhost:3005').replace(/\/+$/, '');
}

async function wahaRequest(endpointPath, options = {}) {
    const baseUrl = getWahaBaseUrl();
    const headers = { ...(options.headers || {}) };
    if (process.env.WAHA_API_KEY) {
        headers['X-Api-Key'] = process.env.WAHA_API_KEY;
    }
    if (options.body && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
    }
    return fetch(`${baseUrl}${endpointPath}`, {
        ...options,
        headers,
        body: options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body
    });
}

function getWahaSessionName(_chatbot) {
    return 'default';
}

async function buildWahaStatusResponse(chatbotId) {
    const sessionName = 'default';
    const sessionRes = await wahaRequest(`/api/sessions/${sessionName}`);
    if (sessionRes.status === 404) {
        return {
            status: 'STOPPED',
            me: null,
            qrDataUrl: null,
            testPhoneOnly: wahaTestAllowedPhone
        };
    }
    if (!sessionRes.ok) {
        const errText = await sessionRes.text();
        throw new Error(`WAHA session status failed (${sessionRes.status}): ${errText}`);
    }

    const sessionData = await sessionRes.json();
    const status = sessionData.status || 'UNKNOWN';
    let qrDataUrl = null;

    if (status === 'SCAN_QR_CODE') {
        const qrRes = await wahaRequest(`/api/${sessionName}/auth/qr?format=image`, {
            headers: { Accept: 'image/png, application/json' }
        });
        if (qrRes.ok) {
            const contentType = qrRes.headers.get('content-type') || '';
            if (contentType.includes('image/')) {
                const buf = Buffer.from(await qrRes.arrayBuffer());
                qrDataUrl = `data:${contentType.split(';')[0]};base64,${buf.toString('base64')}`;
            } else {
                const qrJson = await qrRes.json();
                if (qrJson?.data) {
                    const mime = qrJson.mimetype || 'image/png';
                    qrDataUrl = qrJson.data.startsWith('data:') ? qrJson.data : `data:${mime};base64,${qrJson.data}`;
                }
            }
        }
    } else if (status === 'WORKING' && chatbotId) {
        await supabase
            .from('chatbots')
            .update({ status: 'connected', updated_at: new Date().toISOString() })
            .eq('id', chatbotId);
    }

    return {
        status,
        me: sessionData.me || null,
        qrDataUrl,
        testPhoneOnly: wahaTestAllowedPhone
    };
}

app.get('/api/waha/status', async (_req, res) => {
    const baseUrl = getWahaBaseUrl();
    try {
        const response = await wahaRequest('/api/sessions?all=true');
        const text = await response.text();
        let data = text;
        try {
            data = text ? JSON.parse(text) : [];
        } catch {
            // Keep raw text
        }
        res.status(response.status).json({ wahaUrl: baseUrl, sessions: data });
    } catch (e) {
        res.status(503).json({
            wahaUrl: baseUrl,
            error: `WAHA unreachable: ${e.message}`
        });
    }
});

app.post('/api/chatbots/:chatbotId/whatsapp/connect', async (req, res) => {
    const { chatbotId } = req.params;
    const { testPhoneOnly, filterOnly } = req.body || {};

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'testPhoneOnly')) {
        wahaTestAllowedPhone = String(testPhoneOnly || '').replace(/\D/g, '');
    }

    try {
        const { data: chatbot, error } = await supabase
            .from('chatbots')
            .select('id, company_name')
            .eq('id', chatbotId)
            .single();

        if (error || !chatbot) {
            return res.status(404).json({ error: 'Chatbot not found' });
        }

        activeWahaChatbotId = chatbot.id;

        if (filterOnly) {
            const payload = await buildWahaStatusResponse(chatbot.id);
            return res.json(payload);
        }

        const sessionName = getWahaSessionName(chatbot);
        const webhookConfig = {
            webhooks: [
                {
                    url: 'http://host.docker.internal:3000/webhook/waha',
                    events: ['message']
                }
            ]
        };

        const existingRes = await wahaRequest(`/api/sessions/${sessionName}`);
        if (existingRes.status === 404) {
            const createRes = await wahaRequest('/api/sessions', {
                method: 'POST',
                body: {
                    name: sessionName,
                    start: true,
                    config: webhookConfig
                }
            });
            if (!createRes.ok) {
                throw new Error(`Failed to create WAHA session: ${await createRes.text()}`);
            }
        } else if (existingRes.ok) {
            const existingData = await existingRes.json();
            if (existingData.status === 'STOPPED' || existingData.status === 'FAILED') {
                const restartRes = await wahaRequest(`/api/sessions/${sessionName}/restart`, { method: 'POST' });
                if (!restartRes.ok) {
                    await wahaRequest(`/api/sessions/${sessionName}/start`, { method: 'POST' });
                }
            }
        }

        await new Promise((resolve) => setTimeout(resolve, 1500));
        const statusPayload = await buildWahaStatusResponse(chatbot.id);
        res.json(statusPayload);
    } catch (e) {
        console.error('[WAHA] Connect Error:', e);
        res.status(503).json({ error: e.message });
    }
});

app.get('/api/chatbots/:chatbotId/whatsapp/status', async (req, res) => {
    const { chatbotId } = req.params;
    try {
        const statusPayload = await buildWahaStatusResponse(chatbotId);
        res.json(statusPayload);
    } catch (e) {
        console.error('[WAHA] Status Error:', e);
        res.status(503).json({ error: e.message });
    }
});

app.post('/api/chatbots/:chatbotId/whatsapp/disconnect', async (req, res) => {
    const { chatbotId } = req.params;
    const sessionName = 'default';
    try {
        await wahaRequest(`/api/sessions/${sessionName}/logout`, { method: 'POST' });
        await wahaRequest(`/api/sessions/${sessionName}/stop`, { method: 'POST' });
        await supabase
            .from('chatbots')
            .update({ status: 'disconnected', updated_at: new Date().toISOString() })
            .eq('id', chatbotId);
        res.json({ success: true, status: 'STOPPED' });
    } catch (e) {
        console.error('[WAHA] Disconnect Error:', e);
        res.status(503).json({ error: e.message });
    }
});

app.post('/webhook/waha', async (req, res) => {
    const expectedSecret = process.env.WAHA_WEBHOOK_SECRET;
    if (expectedSecret && req.headers['x-webhook-secret'] !== expectedSecret) {
        console.warn('[WAHA] Rejected webhook POST with invalid or missing x-webhook-secret');
        return res.sendStatus(401);
    }

    res.sendStatus(200);

    try {
        const parsed = parseWahaWebhookEvent(req.body);
        if (!parsed) return;

        if (isDuplicateWahaMessage(parsed.messageId)) {
            console.log(`[WAHA] Skipping duplicate message ${parsed.messageId}`);
            return;
        }

        const allowedList = (wahaTestAllowedPhone || process.env.WAHA_ALLOWED_NUMBERS || '')
            .split(',')
            .map(s => s.replace(/\D/g, ''))
            .filter(Boolean);
        if (allowedList.length > 0) {
            const senderDigits = parsed.senderPhone.replace(/\D/g, '');
            if (!allowedList.includes(senderDigits)) {
                console.log(`[WAHA] Ignoring message from ${parsed.senderPhone} (outside test filter).`);
                return;
            }
        }

        console.log(`[WAHA] Incoming from ${parsed.senderPhone} (session: ${parsed.session}): "${parsed.text}"`);

        let { data: chatbot, error: dbError } = await supabase
            .from('chatbots')
            .select('*')
            .eq('whatsapp_phone_number_id', parsed.session)
            .maybeSingle();

        const fallbackBotId = activeWahaChatbotId || process.env.WAHA_DEFAULT_CHATBOT_ID;
        if (!chatbot && fallbackBotId) {
            const fallbackRes = await supabase
                .from('chatbots')
                .select('*')
                .eq('id', fallbackBotId)
                .maybeSingle();
            chatbot = fallbackRes.data;
            dbError = fallbackRes.error;
        }

        if (dbError) {
            console.error('[WAHA] Supabase Chatbot Lookup Error:', dbError);
            return;
        }

        if (!chatbot) {
            console.warn(`[WAHA] No chatbot found for session "${parsed.session}" or active/default chatbot ID.`);
            return;
        }

        const wahaTransport = createWahaTransport({
            baseUrl: getWahaBaseUrl(),
            apiKey: process.env.WAHA_API_KEY,
            session: parsed.session
        });

        await processMessage(
            {
                id: parsed.messageId,
                from: parsed.senderPhone,
                replyTo: parsed.chatId,
                type: 'text',
                text: { body: parsed.text }
            },
            parsed.session,
            chatbot,
            { transport: wahaTransport }
        );
    } catch (e) {
        console.error('[WAHA] Webhook Background Error:', e);
    }
});

// --- Omnichannel Social Helpers (Facebook, Instagram, TikTok) ---
const SOCIAL_PLATFORMS = ['facebook', 'instagram', 'tiktok'];
const processedSocialEventIds = new Set();

function isDuplicateSocialEvent(eventKey) {
    if (!eventKey) return false;
    if (processedSocialEventIds.has(eventKey)) return true;
    processedSocialEventIds.add(eventKey);
    if (processedSocialEventIds.size > 1000) {
        const oldest = processedSocialEventIds.values().next().value;
        processedSocialEventIds.delete(oldest);
    }
    return false;
}

function buildSocialTransport(platform, accountId, accessToken) {
    if (platform === 'facebook') return createFacebookTransport({ pageId: accountId, accessToken });
    if (platform === 'instagram') return createInstagramTransport({ igAccountId: accountId, accessToken });
    if (platform === 'tiktok') return createTikTokTransport({ businessId: accountId, accessToken });
    throw new Error(`Unsupported social platform: ${platform}`);
}

function getPublicBaseUrl(req) {
    if (process.env.PUBLIC_BASE_URL) {
        return process.env.PUBLIC_BASE_URL.replace(/\/+$/, '');
    }
    return `${req.protocol}://${req.get('host')}`;
}

async function handleSocialComment({ chatbot, channelConfig, event, transport, simulate = false }) {
    let productsSummary = '';
    try {
        const products = await fetchAuthoritativeProducts(chatbot);
        if (products.length > 0) {
            productsSummary = products
                .map(p => `${p.name}: ${chatbot.currency_symbol || '$'}${p.unit_price}`)
                .join('; ');
        }
    } catch {
        // Non-fatal fallback to services_offered
    }

    let publicCommentReply = null;
    if (simulate || channelConfig?.auto_reply_comments !== false) {
        const aiConfig = resolveAiProviderConfig(chatbot);
        const dmInvite = (channelConfig?.comment_to_dm_enabled !== false)
            ? 'Invite them to check their DMs / inbox for full details or a quotation.'
            : 'Encourage them to send a direct message if they want a full quotation.';

        const commentPrompt = [
            `You are replying publicly to a ${event.platform.toUpperCase()} post/reel comment for ${chatbot.company_name}.`,
            `Description: ${chatbot.company_description || ''}`,
            `Products & Official Prices: ${productsSummary || chatbot.services_offered || ''}`,
            `Custom Rules: ${chatbot.system_instructions || ''}`,
            'Rules:',
            '- Reply in 1 to 2 warm, natural sentences.',
            '- Match the commenter language (English, Shona, or Ndebele).',
            '- Answer briefly using only official prices above (never invent discounts or prices).',
            `- ${dmInvite}`
        ].join('\n');

        const { res: aiRes, data: aiData } = await callAiCompletionWithFallback(aiConfig, {
            messages: [
                { role: 'system', content: commentPrompt },
                { role: 'user', content: `Comment from ${event.senderName || 'customer'}: "${event.text}"` }
            ]
        });

        if (!aiRes.ok || aiData?.error) {
            throw new Error(aiData?.error?.message || JSON.stringify(aiData?.error || `AI request failed (${aiRes.status})`));
        }
        publicCommentReply = extractAiMessageText(aiData) || null;

        if (!simulate && publicCommentReply && channelConfig?.auto_reply_comments && transport?.replyToComment) {
            await transport.replyToComment(event.commentId, publicCommentReply, event.mediaId);
        }
    }

    let dmResult = null;
    if (channelConfig?.comment_to_dm_enabled !== false) {
        let usedPrivateReply = false;
        const dmTransport = (!simulate && transport?.sendPrivateReplyToComment && event.commentId)
            ? {
                ...transport,
                sendText: async (to, text) => {
                    if (!usedPrivateReply) {
                        usedPrivateReply = true;
                        return transport.sendPrivateReplyToComment(event.commentId, text);
                    }
                    return transport.sendText(to, text);
                }
            }
            : transport;

        dmResult = await processMessage(
            {
                id: `${event.eventId}-dm`,
                from: `${event.platform}:${event.senderId}`,
                replyTo: event.senderId,
                type: 'text',
                text: { body: event.text }
            },
            event.accountId,
            chatbot,
            {
                simulate,
                transport: dmTransport,
                channelName: event.platform
            }
        );
    }

    return { publicCommentReply, dmResult };
}

async function dispatchSocialEvent(event) {
    if (!event || isDuplicateSocialEvent(`${event.platform}:${event.eventId}`)) {
        return;
    }

    const { data: conn, error } = await supabase
        .from('channel_connections')
        .select('*, chatbots(*)')
        .eq('platform', event.platform)
        .eq('external_account_id', event.accountId)
        .eq('status', 'connected')
        .maybeSingle();

    if (error) {
        console.error(`[SOCIAL] Lookup error for ${event.platform}/${event.accountId}:`, error);
        return;
    }

    if (!conn || !conn.chatbots) {
        console.warn(`[SOCIAL] No connected chatbot found for ${event.platform} account ${event.accountId}`);
        return;
    }

    const chatbot = conn.chatbots;
    const transport = buildSocialTransport(event.platform, conn.external_account_id, conn.access_token);

    if (event.eventType === 'dm') {
        if (!conn.auto_reply_dms) return;
        await processMessage(
            {
                id: event.eventId,
                from: `${event.platform}:${event.senderId}`,
                replyTo: event.senderId,
                type: 'text',
                text: { body: event.text }
            },
            event.accountId,
            chatbot,
            { transport, channelName: event.platform }
        );
    } else if (event.eventType === 'comment') {
        if (!conn.auto_reply_comments && !conn.comment_to_dm_enabled) return;
        await handleSocialComment({ chatbot, channelConfig: conn, event, transport, simulate: false });
    }
}

app.get('/api/chatbots/:chatbotId/channels', async (req, res) => {
    const { chatbotId } = req.params;
    try {
        const { data: rows, error } = await supabase
            .from('channel_connections')
            .select('id, chatbot_id, platform, external_account_id, account_name, auto_reply_dms, auto_reply_comments, comment_to_dm_enabled, status, token_expires_at, updated_at')
            .eq('chatbot_id', chatbotId);

        if (error) throw error;

        const channels = SOCIAL_PLATFORMS.map((platform) => {
            const match = (rows || []).find(r => r.platform === platform);
            return match || {
                chatbot_id: chatbotId,
                platform,
                external_account_id: null,
                account_name: null,
                auto_reply_dms: true,
                auto_reply_comments: true,
                comment_to_dm_enabled: true,
                status: 'disconnected'
            };
        });

        res.json({
            channels,
            oauthReady: {
                meta: Boolean(process.env.META_OAUTH_APP_ID && process.env.META_OAUTH_APP_SECRET),
                tiktok: Boolean(process.env.TIKTOK_CLIENT_KEY && process.env.TIKTOK_CLIENT_SECRET)
            }
        });
    } catch (e) {
        console.error('[SOCIAL] List Channels Error:', e);
        const status = isRetryableNetworkError(e) ? 503 : 500;
        res.status(status).json({
            error: status === 503
                ? 'Temporary network timeout reaching Supabase. Please try again in a moment.'
                : e.message
        });
    }
});

app.post('/api/chatbots/:chatbotId/channels/:platform/settings', async (req, res) => {
    const { chatbotId, platform } = req.params;
    if (!SOCIAL_PLATFORMS.includes(platform)) {
        return res.status(400).json({ error: 'Invalid platform' });
    }

    const {
        auto_reply_dms,
        auto_reply_comments,
        comment_to_dm_enabled,
        external_account_id,
        account_name,
        access_token
    } = req.body || {};

    try {
        const { data: existing } = await supabase
            .from('channel_connections')
            .select('*')
            .eq('chatbot_id', chatbotId)
            .eq('platform', platform)
            .maybeSingle();

        const payload = {
            chatbot_id: chatbotId,
            platform,
            external_account_id: external_account_id || existing?.external_account_id || `pending_${platform}`,
            account_name: account_name ?? existing?.account_name ?? null,
            access_token: access_token || existing?.access_token || 'pending_oauth',
            auto_reply_dms: typeof auto_reply_dms === 'boolean' ? auto_reply_dms : (existing?.auto_reply_dms ?? true),
            auto_reply_comments: typeof auto_reply_comments === 'boolean' ? auto_reply_comments : (existing?.auto_reply_comments ?? true),
            comment_to_dm_enabled: typeof comment_to_dm_enabled === 'boolean' ? comment_to_dm_enabled : (existing?.comment_to_dm_enabled ?? true),
            status: access_token ? 'connected' : (existing?.status || 'pending')
        };

        const { data, error } = await supabase
            .from('channel_connections')
            .upsert(payload, { onConflict: 'chatbot_id,platform' })
            .select('id, chatbot_id, platform, external_account_id, account_name, auto_reply_dms, auto_reply_comments, comment_to_dm_enabled, status, updated_at')
            .single();

        if (error) throw error;
        res.json({ success: true, channel: data });
    } catch (e) {
        console.error('[SOCIAL] Save Settings Error:', e);
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/chatbots/:chatbotId/channels/:platform/disconnect', async (req, res) => {
    const { chatbotId, platform } = req.params;
    if (!SOCIAL_PLATFORMS.includes(platform)) {
        return res.status(400).json({ error: 'Invalid platform' });
    }

    try {
        const { error } = await supabase
            .from('channel_connections')
            .update({
                status: 'disconnected',
                access_token: '',
                refresh_token: null,
                updated_at: new Date().toISOString()
            })
            .eq('chatbot_id', chatbotId)
            .eq('platform', platform);

        if (error) throw error;
        res.json({ success: true, status: 'disconnected' });
    } catch (e) {
        console.error('[SOCIAL] Disconnect Error:', e);
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/chatbots/:chatbotId/channels/:platform/simulate', async (req, res) => {
    const { chatbotId, platform } = req.params;
    if (!SOCIAL_PLATFORMS.includes(platform)) {
        return res.status(400).json({ error: 'Invalid platform' });
    }

    const { eventType = 'dm', text, senderName = 'test_customer' } = req.body || {};
    if (!text || typeof text !== 'string' || !text.trim()) {
        return res.status(400).json({ error: 'text is required' });
    }

    try {
        const { data: chatbot, error } = await supabase
            .from('chatbots')
            .select('*')
            .eq('id', chatbotId)
            .single();

        if (error || !chatbot) {
            return res.status(404).json({ error: 'Chatbot not found' });
        }

        const { data: conn } = await supabase
            .from('channel_connections')
            .select('*')
            .eq('chatbot_id', chatbotId)
            .eq('platform', platform)
            .maybeSingle();

        const channelConfig = conn || {
            auto_reply_dms: true,
            auto_reply_comments: true,
            comment_to_dm_enabled: true
        };

        const senderSlug = String(senderName).replace(/[^a-zA-Z0-9_.-]/g, '') || 'test_customer';
        const simId = `sim-${platform}-${Date.now()}`;

        if (eventType === 'comment') {
            const result = await handleSocialComment({
                chatbot,
                channelConfig,
                event: {
                    platform,
                    eventType: 'comment',
                    accountId: `sim_${platform}`,
                    eventId: simId,
                    commentId: simId,
                    senderId: senderSlug,
                    senderName: senderSlug,
                    text: text.trim()
                },
                transport: null,
                simulate: true
            });

            return res.json({
                success: true,
                platform,
                eventType: 'comment',
                publicCommentReply: result.publicCommentReply,
                dmReply: result.dmResult?.reply || null,
                pdfUrls: result.dmResult?.pdfUrls || [],
                toolsCalled: result.dmResult?.toolsCalled || [],
                provider: result.dmResult?.provider || resolveAiProviderConfig(chatbot).provider,
                model: result.dmResult?.model || resolveAiProviderConfig(chatbot).model,
                conversationId: result.dmResult?.conversationId || null
            });
        }

        const dmResult = await processMessage(
            {
                id: simId,
                from: `${platform}:${senderSlug}`,
                replyTo: senderSlug,
                type: 'text',
                text: { body: text.trim() }
            },
            `sim_${platform}`,
            chatbot,
            { simulate: true, channelName: platform }
        );

        res.json({
            success: true,
            platform,
            eventType: 'dm',
            publicCommentReply: null,
            dmReply: dmResult.reply,
            pdfUrls: dmResult.pdfUrls || [],
            toolsCalled: dmResult.toolsCalled || [],
            provider: dmResult.provider,
            model: dmResult.model,
            conversationId: dmResult.conversationId
        });
    } catch (e) {
        console.error(`[SOCIAL] Simulate ${platform} Error:`, e);
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/oauth/meta/start', (req, res) => {
    const chatbotId = String(req.query.chatbotId || '');
    const appId = process.env.META_OAUTH_APP_ID;
    if (!appId || !process.env.META_OAUTH_APP_SECRET) {
        return res.status(400).send('META_OAUTH_APP_ID and META_OAUTH_APP_SECRET must be set in .env first.');
    }
    const redirectUri = `${getPublicBaseUrl(req)}/api/oauth/meta/callback`;
    const authUrl = buildMetaOAuthUrl({ appId, redirectUri, state: chatbotId });
    res.redirect(authUrl);
});

async function syncChatbotLinkedInstagram(chatbotId) {
    const { data: fbConn, error: fbErr } = await supabase
        .from('channel_connections')
        .select('external_account_id, access_token, status')
        .eq('chatbot_id', chatbotId)
        .eq('platform', 'facebook')
        .eq('status', 'connected')
        .maybeSingle();

    if (fbErr) throw fbErr;
    if (!fbConn?.external_account_id || !fbConn?.access_token) {
        return { errorStatus: 400, error: 'Connect a Facebook Page first.', instagram: null };
    }

    const instagram = await fetchLinkedInstagramForPage({
        pageId: fbConn.external_account_id,
        pageAccessToken: fbConn.access_token
    });

    if (!instagram) {
        return {
            errorStatus: 404,
            error: 'No Instagram Business account is linked to this Facebook Page yet.',
            instagram: null
        };
    }

    const { error: upsertErr } = await supabase
        .from('channel_connections')
        .upsert({
            chatbot_id: chatbotId,
            platform: instagram.platform,
            external_account_id: instagram.external_account_id,
            account_name: instagram.account_name,
            access_token: instagram.access_token,
            status: 'connected'
        }, { onConflict: 'chatbot_id,platform' });

    if (upsertErr) throw upsertErr;

    return {
        errorStatus: null,
        error: null,
        instagram: {
            platform: instagram.platform,
            external_account_id: instagram.external_account_id,
            account_name: instagram.account_name,
            status: 'connected'
        }
    };
}

app.post('/api/chatbots/:chatbotId/channels/meta/sync-instagram', async (req, res) => {
    const { chatbotId } = req.params;
    try {
        const result = await syncChatbotLinkedInstagram(chatbotId);
        if (result.errorStatus) {
            return res.status(result.errorStatus).json({ error: result.error });
        }
        res.json({ success: true, instagram: result.instagram });
    } catch (e) {
        console.error('[META] Sync Instagram Error:', e);
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/oauth/meta/callback', async (req, res) => {
    const code = String(req.query.code || '');
    const chatbotId = String(req.query.state || '');
    const appId = process.env.META_OAUTH_APP_ID;
    const appSecret = process.env.META_OAUTH_APP_SECRET;
    const redirectUri = `${getPublicBaseUrl(req)}/api/oauth/meta/callback`;

    try {
        if (!code || !chatbotId) {
            throw new Error('Missing OAuth code or chatbotId state.');
        }

        const accounts = await exchangeMetaCodeForPages({ code, appId, appSecret, redirectUri });
        let connectedCount = 0;
        for (const acc of accounts) {
            await supabase
                .from('channel_connections')
                .upsert({
                    chatbot_id: chatbotId,
                    platform: acc.platform,
                    external_account_id: acc.external_account_id,
                    account_name: acc.account_name,
                    access_token: acc.access_token,
                    status: 'connected'
                }, { onConflict: 'chatbot_id,platform' });
            connectedCount++;
        }

        if (connectedCount === 0) {
            const igSync = await syncChatbotLinkedInstagram(chatbotId).catch(() => null);
            if (igSync?.instagram) {
                connectedCount = 1;
            }
        }

        res.send(`<!doctype html><html><body style="font-family:sans-serif;padding:24px;text-align:center;">
          <h3>Connected ${connectedCount} Meta channel(s)!</h3>
          <p>You can close this window.</p>
          <script>if(window.opener){window.opener.postMessage({type:'SOCIAL_OAUTH_COMPLETE',platform:'meta'},'*');}window.close();</script>
        </body></html>`);
    } catch (e) {
        console.error('[META OAUTH] Callback error:', e);
        res.status(500).send(`Meta OAuth failed: ${e.message}`);
    }
});

app.get('/api/oauth/tiktok/start', (req, res) => {
    const chatbotId = String(req.query.chatbotId || '');
    const clientKey = process.env.TIKTOK_CLIENT_KEY;
    if (!clientKey || !process.env.TIKTOK_CLIENT_SECRET) {
        return res.status(400).send('TIKTOK_CLIENT_KEY and TIKTOK_CLIENT_SECRET must be set in .env first.');
    }
    const tiktokBaseUrl = (process.env.TIKTOK_REDIRECT_BASE_URL || getPublicBaseUrl(req)).replace(/\/+$/, '');
    const redirectUri = `${tiktokBaseUrl}/api/oauth/tiktok/callback`;
    const authUrl = buildTikTokOAuthUrl({
        clientKey,
        redirectUri,
        state: chatbotId,
        scopes: process.env.TIKTOK_OAUTH_SCOPES || undefined
    });
    res.redirect(authUrl);
});

app.get('/api/oauth/tiktok/callback', async (req, res) => {
    const code = String(req.query.code || '');
    const chatbotId = String(req.query.state || '');
    const clientKey = process.env.TIKTOK_CLIENT_KEY;
    const clientSecret = process.env.TIKTOK_CLIENT_SECRET;
    const tiktokBaseUrl = (process.env.TIKTOK_REDIRECT_BASE_URL || getPublicBaseUrl(req)).replace(/\/+$/, '');
    const redirectUri = `${tiktokBaseUrl}/api/oauth/tiktok/callback`;

    try {
        if (!code || !chatbotId) {
            throw new Error('Missing OAuth code or chatbotId state.');
        }

        const acc = await exchangeTikTokCode({ code, clientKey, clientSecret, redirectUri });
        await supabase
            .from('channel_connections')
            .upsert({
                chatbot_id: chatbotId,
                platform: 'tiktok',
                external_account_id: acc.external_account_id,
                account_name: acc.account_name,
                access_token: acc.access_token,
                refresh_token: acc.refresh_token,
                token_expires_at: acc.token_expires_at,
                status: 'connected'
            }, { onConflict: 'chatbot_id,platform' });

        res.send(`<!doctype html><html><body style="font-family:sans-serif;padding:24px;text-align:center;">
          <h3>TikTok Connected (${acc.account_name})!</h3>
          <p>You can close this window.</p>
          <script>if(window.opener){window.opener.postMessage({type:'SOCIAL_OAUTH_COMPLETE',platform:'tiktok'},'*');}window.close();</script>
        </body></html>`);
    } catch (e) {
        console.error('[TIKTOK OAUTH] Callback error:', e);
        res.status(500).send(`TikTok OAuth failed: ${e.message}`);
    }
});

app.post('/webhook/tiktok', async (req, res) => {
    if (!isServerless) {
        res.sendStatus(200);
    }
    try {
        const events = parseTikTokWebhook(req.body);
        for (const event of events) {
            await dispatchSocialEvent(event);
        }
    } catch (e) {
        console.error('[TIKTOK] Webhook Background Error:', e);
    } finally {
        if (isServerless) {
            res.sendStatus(200);
        }
    }
});

// --- Auto Posts & Reels Studio Endpoints & Scheduler ---
async function executeSocialPostPublish(post, { dryRun = false } = {}) {
    const { data: conns, error: connErr } = await supabase
        .from('channel_connections')
        .select('*')
        .eq('chatbot_id', post.chatbot_id)
        .eq('status', 'connected');

    if (connErr) {
        throw new Error(`Failed to fetch channel connections: ${connErr.message}`);
    }

    const connByPlatform = new Map((conns || []).map(c => [c.platform, c]));
    const publishResults = {};
    let successCount = 0;
    let failCount = 0;

    for (const platform of post.platforms || []) {
        if (dryRun) {
            try {
                validatePostForPlatforms({
                    mediaType: post.media_type,
                    mediaUrl: post.media_url,
                    caption: post.caption,
                    platforms: [platform]
                });
                publishResults[platform] = {
                    status: 'simulated',
                    mediaType: post.media_type,
                    message: 'Dry-run validated (connect OAuth to publish live)'
                };
                successCount++;
            } catch (err) {
                publishResults[platform] = { status: 'failed', error: err.message };
                failCount++;
            }
            continue;
        }

        const conn = connByPlatform.get(platform);
        if (!conn || !conn.access_token || conn.access_token === 'pending_oauth') {
            publishResults[platform] = { status: 'failed', error: 'Platform not connected via OAuth' };
            failCount++;
            continue;
        }

        try {
            let result;
            if (platform === 'facebook') {
                result = await publishToFacebook({
                    pageId: conn.external_account_id,
                    accessToken: conn.access_token,
                    mediaType: post.media_type,
                    mediaUrl: post.media_url,
                    caption: post.caption
                });
            } else if (platform === 'instagram') {
                result = await publishToInstagram({
                    igAccountId: conn.external_account_id,
                    accessToken: conn.access_token,
                    mediaType: post.media_type,
                    mediaUrl: post.media_url,
                    caption: post.caption
                });
            } else if (platform === 'tiktok') {
                result = await publishToTikTok({
                    accessToken: conn.access_token,
                    mediaType: post.media_type,
                    mediaUrl: post.media_url,
                    caption: post.caption
                });
            }
            publishResults[platform] = {
                status: 'published',
                externalId: result?.externalId || null,
                raw: result?.raw || null
            };
            successCount++;
        } catch (err) {
            publishResults[platform] = { status: 'failed', error: err.message };
            failCount++;
        }
    }

    const overallStatus = failCount === 0 && successCount > 0
        ? 'published'
        : (successCount > 0 ? 'partial' : 'failed');

    const { data: updated, error: updErr } = await supabase
        .from('social_posts')
        .update({
            status: overallStatus,
            published_at: successCount > 0 ? new Date().toISOString() : post.published_at,
            publish_results: publishResults,
            updated_at: new Date().toISOString()
        })
        .eq('id', post.id)
        .select('*')
        .single();

    if (updErr) throw updErr;
    return updated;
}

const CHATBOT_CONTEXT_CACHE_TTL_MS = 5 * 60 * 1000;
const chatbotContextCache = new Map();

app.post('/api/chatbots/:chatbotId/posts/generate-caption', async (req, res) => {
    const { chatbotId } = req.params;
    const {
        topic,
        mediaType = 'image',
        platforms = ['facebook', 'instagram', 'tiktok'],
        language = 'English + Shona',
        companyName
    } = req.body || {};

    const normalizedTopic = typeof topic === 'string' && topic.trim()
        ? topic.trim()
        : 'Promote our flagship products, official pricing, and services';

    try {
        const cached = chatbotContextCache.get(chatbotId);
        const now = Date.now();
        let chatbot = cached && cached.expiresAt > now ? cached.chatbot : null;
        let catalogLine = cached && cached.expiresAt > now ? cached.catalogLine : '';
        let usedFallbackContext = false;

        if (!chatbot) {
            const { data: fetchedBot, error } = await supabase
                .from('chatbots')
                .select('*')
                .eq('id', chatbotId)
                .single();

            if (error?.code === 'PGRST116') {
                return res.status(404).json({ error: 'Chatbot not found' });
            }

            if (error || !fetchedBot) {
                console.error('[POSTS] Generate Caption Supabase Error:', error?.message || error);
                if (cached?.chatbot) {
                    chatbot = cached.chatbot;
                    catalogLine = cached.catalogLine || chatbot.services_offered || '';
                    usedFallbackContext = true;
                } else {
                    chatbot = {
                        id: chatbotId,
                        company_name: typeof companyName === 'string' && companyName.trim() ? companyName.trim() : 'Our Business',
                        company_description: '',
                        services_offered: '',
                        system_instructions: '',
                        currency_symbol: '$'
                    };
                    usedFallbackContext = true;
                }
            } else {
                chatbot = fetchedBot;
                catalogLine = chatbot.services_offered || '';
                try {
                    const products = await fetchAuthoritativeProducts(chatbot);
                    if (products.length > 0) {
                        catalogLine = products
                            .map(p => `${p.name} (${chatbot.currency_symbol || '$'}${p.unit_price})`)
                            .join(', ');
                    }
                } catch {
                    // Keep services_offered fallback
                }
                chatbotContextCache.set(chatbotId, {
                    chatbot,
                    catalogLine,
                    expiresAt: now + CHATBOT_CONTEXT_CACHE_TTL_MS
                });
            }
        }

        const aiConfig = resolveAiProviderConfig(chatbot);
        if (!aiConfig.apiKey) {
            return res.status(500).json({
                error: 'AI API key is not configured on the server (set CAIMEX_API_KEY or OPENAI_API_KEY in .env).'
            });
        }

        const prompt = [
            `Write an engaging social media caption for ${chatbot.company_name}.`,
            `Business Description: ${chatbot.company_description || ''}`,
            `Official Products & Prices: ${catalogLine}`,
            `Business Rules/Location: ${chatbot.system_instructions || ''}`,
            `Media Format: ${mediaType === 'reel' ? 'Short-form Video / Reel' : mediaType === 'image' ? 'Image Post' : 'Text Post'}`,
            `Target Platforms: ${Array.isArray(platforms) ? platforms.join(', ') : platforms}`,
            `Language Style: ${language}`,
            'Guidelines:',
            '- Strong opening hook in the first line.',
            '- Clear value + accurate official pricing if relevant (never invent discounts).',
            '- End with a strong Comment/DM call-to-action (e.g., "Comment INFO or DM us to get an instant PDF quote!").',
            '- Add 4-6 relevant hashtags at the bottom.',
            '- Output ONLY the ready-to-post caption text (no surrounding quotes or commentary).'
        ].join('\n');

        const { res: aiRes, data: aiData, modelUsed } = await callAiCompletionWithFallback(aiConfig, {
            messages: [
                { role: 'system', content: prompt },
                { role: 'user', content: `Topic / Offer: ${normalizedTopic}` }
            ]
        });

        if (!aiRes.ok || aiData?.error) {
            throw new Error(aiData?.error?.message || `AI request failed (${aiRes.status})`);
        }

        const caption = extractAiMessageText(aiData);
        if (!caption) {
            throw new Error('AI returned an empty caption. Please try again.');
        }

        res.json({
            caption,
            provider: aiConfig.provider,
            model: modelUsed || aiConfig.model,
            usedFallbackContext
        });
    } catch (e) {
        console.error('[POSTS] Generate Caption Error:', e);
        const status = isRetryableNetworkError(e) ? 503 : 500;
        res.status(status).json({
            error: status === 503
                ? `Temporary network error contacting ${e.message || 'AI/Supabase service'}. Please try again.`
                : e.message
        });
    }
});

app.get('/api/chatbots/:chatbotId/posts', async (req, res) => {
    const { chatbotId } = req.params;
    try {
        const { data, error } = await supabase
            .from('social_posts')
            .select('*')
            .eq('chatbot_id', chatbotId)
            .order('created_at', { ascending: false })
            .limit(50);

        if (error) throw error;
        res.json({ posts: data || [] });
    } catch (e) {
        console.error('[POSTS] List Error:', e);
        const status = isRetryableNetworkError(e) ? 503 : 500;
        res.status(status).json({
            error: status === 503
                ? 'Temporary network timeout loading posts from Supabase. Please refresh.'
                : e.message
        });
    }
});

app.post('/api/chatbots/:chatbotId/posts', async (req, res) => {
    const { chatbotId } = req.params;
    const { mediaType = 'image', mediaUrl, caption, platforms, scheduledAt, aiGenerated = false } = req.body || {};

    try {
        const validated = validatePostForPlatforms({ mediaType, mediaUrl, caption, platforms });
        let parsedSchedule = null;
        if (scheduledAt) {
            const dt = new Date(scheduledAt);
            if (Number.isNaN(dt.getTime())) {
                return res.status(400).json({ error: 'Invalid scheduledAt date.' });
            }
            parsedSchedule = dt.toISOString();
        }

        const { data, error } = await supabase
            .from('social_posts')
            .insert({
                chatbot_id: chatbotId,
                media_type: validated.mediaType,
                media_url: validated.mediaUrl,
                caption: validated.caption,
                platforms: validated.platforms,
                status: parsedSchedule ? 'scheduled' : 'draft',
                scheduled_at: parsedSchedule,
                ai_generated: Boolean(aiGenerated)
            })
            .select('*')
            .single();

        if (error) throw error;
        res.status(201).json({ success: true, post: data });
    } catch (e) {
        console.error('[POSTS] Create Error:', e);
        res.status(400).json({ error: e.message });
    }
});

app.post('/api/chatbots/:chatbotId/posts/:postId/publish', async (req, res) => {
    const { chatbotId, postId } = req.params;
    const dryRun = Boolean(req.body?.dryRun);

    try {
        const { data: post, error } = await supabase
            .from('social_posts')
            .select('*')
            .eq('id', postId)
            .eq('chatbot_id', chatbotId)
            .single();

        if (error || !post) {
            return res.status(404).json({ error: 'Post not found' });
        }

        await supabase
            .from('social_posts')
            .update({ status: 'publishing', updated_at: new Date().toISOString() })
            .eq('id', postId);

        const updated = await executeSocialPostPublish(post, { dryRun });
        res.json({ success: true, post: updated });
    } catch (e) {
        console.error('[POSTS] Publish Error:', e);
        res.status(500).json({ error: e.message });
    }
});

app.delete('/api/chatbots/:chatbotId/posts/:postId', async (req, res) => {
    const { chatbotId, postId } = req.params;
    try {
        const { error } = await supabase
            .from('social_posts')
            .delete()
            .eq('id', postId)
            .eq('chatbot_id', chatbotId);

        if (error) throw error;
        res.json({ success: true });
    } catch (e) {
        console.error('[POSTS] Delete Error:', e);
        res.status(500).json({ error: e.message });
    }
});

let isProcessingScheduledPosts = false;
let schedulerOfflineLogged = false;
export async function runScheduledPostsOnce() {
    if (isProcessingScheduledPosts) return;
    isProcessingScheduledPosts = true;

    try {
        const nowIso = new Date().toISOString();
        const { data: duePosts, error } = await supabase
            .from('social_posts')
            .select('*')
            .eq('status', 'scheduled')
            .lte('scheduled_at', nowIso)
            .limit(10);

        if (error) {
            if (error.code !== 'PGRST205') {
                if (isRetryableNetworkError(error)) {
                    if (!schedulerOfflineLogged) {
                        console.warn('[SCHEDULER] Supabase unreachable (will retry silently until back online):', error.message);
                        schedulerOfflineLogged = true;
                    }
                } else {
                    console.error('[SCHEDULER] Query Error:', error.message);
                }
            }
            return;
        }

        if (schedulerOfflineLogged) {
            console.log('[SCHEDULER] Connection to Supabase restored.');
            schedulerOfflineLogged = false;
        }

        for (const post of duePosts || []) {
            const { data: claimed } = await supabase
                .from('social_posts')
                .update({ status: 'publishing', updated_at: new Date().toISOString() })
                .eq('id', post.id)
                .eq('status', 'scheduled')
                .select('*')
                .maybeSingle();

            if (claimed) {
                console.log(`[SCHEDULER] Auto-publishing scheduled post ${claimed.id} (${claimed.platforms.join(', ')})`);
                await executeSocialPostPublish(claimed, { dryRun: false });
            }
        }
    } catch (e) {
        if (isRetryableNetworkError(e)) {
            if (!schedulerOfflineLogged) {
                console.warn('[SCHEDULER] Network error (will retry silently):', e.message);
                schedulerOfflineLogged = true;
            }
        } else {
            console.error('[SCHEDULER] Error:', e.message);
        }
    } finally {
        isProcessingScheduledPosts = false;
    }
}

if (!isServerless) {
    setInterval(runScheduledPostsOnce, 60000);
}

app.post('/webhook', handleWebhookPost);
// Also listen on root for POST to match the simple test app if desired
app.post('/', handleWebhookPost);

app.get('/terms', (_req, res) => {
    res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Caputech Automation — Terms of Service</title><style>body{font-family:system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;line-height:1.6;color:#0f172a}</style></head><body><h1>Terms of Service — Caputech Automation</h1><p>Caputech Automation ("Caputech") provides automated social media scheduling, customer messaging, and quotation workflow tools for authorized business accounts.</p><p>By connecting a Facebook, Instagram, WhatsApp, or TikTok account, you authorize Caputech to publish approved posts/videos and respond to customer inquiries strictly on your behalf in accordance with platform rules.</p><p>Contact: <a href="mailto:malmanyezaprojects@gmail.com">malmanyezaprojects@gmail.com</a></p></body></html>`);
});

app.get('/privacy', (_req, res) => {
    res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Caputech Automation — Privacy Policy</title><style>body{font-family:system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;line-height:1.6;color:#0f172a}</style></head><body><h1>Privacy Policy — Caputech Automation</h1><p>Caputech Automation stores only the OAuth access tokens, account identifiers, and business catalog/post details required to publish scheduled content and answer customer inquiries for connected business accounts.</p><p>We never sell personal data or share connected platform tokens with third parties. You may revoke access or request data deletion anytime via <a href="mailto:malmanyezaprojects@gmail.com">malmanyezaprojects@gmail.com</a>.</p></body></html>`);
});

// Express 5 requires proper regex or named parameters for wildcards
// Using a RegExp object avoids string parsing issues with path-to-regexp
app.get(/.*/, (req, res) => {
    res.sendFile(path.join(currentDirname, 'dist', 'index.html'));
});

if (!isServerless) {
    app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
}

export { app };
