import { useState, useEffect, useCallback } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  QrCode,
  CheckCircle2,
  RefreshCw,
  Loader2,
  Unplug,
  ShieldCheck,
  AlertCircle,
} from "lucide-react";

interface WhatsAppConnectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  chatbotId: string;
  companyName: string;
  onConnected?: () => void;
}

interface WhatsAppStatusPayload {
  status: string;
  me?: { id?: string; pushName?: string } | null;
  qrDataUrl?: string | null;
  testPhoneOnly?: string;
  error?: string;
}

const WhatsAppConnectDialog = ({
  open,
  onOpenChange,
  chatbotId,
  companyName,
  onConnected,
}: WhatsAppConnectDialogProps) => {
  const [loading, setLoading] = useState(false);
  const [statusData, setStatusData] = useState<WhatsAppStatusPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testPhoneOnly, setTestPhoneOnly] = useState("");
  const [savingFilter, setSavingFilter] = useState(false);
  const [filterSavedMsg, setFilterSavedMsg] = useState<string | null>(null);

  const connectSession = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/chatbots/${chatbotId}/whatsapp/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to start WhatsApp session");
      setStatusData(data);
      if (typeof data.testPhoneOnly === "string") {
        setTestPhoneOnly(data.testPhoneOnly);
      }
      if (data.status === "WORKING") {
        onConnected?.();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to connect WhatsApp");
    } finally {
      setLoading(false);
    }
  }, [chatbotId, onConnected]);

  const pollStatus = useCallback(async () => {
    try {
      const res = await fetch(`/api/chatbots/${chatbotId}/whatsapp/status`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to check status");
      setStatusData(data);
      setError(null);
      if (data.status === "WORKING") {
        onConnected?.();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Status check failed");
    }
  }, [chatbotId, onConnected]);

  useEffect(() => {
    if (open) {
      connectSession();
    }
  }, [open, connectSession]);

  useEffect(() => {
    if (!open || statusData?.status === "WORKING") return;
    const interval = setInterval(() => {
      pollStatus();
    }, 3000);
    return () => clearInterval(interval);
  }, [open, statusData?.status, pollStatus]);

  const handleSaveFilter = async () => {
    setSavingFilter(true);
    setFilterSavedMsg(null);
    try {
      const res = await fetch(`/api/chatbots/${chatbotId}/whatsapp/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ testPhoneOnly, filterOnly: true }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to save filter");
      setStatusData(data);
      setFilterSavedMsg(
        data.testPhoneOnly
          ? `Locked: only replying to ${data.testPhoneOnly}`
          : "Filter cleared: replying to all 1:1 chats"
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save filter");
    } finally {
      setSavingFilter(false);
    }
  };

  const handleDisconnect = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/chatbots/${chatbotId}/whatsapp/disconnect`, {
        method: "POST",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to disconnect");
      setStatusData({ status: "STOPPED", me: null, qrDataUrl: null, testPhoneOnly });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to disconnect");
    } finally {
      setLoading(false);
    }
  };

  const status = statusData?.status;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <QrCode className="h-5 w-5 text-primary" />
            Connect WhatsApp — {companyName}
          </DialogTitle>
          <DialogDescription>
            Link a WhatsApp number by scanning the QR code right here. No Meta Developer setup required.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {/* Optional Safe-Test Filter */}
          <div className="rounded-lg border border-border/60 bg-secondary/40 p-3 space-y-2">
            <Label htmlFor="test-phone-filter" className="flex items-center gap-1.5 text-xs font-medium">
              <ShieldCheck className="h-3.5 w-3.5 text-primary" />
              Safe-Test Filter (optional)
            </Label>
            <div className="flex gap-2">
              <Input
                id="test-phone-filter"
                value={testPhoneOnly}
                onChange={(e) => setTestPhoneOnly(e.target.value)}
                placeholder="Only reply to this number (e.g. 263771234567)"
                className="h-8 text-xs"
              />
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-8 text-xs shrink-0"
                onClick={handleSaveFilter}
                disabled={savingFilter}
              >
                {savingFilter ? <Loader2 className="h-3 w-3 animate-spin" /> : "Save"}
              </Button>
            </div>
            <p className="text-[11px] text-muted-foreground">
              {filterSavedMsg || "Set this if testing on a personal phone so the bot ignores everyone else."}
            </p>
          </div>

          {error && (
            <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive flex items-start gap-2">
              <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
              <div className="space-y-2 flex-1">
                <p>{error}</p>
                <Button size="sm" variant="outline" onClick={connectSession} disabled={loading}>
                  <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
                  Retry Connection
                </Button>
              </div>
            </div>
          )}

          {loading && !statusData && (
            <div className="flex flex-col items-center justify-center py-10 gap-3 text-muted-foreground">
              <Loader2 className="h-8 w-8 animate-spin text-primary" />
              <p className="text-sm">Starting WhatsApp session...</p>
            </div>
          )}

          {status === "WORKING" && (
            <div className="rounded-xl border border-success/30 bg-success/10 p-5 text-center space-y-3">
              <CheckCircle2 className="h-10 w-10 text-success mx-auto" />
              <div>
                <Badge className="bg-success text-success-foreground mb-2">Connected</Badge>
                <p className="font-semibold text-foreground">
                  {statusData?.me?.pushName || "WhatsApp Linked"}
                </p>
                {statusData?.me?.id && (
                  <p className="text-xs text-muted-foreground mt-0.5">{statusData.me.id}</p>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                Messages sent to this number now route automatically to <strong>{companyName}</strong>.
              </p>
              <Button
                variant="outline"
                size="sm"
                className="text-destructive border-destructive/30 hover:bg-destructive/10"
                onClick={handleDisconnect}
                disabled={loading}
              >
                <Unplug className="h-3.5 w-3.5 mr-1.5" />
                Disconnect WhatsApp
              </Button>
            </div>
          )}

          {status === "SCAN_QR_CODE" && (
            <div className="flex flex-col items-center space-y-3 py-2">
              {statusData?.qrDataUrl ? (
                <div className="rounded-xl bg-white p-3 shadow-sm border">
                  <img
                    src={statusData.qrDataUrl}
                    alt="WhatsApp QR Code"
                    className="h-56 w-56 object-contain"
                  />
                </div>
              ) : (
                <div className="h-56 w-56 flex items-center justify-center rounded-xl border bg-muted">
                  <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                </div>
              )}
              <ol className="text-xs text-muted-foreground space-y-1 text-center">
                <li>1. Open <strong>WhatsApp</strong> on your test phone</li>
                <li>2. Go to <strong>Settings → Linked Devices → Link a Device</strong></li>
                <li>3. Scan the QR code above</li>
              </ol>
              <Button size="sm" variant="outline" onClick={pollStatus} disabled={loading}>
                <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
                Refresh QR
              </Button>
            </div>
          )}

          {(status === "STARTING" || status === "STOPPED" || status === "FAILED") && (
            <div className="flex flex-col items-center justify-center py-8 gap-3 text-center">
              {status === "STARTING" ? (
                <>
                  <Loader2 className="h-8 w-8 animate-spin text-primary" />
                  <p className="text-sm text-muted-foreground">Starting WhatsApp session...</p>
                </>
              ) : (
                <>
                  <p className="text-sm text-muted-foreground">
                    Session status: <Badge variant="secondary">{status}</Badge>
                  </p>
                  <Button size="sm" onClick={connectSession} disabled={loading}>
                    <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
                    Restart & Generate New QR
                  </Button>
                </>
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default WhatsAppConnectDialog;
