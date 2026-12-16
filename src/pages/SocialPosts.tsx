import { useState, useEffect, useCallback } from "react";
import { useParams, Link, useNavigate } from "react-router-dom";
import Navbar from "@/components/layout/Navbar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { supabase } from "@/integrations/supabase/client";
import {
  ArrowLeft,
  Sparkles,
  Upload,
  Image as ImageIcon,
  Film,
  FileText,
  Send,
  Calendar,
  Save,
  Trash2,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Clock,
  FlaskConical,
} from "lucide-react";

type MediaType = "image" | "reel" | "text";
type Platform = "facebook" | "instagram" | "tiktok";

interface SocialPost {
  id: string;
  chatbot_id: string;
  media_type: MediaType;
  media_url: string | null;
  caption: string;
  platforms: Platform[];
  status: "draft" | "scheduled" | "publishing" | "published" | "partial" | "failed";
  scheduled_at: string | null;
  published_at: string | null;
  publish_results: Record<string, { status?: string; error?: string; message?: string; externalId?: string }>;
  ai_generated: boolean;
  created_at: string;
}

interface ChannelSummary {
  platform: Platform;
  status: string;
  account_name: string | null;
}

const QUICK_TOPICS = [
  "Weekend promo & pricing",
  "Featured product spotlight",
  "Customer FAQ & DM for quote",
];

async function parseJsonSafe<T = Record<string, any>>(res: Response): Promise<T & { error?: string }> {
  const rawText = await res.text();
  if (!rawText) {
    return {} as T & { error?: string };
  }
  try {
    return JSON.parse(rawText) as T & { error?: string };
  } catch {
    return { error: rawText || res.statusText } as T & { error?: string };
  }
}

const SocialPosts = () => {
  const { chatbotId } = useParams();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { user, signOut, isLoading: authLoading } = useAuth();

  const [companyName, setCompanyName] = useState("Your Bot");
  const [posts, setPosts] = useState<SocialPost[]>([]);
  const [channels, setChannels] = useState<Record<Platform, ChannelSummary>>({
    facebook: { platform: "facebook", status: "disconnected", account_name: null },
    instagram: { platform: "instagram", status: "disconnected", account_name: null },
    tiktok: { platform: "tiktok", status: "disconnected", account_name: null },
  });
  const [loading, setLoading] = useState(true);

  const [mediaType, setMediaType] = useState<MediaType>("image");
  const [mediaUrl, setMediaUrl] = useState("");
  const [uploading, setUploading] = useState(false);
  const [platforms, setPlatforms] = useState<Platform[]>(["facebook", "instagram", "tiktok"]);
  const [topic, setTopic] = useState("");
  const [language, setLanguage] = useState("English + Shona");
  const [generatingCaption, setGeneratingCaption] = useState(false);
  const [captionError, setCaptionError] = useState<string | null>(null);
  const [captionMeta, setCaptionMeta] = useState<string | null>(null);
  const [caption, setCaption] = useState("");
  const [aiGenerated, setAiGenerated] = useState(false);
  const [scheduledAt, setScheduledAt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [busyPostId, setBusyPostId] = useState<string | null>(null);

  useEffect(() => {
    if (!user && !authLoading) {
      navigate("/auth");
    }
  }, [user, authLoading, navigate]);

  const loadStudioData = useCallback(async () => {
    if (!chatbotId) return;
    setLoading(true);
    try {
      const [{ data: botData }, chRes, postsRes] = await Promise.all([
        supabase.from("chatbots").select("company_name").eq("id", chatbotId).maybeSingle(),
        fetch(`/api/chatbots/${chatbotId}/channels`),
        fetch(`/api/chatbots/${chatbotId}/posts`),
      ]);

      if (botData?.company_name) setCompanyName(botData.company_name);

      const chJson = await parseJsonSafe<{ channels?: ChannelSummary[] }>(chRes);
      if (chRes.ok) {
        const mapped: Partial<Record<Platform, ChannelSummary>> = {};
        for (const c of chJson.channels || []) {
          mapped[c.platform as Platform] = c;
        }
        setChannels((prev) => ({ ...prev, ...mapped }));
      } else if (chJson.error) {
        toast({
          title: "Could not load channel status",
          description: chJson.error,
          variant: "destructive",
        });
      }

      const postsJson = await parseJsonSafe<{ posts?: SocialPost[] }>(postsRes);
      if (postsRes.ok) {
        setPosts(postsJson.posts || []);
      } else if (postsJson.error) {
        toast({
          title: "Could not load posts",
          description: postsJson.error,
          variant: "destructive",
        });
      }
    } catch (err) {
      toast({
        title: "Failed to load posts studio",
        description: err instanceof Error ? err.message : "Unknown error",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  }, [chatbotId, toast]);

  useEffect(() => {
    if (user && chatbotId) {
      loadStudioData();
    }
  }, [user, chatbotId, loadStudioData]);

  const togglePlatform = (p: Platform) => {
    setPlatforms((prev) =>
      prev.includes(p) ? prev.filter((item) => item !== p) : [...prev, p]
    );
  };

  const handleMediaTypeChange = (next: MediaType) => {
    setMediaType(next);
    if (next === "text") {
      setPlatforms(["facebook"]);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !chatbotId) return;
    setUploading(true);
    try {
      const ext = file.name.split(".").pop() || "bin";
      const filePath = `${chatbotId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
      const { error: upErr } = await supabase.storage
        .from("social-media")
        .upload(filePath, file, { upsert: true });

      if (upErr) throw upErr;

      const { data } = supabase.storage.from("social-media").getPublicUrl(filePath);
      setMediaUrl(data.publicUrl);
      if (file.type.startsWith("video/")) {
        setMediaType("reel");
      } else if (file.type.startsWith("image/")) {
        setMediaType("image");
      }
      toast({ title: "Media uploaded", description: "Ready to schedule or publish." });
    } catch (err) {
      toast({
        title: "Upload failed",
        description: err instanceof Error ? err.message : "Could not upload media",
        variant: "destructive",
      });
    } finally {
      setUploading(false);
    }
  };

  const handleGenerateCaption = async (overrideTopic?: string) => {
    if (!chatbotId) return;
    const rawTopic = typeof overrideTopic === "string" ? overrideTopic : topic;
    const effectiveTopic =
      rawTopic.trim() ||
      (mediaType === "reel"
        ? "Create an engaging short-form Reel highlighting our top products, official prices, and services"
        : "Promote our flagship products, official pricing, and services");

    setGeneratingCaption(true);
    setCaptionError(null);
    setCaptionMeta(null);
    try {
      const res = await fetch(`/api/chatbots/${chatbotId}/posts/generate-caption`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          topic: effectiveTopic,
          mediaType,
          platforms,
          language,
          companyName,
        }),
      });
      const data = await parseJsonSafe<{
        caption?: string;
        provider?: string;
        model?: string;
      }>(res);
      if (!res.ok) throw new Error(data.error || `Failed to generate caption (${res.status})`);
      if (!data.caption) throw new Error("AI returned an empty caption. Please try again.");

      setCaption(data.caption);
      setAiGenerated(true);
      const metaLabel = `Generated via ${data.provider?.toUpperCase() || "AI"} (${data.model || "default"})`;
      setCaptionMeta(metaLabel);
      toast({ title: "AI Caption Ready", description: metaLabel });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to generate caption";
      setCaptionError(message);
      toast({
        title: "Caption generation failed",
        description: message,
        variant: "destructive",
      });
    } finally {
      setGeneratingCaption(false);
    }
  };

  const createPost = async (mode: "draft" | "schedule" | "publish") => {
    if (!chatbotId) return;
    if (mode === "schedule" && !scheduledAt) {
      toast({ title: "Pick a date & time", description: "Choose when to auto-publish.", variant: "destructive" });
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch(`/api/chatbots/${chatbotId}/posts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mediaType,
          mediaUrl: mediaType === "text" ? null : mediaUrl.trim(),
          caption,
          platforms,
          scheduledAt: mode === "schedule" ? new Date(scheduledAt).toISOString() : null,
          aiGenerated,
        }),
      });
      const data = await parseJsonSafe<{ post?: SocialPost }>(res);
      if (!res.ok || !data.post) throw new Error(data.error || "Failed to save post");

      let savedPost = data.post;

      if (mode === "publish") {
        const pubRes = await fetch(`/api/chatbots/${chatbotId}/posts/${savedPost.id}/publish`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dryRun: false }),
        });
        const pubData = await parseJsonSafe<{ post?: SocialPost }>(pubRes);
        if (pubRes.ok && pubData.post) {
          savedPost = pubData.post;
        }
      }

      toast({
        title:
          mode === "publish"
            ? `Publish status: ${savedPost.status}`
            : mode === "schedule"
              ? "Post scheduled"
              : "Draft saved",
      });

      setCaption("");
      setTopic("");
      setScheduledAt("");
      setAiGenerated(false);
      setCaptionMeta(null);
      setCaptionError(null);
      await loadStudioData();
    } catch (err) {
      toast({
        title: "Could not save post",
        description: err instanceof Error ? err.message : "Validation failed",
        variant: "destructive",
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handlePublishExisting = async (postId: string, dryRun: boolean) => {
    if (!chatbotId) return;
    setBusyPostId(postId);
    try {
      const res = await fetch(`/api/chatbots/${chatbotId}/posts/${postId}/publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun }),
      });
      const data = await parseJsonSafe<{ post?: SocialPost }>(res);
      if (!res.ok || !data.post) throw new Error(data.error || "Publish failed");
      toast({
        title: dryRun ? "Dry-run validated" : `Status: ${data.post.status}`,
      });
      await loadStudioData();
    } catch (err) {
      toast({
        title: "Publish error",
        description: err instanceof Error ? err.message : "Failed",
        variant: "destructive",
      });
    } finally {
      setBusyPostId(null);
    }
  };

  const handleDeletePost = async (postId: string) => {
    if (!chatbotId) return;
    setBusyPostId(postId);
    try {
      const res = await fetch(`/api/chatbots/${chatbotId}/posts/${postId}`, {
        method: "DELETE",
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) throw new Error(data.error || "Failed to delete post");
      setPosts((prev) => prev.filter((p) => p.id !== postId));
    } catch (err) {
      toast({
        title: "Delete failed",
        description: err instanceof Error ? err.message : "Failed",
        variant: "destructive",
      });
    } finally {
      setBusyPostId(null);
    }
  };

  return (
    <div className="min-h-screen bg-background">
      <Navbar isAuthenticated={!!user} onLogout={async () => { await signOut(); navigate("/"); }} />

      <main className="container mx-auto px-4 pt-24 pb-16 space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Button variant="ghost" size="icon" asChild>
              <Link to="/dashboard">
                <ArrowLeft className="h-5 w-5" />
              </Link>
            </Button>
            <div>
              <h1 className="font-heading text-2xl font-bold text-foreground">
                Auto Posts & Reels Studio — {companyName}
              </h1>
              <p className="text-sm text-muted-foreground">
                Create AI captions, upload images or Reels, and publish or schedule across Facebook, Instagram & TikTok.
              </p>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Composer */}
          <Card className="lg:col-span-5">
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <Sparkles className="h-5 w-5 text-primary" />
                New Auto Post / Reel
              </CardTitle>
              <CardDescription>
                Upload a video Reel or photo, generate a caption with CAIMEx, and post or schedule.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Media Type */}
              <div className="space-y-1.5">
                <Label>Post Format</Label>
                <div className="grid grid-cols-3 gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant={mediaType === "image" ? "default" : "outline"}
                    onClick={() => handleMediaTypeChange("image")}
                  >
                    <ImageIcon className="h-4 w-4 mr-1.5" /> Image
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={mediaType === "reel" ? "default" : "outline"}
                    onClick={() => handleMediaTypeChange("reel")}
                  >
                    <Film className="h-4 w-4 mr-1.5" /> Reel / Video
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={mediaType === "text" ? "default" : "outline"}
                    onClick={() => handleMediaTypeChange("text")}
                  >
                    <FileText className="h-4 w-4 mr-1.5" /> Text (FB)
                  </Button>
                </div>
              </div>

              {/* Media Upload / URL */}
              {mediaType !== "text" && (
                <div className="space-y-2">
                  <Label>
                    {mediaType === "reel" ? "Upload Reel Video (MP4/MOV) or Paste URL" : "Upload Image or Paste URL"}
                  </Label>
                  <div className="flex gap-2">
                    <Input
                      value={mediaUrl}
                      onChange={(e) => setMediaUrl(e.target.value)}
                      placeholder="https://... public image or MP4 URL"
                      className="text-xs"
                    />
                    <label className="inline-flex items-center justify-center rounded-md border px-3 h-10 text-xs font-medium cursor-pointer hover:bg-secondary shrink-0">
                      {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4 mr-1.5" />}
                      {uploading ? "Uploading" : "Upload"}
                      <input
                        type="file"
                        accept={mediaType === "reel" ? "video/mp4,video/quicktime,video/*" : "image/*"}
                        className="hidden"
                        onChange={handleFileUpload}
                        disabled={uploading}
                      />
                    </label>
                  </div>
                  {mediaUrl && (
                    <div className="rounded-lg border bg-secondary/30 p-2 overflow-hidden">
                      {mediaType === "reel" ? (
                        <video src={mediaUrl} controls className="w-full max-h-48 rounded" />
                      ) : (
                        <img src={mediaUrl} alt="Post preview" className="w-full max-h-48 object-contain rounded" />
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Target Platforms */}
              <div className="space-y-2">
                <Label>Target Platforms</Label>
                <div className="grid grid-cols-3 gap-2">
                  {(["facebook", "instagram", "tiktok"] as Platform[]).map((p) => {
                    const disabled = mediaType === "text" && p !== "facebook";
                    const connected = channels[p]?.status === "connected";
                    return (
                      <label
                        key={p}
                        className={`flex flex-col gap-1 rounded-lg border p-2.5 text-xs cursor-pointer ${
                          disabled ? "opacity-40 cursor-not-allowed" : "hover:bg-secondary/40"
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <Checkbox
                            checked={platforms.includes(p)}
                            disabled={disabled}
                            onCheckedChange={() => togglePlatform(p)}
                          />
                          <span className="capitalize font-medium">{p}</span>
                        </div>
                        <span className={`text-[10px] ${connected ? "text-success" : "text-muted-foreground"}`}>
                          {connected ? "Connected" : "Not linked"}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* AI Caption Generator */}
              <div className="rounded-lg border bg-secondary/30 p-3 space-y-2.5">
                <Label className="text-xs font-semibold flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5 text-primary" />
                  AI Caption Writer (CAIMEx)
                </Label>
                <Input
                  value={topic}
                  onChange={(e) => setTopic(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !generatingCaption) {
                      e.preventDefault();
                      handleGenerateCaption();
                    }
                  }}
                  placeholder="Topic (optional — e.g. Weekend 5kVA solar special in Harare)"
                  className="h-9 text-xs"
                />
                <div className="flex flex-wrap gap-1.5">
                  {QUICK_TOPICS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      disabled={generatingCaption}
                      onClick={() => {
                        setTopic(preset);
                        handleGenerateCaption(preset);
                      }}
                      className="rounded-full border bg-background/80 px-2.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground hover:border-primary/50 transition-colors disabled:opacity-50"
                    >
                      {preset}
                    </button>
                  ))}
                </div>
                <div className="flex gap-2">
                  <Select value={language} onValueChange={setLanguage}>
                    <SelectTrigger className="h-9 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="English + Shona">English + Shona</SelectItem>
                      <SelectItem value="English">English</SelectItem>
                      <SelectItem value="Shona">Shona</SelectItem>
                      <SelectItem value="Ndebele">Ndebele</SelectItem>
                    </SelectContent>
                  </Select>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-9 shrink-0"
                    onClick={() => handleGenerateCaption()}
                    disabled={generatingCaption}
                  >
                    {generatingCaption ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5 mr-1.5" />
                    )}
                    {generatingCaption ? "Writing..." : "Write Caption"}
                  </Button>
                </div>
                {captionError && (
                  <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive flex items-start gap-2">
                    <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{captionError}</span>
                  </div>
                )}
                {captionMeta && !captionError && (
                  <p className="text-[11px] text-success flex items-center gap-1.5">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    <span>{captionMeta}</span>
                  </p>
                )}
              </div>

              {/* Caption */}
              <div className="space-y-1.5">
                <Label>Caption</Label>
                <Textarea
                  value={caption}
                  onChange={(e) => setCaption(e.target.value)}
                  rows={5}
                  placeholder="Write or AI-generate your post caption..."
                />
              </div>

              {/* Optional Schedule */}
              <div className="space-y-1.5">
                <Label className="flex items-center gap-1.5 text-xs">
                  <Calendar className="h-3.5 w-3.5" />
                  Schedule Auto-Publish (optional)
                </Label>
                <Input
                  type="datetime-local"
                  value={scheduledAt}
                  onChange={(e) => setScheduledAt(e.target.value)}
                  className="text-xs"
                />
              </div>

              {/* Actions */}
              <div className="grid grid-cols-3 gap-2 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => createPost("draft")}
                  disabled={submitting}
                >
                  <Save className="h-3.5 w-3.5 mr-1" /> Draft
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => createPost("schedule")}
                  disabled={submitting || !scheduledAt}
                >
                  <Clock className="h-3.5 w-3.5 mr-1" /> Schedule
                </Button>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => createPost("publish")}
                  disabled={submitting}
                >
                  {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" /> : <Send className="h-3.5 w-3.5 mr-1" />}
                  Publish
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* Queue & History */}
          <Card className="lg:col-span-7">
            <CardHeader>
              <CardTitle className="text-lg">Scheduled & Published Posts</CardTitle>
              <CardDescription>
                Due scheduled posts automatically publish every minute when channels are connected via OAuth.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {loading ? (
                <div className="flex justify-center py-12">
                  <Loader2 className="h-6 w-6 animate-spin text-primary" />
                </div>
              ) : posts.length === 0 ? (
                <div className="text-center py-12 text-sm text-muted-foreground">
                  No posts yet. Create your first image post or Reel on the left!
                </div>
              ) : (
                posts.map((post) => (
                  <div key={post.id} className="rounded-xl border p-4 space-y-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline" className="capitalize">
                          {post.media_type}
                        </Badge>
                        {post.platforms.map((p) => (
                          <Badge key={p} variant="secondary" className="capitalize text-xs">
                            {p}
                          </Badge>
                        ))}
                        {post.ai_generated && (
                          <Badge variant="outline" className="text-primary border-primary/30 text-[10px]">
                            AI Caption
                          </Badge>
                        )}
                      </div>
                      <Badge
                        variant={
                          post.status === "published"
                            ? "default"
                            : post.status === "failed"
                              ? "destructive"
                              : "secondary"
                        }
                        className="capitalize"
                      >
                        {post.status}
                      </Badge>
                    </div>

                    <div className="flex gap-3">
                      {post.media_url && (
                        <div className="w-24 h-24 rounded-lg border bg-secondary/40 shrink-0 overflow-hidden flex items-center justify-center">
                          {post.media_type === "reel" ? (
                            <video src={post.media_url} className="w-full h-full object-cover" />
                          ) : (
                            <img src={post.media_url} alt="Media" className="w-full h-full object-cover" />
                          )}
                        </div>
                      )}
                      <p className="text-sm text-foreground/90 whitespace-pre-wrap line-clamp-4 flex-1">
                        {post.caption}
                      </p>
                    </div>

                    {post.scheduled_at && (
                      <p className="text-xs text-muted-foreground flex items-center gap-1">
                        <Clock className="h-3.5 w-3.5" />
                        Scheduled for: {new Date(post.scheduled_at).toLocaleString()}
                      </p>
                    )}

                    {post.publish_results && Object.keys(post.publish_results).length > 0 && (
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
                        {Object.entries(post.publish_results).map(([plat, res]) => (
                          <div key={plat} className="rounded-md bg-secondary/40 p-2 text-[11px] flex items-start gap-1.5">
                            {res.status === "failed" ? (
                              <AlertCircle className="h-3.5 w-3.5 text-destructive shrink-0 mt-0.5" />
                            ) : (
                              <CheckCircle2 className="h-3.5 w-3.5 text-success shrink-0 mt-0.5" />
                            )}
                            <div className="min-w-0">
                              <span className="font-semibold capitalize">{plat}: {res.status}</span>
                              {(res.error || res.message) && (
                                <p className="text-muted-foreground truncate">{res.error || res.message}</p>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="flex flex-wrap gap-2 pt-1">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => handlePublishExisting(post.id, true)}
                        disabled={busyPostId === post.id}
                      >
                        <FlaskConical className="h-3.5 w-3.5 mr-1.5" />
                        Test Publish (Dry Run)
                      </Button>
                      <Button
                        size="sm"
                        onClick={() => handlePublishExisting(post.id, false)}
                        disabled={busyPostId === post.id}
                      >
                        {busyPostId === post.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />
                        ) : (
                          <Send className="h-3.5 w-3.5 mr-1.5" />
                        )}
                        Publish Live
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive ml-auto"
                        onClick={() => handleDeletePost(post.id)}
                        disabled={busyPostId === post.id}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </CardContent>
          </Card>
        </div>
      </main>
    </div>
  );
};

export default SocialPosts;
