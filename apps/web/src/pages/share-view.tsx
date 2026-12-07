import { useQuery } from "@tanstack/react-query";
import { Cloud, Download, LayoutGrid, List, Lock } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import type { FileAction } from "@/components/files/actions";
import { FileIcon } from "@/components/files/file-icon";
import { FileView, sortItems, type SortState, type ViewMode } from "@/components/files/file-view";
import { PathBreadcrumb } from "@/components/files/path-breadcrumb";
import { PreviewDialog } from "@/components/files/preview-dialog";
import { LanguageToggle } from "@/components/language-toggle";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ApiError, api, errorMessage } from "@/lib/api";
import { PREVIEWABLE, fileKind, formatDate, formatSize, withQuery } from "@/lib/format";
import { t } from "@/lib/i18n";
import type { FileItem } from "@/lib/types";

const pwKey = (id: string) => `cf-pan-share-pw:${id}`;

function PasswordCard({ wrong, onSubmit }: { wrong: boolean; onSubmit: (pw: string) => void }) {
  const [pw, setPw] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit(pw);
  };
  return (
    <Card className="mx-auto mt-16 w-full max-w-sm">
      <CardHeader>
        <Lock className="mb-2 size-6 text-muted-foreground" />
        <CardTitle>{t("请输入提取码")}</CardTitle>
        <CardDescription>{t("此分享已加密")}</CardDescription>
      </CardHeader>
      <CardContent>
        <form id="share-pw" onSubmit={submit} className="grid gap-2">
          <Input autoFocus value={pw} onChange={(e) => setPw(e.target.value)} aria-invalid={wrong} placeholder={t("提取码")} />
          {wrong && <p className="text-sm text-destructive">{t("提取码错误")}</p>}
        </form>
      </CardContent>
      <CardFooter>
        <Button type="submit" form="share-pw" className="w-full" disabled={!pw}>
          {t("访问")}
        </Button>
      </CardFooter>
    </Card>
  );
}

function FileCard({ item, onPreview }: { item: FileItem; onPreview: () => void }) {
  return (
    <Card className="mx-auto mt-12 w-full max-w-md">
      <CardHeader className="items-center text-center">
        <FileIcon item={item} className="mx-auto mb-2 size-14" />
        <CardTitle className="break-all">{item.name}</CardTitle>
        <CardDescription>
          {formatSize(item.size)} · {formatDate(item.modified)}
        </CardDescription>
      </CardHeader>
      <CardFooter className="justify-center gap-2">
        {PREVIEWABLE.has(fileKind(item)) && (
          <Button variant="outline" onClick={onPreview}>
            {t("预览")}
          </Button>
        )}
        {item.url && (
          <Button asChild>
            <a href={withQuery(item.url, "dl", "1")}>
              <Download /> {t("下载")}
            </a>
          </Button>
        )}
      </CardFooter>
    </Card>
  );
}

/** Public page for a share link: /s/:id?path=/sub */
export function ShareViewPage() {
  const { id = "" } = useParams();
  const [search, setSearch] = useSearchParams();
  const path = search.get("path") || "/";
  const [password, setPassword] = useState(() => sessionStorage.getItem(pwKey(id)) ?? "");
  const [view, setView] = useState<ViewMode>("list");
  const [sort, setSort] = useState<SortState>({ key: "name", desc: false });
  const [preview, setPreview] = useState<FileItem | null>(null);

  const q = useQuery({
    queryKey: ["share", id, path, password],
    queryFn: () => api.shares.view(id, path, password || undefined),
    retry: false,
  });
  const items = useMemo(() => (q.data?.items ? sortItems(q.data.items, sort) : undefined), [q.data, sort]);

  const code = q.error instanceof ApiError ? q.error.code : undefined;
  const goto = (p: string) => setSearch(p === "/" ? {} : { path: p });
  const open = (item: FileItem) => {
    if (item.isDir) return goto(item.path);
    if (PREVIEWABLE.has(fileKind(item)) && item.url) return setPreview(item);
    if (item.url) window.location.href = withQuery(item.url, "dl", "1");
  };
  const actionsFor = (item: FileItem): FileAction[] =>
    item.isDir || !item.url
      ? []
      : [
          { key: "download", label: t("下载"), icon: <Download />, onSelect: () => (window.location.href = withQuery(item.url!, "dl", "1")) },
        ];

  let body: React.ReactNode;
  if (code === "PASSWORD_REQUIRED" || code === "WRONG_PASSWORD") {
    body = (
      <PasswordCard
        wrong={code === "WRONG_PASSWORD"}
        onSubmit={(pw) => {
          sessionStorage.setItem(pwKey(id), pw);
          setPassword(pw);
        }}
      />
    );
  } else if (q.error) {
    body = (
      <p className="mt-20 text-center text-muted-foreground">
        {code === "EXPIRED" ? t("分享已过期") : code === "NOT_FOUND" ? t("分享不存在或已被取消") : errorMessage(q.error)}
      </p>
    );
  } else if (q.isPending) {
    body = <Skeleton className="mt-6 h-64 w-full" />;
  } else if (q.data.item && !q.data.share.isDir) {
    body = <FileCard item={q.data.item} onPreview={() => setPreview(q.data.item!)} />;
  } else {
    body = (
      <>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <PathBreadcrumb path={path} rootLabel={q.data.share.name} onNavigate={goto} />
          <ToggleGroup type="single" variant="outline" size="sm" className="ml-auto" value={view} onValueChange={(v) => v && setView(v as ViewMode)}>
            <ToggleGroupItem value="list" aria-label={t("列表视图")}>
              <List />
            </ToggleGroupItem>
            <ToggleGroupItem value="grid" aria-label={t("网格视图")}>
              <LayoutGrid />
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
        <FileView items={items} loading={false} view={view} sort={sort} onSortChange={setSort} onOpen={open} actionsFor={actionsFor} />
      </>
    );
  }

  return (
    <div className="min-h-svh bg-muted/30">
      <header className="flex h-12 items-center gap-2 border-b bg-background px-4">
        <Link to="/" className="flex items-center gap-2 font-semibold">
          <div className="flex size-7 items-center justify-center rounded-lg bg-orange-500 text-white">
            <Cloud className="size-4" />
          </div>
          cf-pan
        </Link>
        {q.data?.share.expiresAt && (
          <span className="ml-3 hidden text-xs text-muted-foreground sm:inline">{t("有效期至 {date}", { date: formatDate(q.data.share.expiresAt) })}</span>
        )}
        <div className="ml-auto">
          <LanguageToggle />
          <ThemeToggle />
        </div>
      </header>
      <main className="mx-auto max-w-5xl p-4 md:p-6">{body}</main>
      <PreviewDialog item={preview} onOpenChange={(o) => !o && setPreview(null)} />
    </div>
  );
}
