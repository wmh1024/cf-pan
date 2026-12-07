import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useAuth } from "@/hooks/use-auth";
import { api, errorMessage } from "@/lib/api";
import { formatDate } from "@/lib/format";
import { t } from "@/lib/i18n";
import type { Perms, User, UserInput } from "@/lib/types";

const usersKey = ["admin", "users"] as const;

const permLabels = (): { key: keyof Perms; label: string; desc: string }[] => [
  { key: "write", label: t("写入"), desc: t("上传、新建、重命名、移动、复制") },
  { key: "delete", label: t("删除"), desc: t("删除文件和文件夹") },
  { key: "share", label: t("分享"), desc: t("创建分享链接") },
];

const emptyInput = (): UserInput => ({
  username: "",
  password: "",
  role: "user",
  basePath: "/",
  perms: { write: true, delete: true, share: true },
  disabled: false,
});

function UserDialog({
  user,
  open,
  pending,
  onOpenChange,
  onSubmit,
}: {
  user?: User;
  open: boolean;
  pending: boolean;
  onOpenChange: (o: boolean) => void;
  onSubmit: (u: UserInput) => void;
}) {
  const [form, setForm] = useState<UserInput>(emptyInput);
  useEffect(() => {
    if (!open) return;
    setForm(
      user
        ? { username: user.username, password: "", role: user.role, basePath: user.basePath, perms: { ...user.perms }, disabled: !!user.disabled }
        : emptyInput(),
    );
  }, [open, user]);

  const set = <K extends keyof UserInput>(k: K, v: UserInput[K]) => setForm((f) => ({ ...f, [k]: v }));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit({ ...form, username: form.username.trim(), password: form.password || undefined });
  };
  const isAdminRole = form.role === "admin";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{user ? t("编辑用户") : t("添加用户")}</DialogTitle>
        </DialogHeader>
        <form id="user-form" onSubmit={submit} className="grid gap-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="u-name">{t("用户名")}</Label>
              <Input id="u-name" required value={form.username} onChange={(e) => set("username", e.target.value)} />
            </div>
            <div className="grid gap-1.5">
              <Label>{t("角色")}</Label>
              <Select value={form.role} onValueChange={(v) => set("role", v as UserInput["role"])}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="user">{t("普通用户")}</SelectItem>
                  <SelectItem value="admin">{t("管理员")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="u-pw">{t("密码")}</Label>
            <Input
              id="u-pw"
              type="password"
              autoComplete="new-password"
              required={!user}
              minLength={6}
              placeholder={user ? t("留空则不修改") : undefined}
              value={form.password ?? ""}
              onChange={(e) => set("password", e.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="u-base">{t("根目录")}</Label>
            <Input id="u-base" required value={form.basePath} onChange={(e) => set("basePath", e.target.value)} placeholder="/" />
            <p className="text-xs text-muted-foreground">{t("用户只能访问此目录及其子目录")}</p>
          </div>
          <div className="grid gap-3 rounded-lg border p-3">
            {permLabels().map((p) => (
              <div key={p.key} className="flex items-center justify-between gap-4">
                <div>
                  <Label htmlFor={`perm-${p.key}`}>{p.label}</Label>
                  <p className="text-xs text-muted-foreground">{p.desc}</p>
                </div>
                <Switch
                  id={`perm-${p.key}`}
                  disabled={isAdminRole}
                  checked={isAdminRole || form.perms[p.key]}
                  onCheckedChange={(v) => set("perms", { ...form.perms, [p.key]: v })}
                />
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between">
            <Label htmlFor="u-disabled">{t("禁用账号")}</Label>
            <Switch id="u-disabled" checked={!!form.disabled} onCheckedChange={(v) => set("disabled", v)} />
          </div>
        </form>
        <DialogFooter>
          <Button type="submit" form="user-form" disabled={pending}>
            {t("保存")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function UsersPage() {
  const qc = useQueryClient();
  const { user: me } = useAuth();
  const [editing, setEditing] = useState<User | "new" | null>(null);
  const [deleting, setDeleting] = useState<User | null>(null);
  const users = useQuery({ queryKey: usersKey, queryFn: api.admin.users });

  const save = useMutation({
    mutationFn: (u: UserInput) => (editing && editing !== "new" ? api.admin.updateUser(editing.id, u) : api.admin.createUser(u)),
    onSuccess: () => {
      setEditing(null);
      toast.success(t("已保存"));
      void qc.invalidateQueries({ queryKey: usersKey });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.admin.deleteUser(id),
    onSuccess: () => {
      setDeleting(null);
      toast.success(t("已删除用户"));
      void qc.invalidateQueries({ queryKey: usersKey });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  return (
    <>
      <PageHeader
        title={t("用户管理")}
        actions={
          <Button size="sm" onClick={() => setEditing("new")}>
            <Plus /> {t("添加用户")}
          </Button>
        }
      />
      {users.error ? (
        <p className="text-sm text-destructive">{errorMessage(users.error)}</p>
      ) : users.isPending ? (
        <Skeleton className="h-48 w-full" />
      ) : (
        <div className="rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("用户名")}</TableHead>
                <TableHead>{t("角色")}</TableHead>
                <TableHead className="hidden sm:table-cell">{t("根目录")}</TableHead>
                <TableHead className="hidden md:table-cell">{t("权限")}</TableHead>
                <TableHead className="hidden lg:table-cell">{t("创建时间")}</TableHead>
                <TableHead className="w-24" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {users.data.map((u) => (
                <TableRow key={u.id}>
                  <TableCell className="font-medium">
                    {u.username}
                    {u.disabled && (
                      <Badge variant="secondary" className="ml-2">
                        {t("已禁用")}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <Badge variant={u.role === "admin" ? "default" : "outline"}>{u.role === "admin" ? t("管理员") : t("用户")}</Badge>
                  </TableCell>
                  <TableCell className="hidden font-mono text-sm sm:table-cell">{u.basePath}</TableCell>
                  <TableCell className="hidden md:table-cell">
                    <div className="flex gap-1">
                      {u.role === "admin" ? (
                        <span className="text-sm text-muted-foreground">{t("全部")}</span>
                      ) : (
                        permLabels().filter((p) => u.perms[p.key]).map((p) => (
                          <Badge key={p.key} variant="secondary">
                            {p.label}
                          </Badge>
                        ))
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="hidden text-muted-foreground tabular-nums lg:table-cell">{formatDate(u.createdAt)}</TableCell>
                  <TableCell className="text-right">
                    <Button variant="ghost" size="icon-sm" aria-label={t("编辑")} onClick={() => setEditing(u)}>
                      <Pencil />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("删除")}
                      className="text-destructive"
                      disabled={u.id === me?.id}
                      onClick={() => setDeleting(u)}
                    >
                      <Trash2 />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <UserDialog
        open={editing !== null}
        user={editing && editing !== "new" ? editing : undefined}
        pending={save.isPending}
        onOpenChange={(o) => !o && setEditing(null)}
        onSubmit={(u) => save.mutate(u)}
      />
      <ConfirmDialog
        open={!!deleting}
        title={t("删除用户？")}
        description={t("将删除用户「{name}」及其创建的分享。", { name: deleting?.username ?? "" })}
        pending={remove.isPending}
        onOpenChange={(o) => !o && setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
      />
    </>
  );
}
