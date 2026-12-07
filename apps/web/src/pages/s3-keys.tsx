import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, KeyRound, Plus, Trash2, TriangleAlert } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, errorMessage } from "@/lib/api";
import { copyText, s3Url } from "@/lib/clipboard";
import { formatDate } from "@/lib/format";
import { t } from "@/lib/i18n";
import type { S3Key } from "@/lib/types";

const keysKey = ["s3keys"] as const;

function CopyField({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  return (
    <div className="grid gap-1.5">
      <Label>{label}</Label>
      <div className="flex gap-2">
        <Input readOnly value={value} className="font-mono text-xs" type={secret ? "text" : undefined} onFocus={(e) => e.currentTarget.select()} />
        <Button type="button" variant="outline" size="icon" aria-label={t("复制{label}", { label })} onClick={() => copyText(value, t("{label}已复制", { label }))}>
          <Copy />
        </Button>
      </div>
    </div>
  );
}

export function S3KeysPage() {
  const qc = useQueryClient();
  const { data, isPending, error } = useQuery({ queryKey: keysKey, queryFn: api.s3keys.list });
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [created, setCreated] = useState<(S3Key & { secretKey: string }) | null>(null);
  const [deleting, setDeleting] = useState<S3Key | null>(null);

  const create = useMutation({
    mutationFn: (n: string) => api.s3keys.create(n),
    onSuccess: (k) => {
      setCreating(false);
      setName("");
      setCreated(k);
      void qc.invalidateQueries({ queryKey: keysKey });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const remove = useMutation({
    mutationFn: (k: string) => api.s3keys.remove(k),
    onSuccess: () => {
      setDeleting(null);
      toast.success(t("访问密钥已删除"));
      void qc.invalidateQueries({ queryKey: keysKey });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate(name);
  };

  return (
    <>
      <PageHeader
        title={t("S3 访问密钥")}
        description={t("用 rclone、AWS CLI、Cyberduck 等 S3 客户端访问网盘，权限与你的账号相同")}
        actions={
          <Button onClick={() => setCreating(true)} disabled={data && !data.enabled}>
            <Plus /> {t("创建密钥")}
          </Button>
        }
      />
      {error ? (
        <p className="text-sm text-destructive">{errorMessage(error)}</p>
      ) : isPending ? (
        <Skeleton className="h-60 w-full" />
      ) : (
        <div className="grid gap-6">
          {!data.enabled && (
            <p className="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm">
              <TriangleAlert className="size-4 shrink-0 text-amber-500" />
              {t("管理员已关闭 S3 接口，现有密钥暂时无法使用。")}
            </p>
          )}
          <Card>
            <CardHeader>
              <CardTitle>{t("连接信息")}</CardTitle>
              <CardDescription>{t("使用 path-style 寻址和 SigV4 签名；Region 填任意值（如 auto 或 us-east-1）均可。")}</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-4">
              <CopyField label="Endpoint" value={s3Url()} />
              <div className="grid gap-1.5">
                <Label>Bucket</Label>
                {data.buckets.length ? (
                  <div className="rounded-lg border">
                    <Table>
                      <TableBody>
                        {data.buckets.map((b) => (
                          <TableRow key={b.name}>
                            <TableCell className="font-mono">{b.name}</TableCell>
                            <TableCell className="text-muted-foreground">{b.path}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">{t("管理员尚未配置 Bucket。")}</p>
                )}
                <p className="text-xs text-muted-foreground">{t("Bucket 对应的目录相对于你的根目录。")}</p>
              </div>
            </CardContent>
          </Card>

          {data.keys.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed py-12 text-center text-sm text-muted-foreground">
              <KeyRound className="size-8 opacity-50" />
              {t("还没有访问密钥。")}
            </div>
          ) : (
            <div className="rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Access Key ID</TableHead>
                    <TableHead>{t("备注")}</TableHead>
                    <TableHead className="hidden sm:table-cell">{t("创建时间")}</TableHead>
                    <TableHead className="hidden md:table-cell">{t("最近使用")}</TableHead>
                    <TableHead className="w-24" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.keys.map((k) => (
                    <TableRow key={k.accessKey}>
                      <TableCell className="font-mono text-xs">{k.accessKey}</TableCell>
                      <TableCell className="max-w-40 truncate">{k.name || <span className="text-muted-foreground">—</span>}</TableCell>
                      <TableCell className="hidden text-muted-foreground tabular-nums sm:table-cell">{formatDate(k.createdAt)}</TableCell>
                      <TableCell className="hidden text-muted-foreground tabular-nums md:table-cell">
                        {k.lastUsedAt ? formatDate(k.lastUsedAt) : t("从未")}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button variant="ghost" size="icon-sm" aria-label={t("复制 Access Key ID")} onClick={() => copyText(k.accessKey, t("Access Key ID 已复制"))}>
                          <Copy />
                        </Button>
                        <Button variant="ghost" size="icon-sm" aria-label={t("删除")} className="text-destructive" onClick={() => setDeleting(k)}>
                          <Trash2 />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      )}

      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent className="sm:max-w-md">
          <form onSubmit={submit} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>{t("创建访问密钥")}</DialogTitle>
              <DialogDescription>{t("密钥拥有与你的账号相同的读写权限。")}</DialogDescription>
            </DialogHeader>
            <div className="grid gap-1.5">
              <Label htmlFor="key-name">{t("备注（可选）")}</Label>
              <Input id="key-name" value={name} maxLength={64} placeholder={t("例如：NAS 备份")} onChange={(e) => setName(e.target.value)} autoFocus />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreating(false)}>
                {t("取消")}
              </Button>
              <Button type="submit" disabled={create.isPending}>
                {t("创建")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!created} onOpenChange={(o) => !o && setCreated(null)}>
        <DialogContent className="sm:max-w-lg" onInteractOutside={(e) => e.preventDefault()}>
          <DialogHeader>
            <DialogTitle>{t("访问密钥已创建")}</DialogTitle>
            <DialogDescription>{t("Secret Access Key 只显示这一次，请立即保存。")}</DialogDescription>
          </DialogHeader>
          {created && (
            <div className="grid gap-4">
              <CopyField label="Endpoint" value={s3Url()} />
              <CopyField label="Access Key ID" value={created.accessKey} />
              <CopyField label="Secret Access Key" value={created.secretKey} secret />
              <div className="grid gap-1.5">
                <Label>{t("rclone 配置示例")}</Label>
                <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">{`[cf-pan]
type = s3
provider = Other
endpoint = ${s3Url()}
access_key_id = ${created.accessKey}
secret_access_key = ${created.secretKey}
force_path_style = true`}</pre>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button onClick={() => setCreated(null)}>{t("我已保存")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!deleting}
        title={t("删除访问密钥？")}
        description={t("使用 {key} 的客户端将立即无法访问。", { key: deleting?.accessKey ?? "" })}
        confirmLabel={t("删除")}
        pending={remove.isPending}
        onOpenChange={(o) => !o && setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting.accessKey)}
      />
    </>
  );
}
