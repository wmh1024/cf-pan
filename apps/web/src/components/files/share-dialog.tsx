import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api, errorMessage } from "@/lib/api";
import { absoluteUrl } from "@/lib/format";
import type { FileItem, Share } from "@/lib/types";
import { t } from "@/lib/i18n";

const expiryOptions = () => [
  { value: "0", label: t("永久有效") },
  { value: String(3600), label: t("1 小时") },
  { value: String(86400), label: t("1 天") },
  { value: String(7 * 86400), label: t("{n} 天", { n: 7 }) },
  { value: String(30 * 86400), label: t("{n} 天", { n: 30 }) },
];

export const shareUrl = (id: string) => absoluteUrl(`/s/${encodeURIComponent(id)}`);

export function CopyButton({ text, label }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="outline"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check /> : <Copy />}
      {label ?? t("复制")}
    </Button>
  );
}

export function ShareDialog({ item, onOpenChange }: { item: FileItem | null; onOpenChange: (open: boolean) => void }) {
  const qc = useQueryClient();
  const [password, setPassword] = useState("");
  const [expiry, setExpiry] = useState("0");
  const [created, setCreated] = useState<Share | null>(null);

  useEffect(() => {
    if (item) {
      setPassword("");
      setExpiry("0");
      setCreated(null);
    }
  }, [item]);

  const mutation = useMutation({
    mutationFn: () => api.shares.create(item!.path, password, Number(expiry) || undefined),
    onSuccess: (share) => {
      setCreated(share);
      void qc.invalidateQueries({ queryKey: ["shares"] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  return (
    <Dialog open={!!item} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("分享")}</DialogTitle>
          <DialogDescription className="truncate">{item?.name}</DialogDescription>
        </DialogHeader>
        {created ? (
          <div className="grid gap-3">
            <Label>{t("分享链接")}</Label>
            <div className="flex gap-2">
              <Input readOnly value={shareUrl(created.id)} onFocus={(e) => e.target.select()} />
              <CopyButton text={created.hasPassword ? `${shareUrl(created.id)}  ${t("提取码: {password}", { password })}` : shareUrl(created.id)} />
            </div>
            {created.hasPassword && <p className="text-sm text-muted-foreground">{t("提取码：{password}", { password })}</p>}
          </div>
        ) : (
          <div className="grid gap-4">
            <div className="grid gap-1.5">
              <Label htmlFor="share-pw">{t("提取码（可选）")}</Label>
              <Input id="share-pw" placeholder={t("留空则无需密码")} value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            <div className="grid gap-1.5">
              <Label>{t("有效期")}</Label>
              <Select value={expiry} onValueChange={setExpiry}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {expiryOptions().map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        )}
        <DialogFooter>
          {created ? (
            <Button onClick={() => onOpenChange(false)}>{t("完成")}</Button>
          ) : (
            <Button disabled={mutation.isPending} onClick={() => mutation.mutate()}>
              {t("创建分享")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
