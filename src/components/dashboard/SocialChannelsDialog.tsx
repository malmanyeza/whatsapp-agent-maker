import { useState, useEffect, useCallback } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Loader2,
  CheckCircle2,
  Link2,
  Unplug,
  Send,
  MessageSquare,
  FileText,
  Sparkles,
  AlertCircle,
} from "lucide-react";

type SocialPlatform = "facebook" | "instagram" | "tiktok";

interface ChannelConnection {
  platform: SocialPlatform;
  external_account_id: string | null;
  account_name: string | null;
  auto_reply_dms: boolean;
  auto_reply_comments: boolean;
  comment_to_dm_enabled: boolean;
  status: "connected" | "disconnected" | "pending";
}

interface SimulateResult {
  publicCommentReply: string | null;
  dmReply: string | null;
  pdfUrls: string[];
  toolsCalled: string[];
  provider?: string;
  model?: string;
}

interface SocialChannelsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  chatbotId: string;
  companyName: string;
}

const PLATFORM_META: Record<SocialPlatform, { label: string; oauthRoute: "meta" | "tiktok"; sampleComment: string }> = {
  facebook: {
    label: "Facebook Page",
    oauthRoute: "meta",
    sampleComment: "Wadii, how much is the 5kVA solar system with installation?",
  },
  instagram: {
    label: "Instagram",
    oauthRoute: "meta",
    sampleComment: "Price please! Do you have 5kVA hybrid kits in stock?",
  },
  tiktok: {
    label: "TikTok",
    oauthRoute: "tiktok",
    sampleComment: "Do you install in Harare and accept EcoCash?",
  },
};

const SocialChannelsDialog = ({
  open,
  onOpenChange,
  chatbotId,
  companyName,
}: SocialChannelsDialogProps) => {
  const [activeTab, setActiveTab] = useState<SocialPlatform>("facebook");
  const [channels, setChannels] = useState<Record<SocialPlatform, ChannelConnection>>({
    facebook: {
      platform: "facebook",
      external_account_id: null,
      account_name: null,
      auto_reply_dms: true,
      auto_reply_comments: true,
      comment_to_dm_enabled: true,
      status: "disconnected",
    },
    instagram: {
      platform: "instagram",
      external_account_id: null,
      account_name: null,
      auto_reply_dms: true,
      auto_reply_comments: true,
      comment_to_dm_enabled: true,
      status: "disconnected",
    },
    tiktok: {
      platform: "tiktok",
      external_account_id: null,
      account_name: null,
      auto_reply_dms: true,
      auto_reply_comments: true,
      comment_to_dm_enabled: true,
      status: "disconnected",
    },
  });
  const [oauthReady, setOauthReady] = useState({ meta: false, tiktok: false });
  const [loading, setLoading] = useState(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [simType, setSimType] = useState<"comment" | "dm">("comment");
  const [simText, setSimText] = useState(PLATFORM_META.facebook.sampleComment);
  const [simSender, setSimSender] = useState("tinashe_zw");
  const [simulating, setSimulating] = useState(false);
  const [simResult, setSimResult] = useState<SimulateResult | null>(null);

  const fetchChannels = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/chatbots/${chatbotId}/channels`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to load channels");
      const next: Partial<Record<SocialPlatform, ChannelConnection>> = {};
      for (const ch of data.channels || []) {
        next[ch.platform as SocialPlatform] = ch;
      }
      setChannels((prev) => ({ ...prev, ...next }));
      if (data.oauthReady) {
        setOauthReady(data.oauthReady);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load social channels");
    } finally {
      setLoading(false);
    }
  }, [chatbotId]);

  useEffect(() => {
    if (open) {
      fetchChannels();
      setSimResult(null);
    }
  }, [open, fetchChannels]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "SOCIAL_OAUTH_COMPLETE") {
        fetchChannels();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [fetchChannels]);

  const handleTabChange = (val: string) => {
    const p = val as SocialPlatform;
    setActiveTab(p);
    setSimText(PLATFORM_META[p].sampleComment);
    setSimResult(null);
    setError(null);
  };

  const handleOAuthConnect = (platform: SocialPlatform) => {
    const route = PLATFORM_META[platform].oauthRoute;
    const url = `/api/oauth/${route}/start?chatbotId=${encodeURIComponent(chatbotId)}`;
    window.open(url, "social_oauth_popup", "width=620,height=720,scrollbars=yes");
  };

  const handleToggle = async (
    platform: SocialPlatform,
    field: "auto_reply_dms" | "auto_reply_comments" | "comment_to_dm_enabled",
    value: boolean
  ) => {
    setSavingKey(`${platform}:${field}`);
    setError(null);
    const updated = { ...channels[platform], [field]: value };
    setChannels((prev) => ({ ...prev, [platform]: updated }));

    try {
      const res = await fetch(`/api/chatbots/${chatbotId}/channels/${platform}/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [field]: value }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to update setting");
      if (data.channel) {
        setChannels((prev) => ({ ...prev, [platform]: data.channel }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save setting");
      fetchChannels();
    } finally {
      setSavingKey(null);
    }
  };

  const handleDisconnect = async (platform: SocialPlatform) => {
    setSavingKey(`${platform}:disconnect`);
    setError(null);
    try {
      const res = await fetch(`/api/chatbots/${chatbotId}/channels/${platform}/disconnect`, {
        method: "POST",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to disconnect");
      await fetchChannels();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to disconnect");
    } finally {
      setSavingKey(null);
    }
  };

  const handleSimulate = async () => {
    if (!simText.trim()) return;
    setSimulating(true);
    setError(null);
    setSimResult(null);
    try {
      const res = await fetch(`/api/chatbots/${chatbotId}/channels/${activeTab}/simulate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventType: simType,
          text: simText.trim(),
          senderName: simSender.trim() || "test_customer",
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Simulation failed");
      setSimResult(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Simulation failed");
    } finally {
      setSimulating(false);
    }
  };

  const current = channels[activeTab];
  const isMetaReady = activeTab === "tiktok" ? oauthReady.tiktok : oauthReady.meta;
  const isConnected = current.status === "connected";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="h-5 w-5 text-primary" />
            Social Channels — {companyName}
          </DialogTitle>
          <DialogDescription>
            1-click connect Facebook, Instagram, and TikTok so AI replies to DMs, comments, and Comment-to-DM leads.
          </DialogDescription>
        </DialogHeader>

        <Tabs value={activeTab} onValueChange={handleTabChange} className="space-y-4">
          <TabsList className="grid grid-cols-3 w-full">
            <TabsTrigger value="facebook">Facebook</TabsTrigger>
            <TabsTrigger value="instagram">Instagram</TabsTrigger>
            <TabsTrigger value="tiktok">TikTok</TabsTrigger>
          </TabsList>

          {error && (
            <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <TabsContent value={activeTab} className="space-y-4 mt-0">
            {/* Connection Status & 1-Click OAuth */}
            <div className="rounded-lg border p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-secondary/30">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-sm">{PLATFORM_META[activeTab].label}</span>
                  {loading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                  ) : isConnected ? (
                    <Badge className="bg-success/15 text-success border-success/30" variant="outline">
                      <CheckCircle2 className="h-3 w-3 mr-1" />
                      Connected
                    </Badge>
                  ) : (
                    <Badge variant="secondary">Not Connected</Badge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {isConnected
                    ? `Linked account: ${current.account_name || current.external_account_id}`
                    : isMetaReady
                      ? "Click Connect to log in and grant permission in one popup."
                      : activeTab === "tiktok"
                        ? "Add TIKTOK_CLIENT_KEY & TIKTOK_CLIENT_SECRET in .env once to enable 1-click TikTok login."
                        : "Add META_OAUTH_APP_ID & META_OAUTH_APP_SECRET in .env once to enable 1-click FB/IG login."}
                </p>
              </div>

              {isConnected ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="text-destructive border-destructive/30 shrink-0"
                  onClick={() => handleDisconnect(activeTab)}
                  disabled={savingKey === `${activeTab}:disconnect`}
                >
                  <Unplug className="h-3.5 w-3.5 mr-1.5" />
                  Disconnect
                </Button>
              ) : (
                <Button
                  size="sm"
                  className="shrink-0"
                  onClick={() => handleOAuthConnect(activeTab)}
                  disabled={!isMetaReady}
                >
                  <Link2 className="h-3.5 w-3.5 mr-1.5" />
                  Connect {PLATFORM_META[activeTab].label}
                </Button>
              )}
            </div>

            {/* Automation Toggles */}
            <div className="rounded-lg border divide-y">
              <div className="p-3 flex items-center justify-between gap-4">
                <div>
                  <Label className="text-sm font-medium">Auto-Reply to DMs</Label>
                  <p className="text-xs text-muted-foreground">
                    Answer inbox messages & send PDF quotations automatically.
                  </p>
                </div>
                <Switch
                  checked={current.auto_reply_dms}
                  onCheckedChange={(v) => handleToggle(activeTab, "auto_reply_dms", v)}
                  disabled={savingKey === `${activeTab}:auto_reply_dms`}
                />
              </div>

              <div className="p-3 flex items-center justify-between gap-4">
                <div>
                  <Label className="text-sm font-medium">Auto-Reply to Comments</Label>
                  <p className="text-xs text-muted-foreground">
                    Post a short, helpful public reply under post/reel/video comments.
                  </p>
                </div>
                <Switch
                  checked={current.auto_reply_comments}
                  onCheckedChange={(v) => handleToggle(activeTab, "auto_reply_comments", v)}
                  disabled={savingKey === `${activeTab}:auto_reply_comments`}
                />
              </div>

              <div className="p-3 flex items-center justify-between gap-4">
                <div>
                  <Label className="text-sm font-medium">Comment-to-DM (Private Reply)</Label>
                  <p className="text-xs text-muted-foreground">
                    Automatically slide into their DMs with full pricing & quote support.
                  </p>
                </div>
                <Switch
                  checked={current.comment_to_dm_enabled}
                  onCheckedChange={(v) => handleToggle(activeTab, "comment_to_dm_enabled", v)}
                  disabled={savingKey === `${activeTab}:comment_to_dm_enabled`}
                />
              </div>
            </div>

            {/* Live AI Tester */}
            <div className="rounded-lg border p-3.5 space-y-3 bg-card">
              <div className="flex items-center justify-between gap-2">
                <Label className="text-sm font-medium flex items-center gap-1.5">
                  <MessageSquare className="h-4 w-4 text-primary" />
                  Test {PLATFORM_META[activeTab].label} AI Live
                </Label>
                <div className="flex rounded-md border p-0.5 bg-secondary/50">
                  <button
                    type="button"
                    onClick={() => setSimType("comment")}
                    className={`px-2.5 py-1 text-xs rounded ${simType === "comment" ? "bg-background shadow-sm font-medium" : "text-muted-foreground"}`}
                  >
                    Comment
                  </button>
                  <button
                    type="button"
                    onClick={() => setSimType("dm")}
                    className={`px-2.5 py-1 text-xs rounded ${simType === "dm" ? "bg-background shadow-sm font-medium" : "text-muted-foreground"}`}
                  >
                    Direct Message
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                <Input
                  value={simSender}
                  onChange={(e) => setSimSender(e.target.value)}
                  placeholder="Handle (e.g. tinashe)"
                  className="h-9 text-xs sm:col-span-1"
                />
                <Input
                  value={simText}
                  onChange={(e) => setSimText(e.target.value)}
                  placeholder={`Simulate a ${activeTab} ${simType}...`}
                  className="h-9 text-xs sm:col-span-3"
                />
              </div>

              <Button
                size="sm"
                className="w-full"
                onClick={handleSimulate}
                disabled={simulating || !simText.trim()}
              >
                {simulating ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                    Generating AI Reply via CAIMEx...
                  </>
                ) : (
                  <>
                    <Send className="h-3.5 w-3.5 mr-1.5" />
                    Test {simType === "comment" ? "Comment + Auto-DM" : "DM Reply"}
                  </>
                )}
              </Button>

              {simResult && (
                <div className="space-y-2 pt-2 border-t text-xs">
                  {simResult.publicCommentReply && (
                    <div className="rounded-md bg-secondary/50 p-2.5 space-y-1">
                      <span className="font-semibold text-foreground block">
                        Public Comment Reply:
                      </span>
                      <p className="text-muted-foreground whitespace-pre-wrap">
                        {simResult.publicCommentReply}
                      </p>
                    </div>
                  )}
                  {simResult.dmReply && (
                    <div className="rounded-md bg-primary/5 border border-primary/20 p-2.5 space-y-1">
                      <span className="font-semibold text-foreground block">
                        Private DM Reply:
                      </span>
                      <p className="text-foreground/90 whitespace-pre-wrap">
                        {simResult.dmReply}
                      </p>
                    </div>
                  )}
                  {simResult.pdfUrls?.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {simResult.pdfUrls.map((url) => (
                        <a
                          key={url}
                          href={url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium text-primary hover:bg-primary/10"
                        >
                          <FileText className="h-3.5 w-3.5" />
                          View Generated PDF Quote
                        </a>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
};

export default SocialChannelsDialog;
