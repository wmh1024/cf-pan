import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Copy,
  Download,
  ExternalLink,
  FolderInput,
  FolderPlus,
  LayoutGrid,
  Link2,
  List,
  Pencil,
  RefreshCw,
  Share2,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { useNavigate, useParams } from "react-router";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { FileAction } from "@/components/files/actions";
import { DestinationDialog } from "@/components/files/destination-dialog";
import { FileView, sortItems, type SortState, type ViewMode } from "@/components/files/file-view";
import { NameDialog } from "@/components/files/name-dialog";
import { PathBreadcrumb } from "@/components/files/path-breadcrumb";
import { PreviewDialog } from "@/components/files/preview-dialog";
import { ShareDialog } from "@/components/files/share-dialog";
import { UploadPanel } from "@/components/files/upload-panel";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useAuth } from "@/hooks/use-auth";
import { api, errorMessage } from "@/lib/api";
import { PREVIEWABLE, absoluteUrl, encodePath, fileKind, joinPath, parentPath, withQuery } from "@/lib/format";
import { listKey } from "@/lib/query";
import type { FileItem } from "@/lib/types";
import { enqueueUploads } from "@/lib/upload";
import { cn } from "@/lib/utils";
import { t } from "@/lib/i18n";

type DialogState =
  | { type: "mkdir" }
  | { type: "rename"; item: FileItem }
  | { type: "move" | "copy"; paths: string[] }
  | { type: "delete"; paths: string[] }
  | { type: "share"; item: FileItem }
  | { type: "preview"; item: FileItem }
  | null;

const VIEW_KEY = "cf-pan-view";

export function FilesPage() {
  const params = useParams();
  const path = "/" + (params["*"] ?? "").split("/").filter(Boolean).join("/");
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { user, isAdmin } = useAuth();

  const [view, setView] = useState<ViewMode>(() => (localStorage.getItem(VIEW_KEY) as ViewMode) || "list");
  const [sort, setSort] = useState<SortState>({ key: "name", desc: false });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<DialogState>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => setSelected(new Set()), [path]);
  useEffect(() => localStorage.setItem(VIEW_KEY, view), [view]);

  const list = useQuery({ queryKey: listKey(path), queryFn: () => api.fs.list(path) });
  const items = useMemo(() => (list.data ? sortItems(list.data.items, sort) : undefined), [list.data, sort]);
  const caps = list.data?.capabilities ?? {};

  const perms = {
    write: isAdmin || !!user?.perms.write,
    delete: isAdmin || !!user?.perms.delete,
    share: user?.role !== "guest" && (isAdmin || !!user?.perms.share),
  };
  const can = {
    upload: perms.write && !!caps.upload,
    mkdir: perms.write && !!caps.mkdir,
    rename: perms.write && !!caps.rename,
    move: perms.write && !!caps.move,
    copy: perms.write && !!caps.copy,
    remove: perms.delete && !!caps.remove,
  };

  const goto = (p: string) => navigate(p === "/" ? "/files" : `/files${encodePath(p)}`);
  const refresh = async () => {
    await qc.fetchQuery({ queryKey: listKey(path), queryFn: () => api.fs.list(path, true) });
  };
  const close = () => setDialog(null);

  const op = useMutation({
    mutationFn: async (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => {
      close();
      setSelected(new Set());
      void qc.invalidateQueries({ queryKey: ["fs", "list"] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const open = (item: FileItem) => {
    if (item.isDir) return goto(item.path);
    if (PREVIEWABLE.has(fileKind(item)) && item.url) return setDialog({ type: "preview", item });
    if (item.url) window.location.href = withQuery(item.url, "dl", "1");
  };

  const actionsFor = (item: FileItem): FileAction[] => {
    const fixed = item.mountPoint; // mount roots can't be renamed / moved / deleted
    const a: FileAction[] = [{ key: "open", label: t("打开"), icon: <ExternalLink />, onSelect: () => open(item) }];
    if (!item.isDir && item.url) {
      const url = item.url;
      a.push(
        { key: "download", label: t("下载"), icon: <Download />, onSelect: () => (window.location.href = withQuery(url, "dl", "1")) },
        {
          key: "link",
          label: t("复制直链"),
          icon: <Link2 />,
          onSelect: () => navigator.clipboard.writeText(absoluteUrl(url)).then(() => toast.success(t("链接已复制"))),
        },
      );
    }
    if (perms.share) a.push({ key: "share", label: t("分享"), icon: <Share2 />, onSelect: () => setDialog({ type: "share", item }) });
    if (!fixed && (can.rename || can.move || can.copy)) a.push(null);
    if (!fixed && can.rename) a.push({ key: "rename", label: t("重命名"), icon: <Pencil />, onSelect: () => setDialog({ type: "rename", item }) });
    if (!fixed && can.move) a.push({ key: "move", label: t("移动到…"), icon: <FolderInput />, onSelect: () => setDialog({ type: "move", paths: [item.path] }) });
    if (!fixed && can.copy) a.push({ key: "copy", label: t("复制到…"), icon: <Copy />, onSelect: () => setDialog({ type: "copy", paths: [item.path] }) });
    if (!fixed && can.remove) {
      a.push(null, { key: "delete", label: t("删除"), icon: <Trash2 />, destructive: true, onSelect: () => setDialog({ type: "delete", paths: [item.path] }) });
    }
    return a;
  };

  const upload = (files: FileList | File[] | null) => {
    if (!files || files.length === 0) return;
    enqueueUploads(Array.from(files), path, !!caps.multipart);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (can.upload) upload(e.dataTransfer.files);
  };

  const selectedPaths = [...selected];
  const selectionHasMount = items?.some((i) => i.mountPoint && selected.has(i.path)) ?? false;

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onDragOver={(e) => {
        if (!can.upload || !e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={onDrop}
    >
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <PathBreadcrumb path={path} onNavigate={goto} />
        <div className="ml-auto flex items-center gap-2">
          {can.upload && (
            <>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  upload(e.target.files);
                  e.target.value = "";
                }}
              />
              <Button size="sm" onClick={() => fileInput.current?.click()}>
                <Upload /> {t("上传")}
              </Button>
            </>
          )}
          {can.mkdir && (
            <Button size="sm" variant="outline" onClick={() => setDialog({ type: "mkdir" })}>
              <FolderPlus /> {t("新建文件夹")}
            </Button>
          )}
          <Button size="icon-sm" variant="outline" aria-label={t("刷新")} disabled={list.isFetching} onClick={refresh}>
            <RefreshCw className={cn(list.isFetching && "animate-spin")} />
          </Button>
          <ToggleGroup type="single" variant="outline" size="sm" value={view} onValueChange={(v) => v && setView(v as ViewMode)}>
            <ToggleGroupItem value="list" aria-label={t("列表视图")}>
              <List />
            </ToggleGroupItem>
            <ToggleGroupItem value="grid" aria-label={t("网格视图")}>
              <LayoutGrid />
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
      </div>

      {selected.size > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border bg-muted/50 px-3 py-1.5 text-sm">
          <span>{t("已选择 {count} 项", { count: selected.size })}</span>
          <div className="ml-auto flex flex-wrap items-center gap-1">
            {can.move && !selectionHasMount && (
              <Button size="sm" variant="ghost" onClick={() => setDialog({ type: "move", paths: selectedPaths })}>
                <FolderInput /> {t("移动")}
              </Button>
            )}
            {can.copy && !selectionHasMount && (
              <Button size="sm" variant="ghost" onClick={() => setDialog({ type: "copy", paths: selectedPaths })}>
                <Copy /> {t("复制")}
              </Button>
            )}
            {can.remove && !selectionHasMount && (
              <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setDialog({ type: "delete", paths: selectedPaths })}>
                <Trash2 /> {t("删除")}
              </Button>
            )}
            <Button size="icon-sm" variant="ghost" aria-label={t("取消选择")} onClick={() => setSelected(new Set())}>
              <X />
            </Button>
          </div>
        </div>
      )}

      {list.error ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 py-20 text-center">
          <p className="text-sm text-destructive">{errorMessage(list.error)}</p>
          {path !== "/" && (
            <Button variant="outline" size="sm" onClick={() => goto(parentPath(path))}>
              {t("返回上一级")}
            </Button>
          )}
        </div>
      ) : (
        <FileView
          items={items}
          loading={list.isPending}
          view={view}
          sort={sort}
          onSortChange={setSort}
          onOpen={open}
          actionsFor={actionsFor}
          selection={can.move || can.copy || can.remove ? { selected, onChange: setSelected } : undefined}
          emptyText={can.upload ? t("此文件夹为空，拖拽文件到这里上传") : t("此文件夹为空")}
        />
      )}

      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-xl border-2 border-dashed border-primary bg-background/80">
          <div className="flex flex-col items-center gap-2 text-primary">
            <Upload className="size-8" />
            <span className="text-sm font-medium">{t("松开以上传到当前文件夹")}</span>
          </div>
        </div>
      )}

      <UploadPanel />

      <NameDialog
        open={dialog?.type === "mkdir"}
        title={t("新建文件夹")}
        pending={op.isPending}
        onOpenChange={(o) => !o && close()}
        onSubmit={(name) => op.mutate(() => api.fs.mkdir(joinPath(path, name)))}
      />
      <NameDialog
        open={dialog?.type === "rename"}
        title={t("重命名")}
        initial={dialog?.type === "rename" ? dialog.item.name : ""}
        pending={op.isPending}
        onOpenChange={(o) => !o && close()}
        onSubmit={(name) => dialog?.type === "rename" && op.mutate(() => api.fs.rename(dialog.item.path, name))}
      />
      <DestinationDialog
        open={dialog?.type === "move" || dialog?.type === "copy"}
        title={dialog?.type === "copy" ? t("复制到") : t("移动到")}
        confirmLabel={dialog?.type === "copy" ? t("复制到此处") : t("移动到此处")}
        startPath={path}
        pending={op.isPending}
        onOpenChange={(o) => !o && close()}
        onConfirm={(dst) => {
          if (dialog?.type === "move") op.mutate(() => api.fs.move(dialog.paths, dst));
          else if (dialog?.type === "copy") op.mutate(() => api.fs.copy(dialog.paths, dst));
        }}
      />
      <ConfirmDialog
        open={dialog?.type === "delete"}
        title={t("确认删除？")}
        description={
          dialog?.type === "delete" && dialog.paths.length === 1
            ? t("将永久删除「{name}」，此操作无法撤销。", { name: dialog.paths[0].slice(dialog.paths[0].lastIndexOf("/") + 1) })
            : t("将永久删除选中的 {count} 项，此操作无法撤销。", { count: dialog?.type === "delete" ? dialog.paths.length : 0 })
        }
        pending={op.isPending}
        onOpenChange={(o) => !o && close()}
        onConfirm={() => dialog?.type === "delete" && op.mutate(() => api.fs.remove(dialog.paths))}
      />
      <ShareDialog item={dialog?.type === "share" ? dialog.item : null} onOpenChange={(o) => !o && close()} />
      <PreviewDialog item={dialog?.type === "preview" ? dialog.item : null} onOpenChange={(o) => !o && close()} />
    </div>
  );
}
