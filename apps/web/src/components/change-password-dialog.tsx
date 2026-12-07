import { useMutation } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, errorMessage, tokenStore } from "@/lib/api";
import { t } from "@/lib/i18n";

export function ChangePasswordDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [oldPassword, setOld] = useState("");
  const [newPassword, setNew] = useState("");
  const [confirm, setConfirm] = useState("");

  const mutation = useMutation({
    mutationFn: () => api.auth.changePassword(oldPassword, newPassword),
    onSuccess: ({ token }) => {
      // The server signs out all other sessions and returns a new token for this one.
      tokenStore.set(token);
      toast.success(t("密码已修改，其他设备已退出登录"));
      onOpenChange(false);
      setOld("");
      setNew("");
      setConfirm("");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (newPassword !== confirm) return toast.error(t("两次输入的新密码不一致"));
    mutation.mutate();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t("修改密码")}</DialogTitle>
        </DialogHeader>
        <form id="change-password" onSubmit={submit} className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="old-pw">{t("当前密码")}</Label>
            <Input id="old-pw" type="password" autoComplete="current-password" required value={oldPassword} onChange={(e) => setOld(e.target.value)} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="new-pw">{t("新密码")}</Label>
            <Input id="new-pw" type="password" autoComplete="new-password" required minLength={6} value={newPassword} onChange={(e) => setNew(e.target.value)} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="confirm-pw">{t("确认新密码")}</Label>
            <Input id="confirm-pw" type="password" autoComplete="new-password" required value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          </div>
        </form>
        <DialogFooter>
          <Button type="submit" form="change-password" disabled={mutation.isPending}>
            {t("保存")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
