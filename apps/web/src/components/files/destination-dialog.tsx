import { useQuery } from "@tanstack/react-query";
import { CornerLeftUp } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { parentPath } from "@/lib/format";
import { listKey } from "@/lib/query";
import { FileIcon } from "./file-icon";
import { PathBreadcrumb } from "./path-breadcrumb";
import { t } from "@/lib/i18n";

interface Props {
  open: boolean;
  title: string;
  confirmLabel: string;
  startPath: string;
  pending?: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (dst: string) => void;
}

/** Folder picker for move / copy. */
export function DestinationDialog({ open, title, confirmLabel, startPath, pending, onOpenChange, onConfirm }: Props) {
  const [path, setPath] = useState(startPath);
  useEffect(() => {
    if (open) setPath(startPath);
  }, [open, startPath]);

  const { data, isPending } = useQuery({ queryKey: listKey(path), queryFn: () => api.fs.list(path), enabled: open });
  const dirs = data?.items.filter((i) => i.isDir) ?? [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{t("选择目标文件夹")}</DialogDescription>
        </DialogHeader>
        <PathBreadcrumb path={path} onNavigate={setPath} />
        <ScrollArea className="h-72 rounded-lg border">
          <div className="p-1">
            {path !== "/" && (
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted"
                onClick={() => setPath(parentPath(path))}
              >
                <CornerLeftUp className="size-4" /> {t("上一级")}
              </button>
            )}
            {isPending
              ? Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="m-1 h-7" />)
              : dirs.map((d) => (
                  <button
                    key={d.path}
                    type="button"
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
                    onClick={() => setPath(d.path)}
                  >
                    <FileIcon item={d} className="size-4 shrink-0" />
                    <span className="truncate">{d.name}</span>
                  </button>
                ))}
            {!isPending && dirs.length === 0 && <p className="p-4 text-center text-sm text-muted-foreground">{t("没有子文件夹")}</p>}
          </div>
        </ScrollArea>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("取消")}
          </Button>
          <Button disabled={pending} onClick={() => onConfirm(path)}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
