import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { fileKind, formatSize, withQuery } from "@/lib/format";
import type { FileItem } from "@/lib/types";
import { t } from "@/lib/i18n";

/** Text previews read at most this many bytes. */
const TEXT_LIMIT = 1024 * 1024;

function TextPreview({ url, size }: { url: string; size: number }) {
  const { data, isPending, error } = useQuery({
    queryKey: ["preview-text", url],
    queryFn: async () => {
      const res = await fetch(url, { headers: size > TEXT_LIMIT ? { Range: `bytes=0-${TEXT_LIMIT - 1}` } : {} });
      if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
      return res.text();
    },
    staleTime: Infinity,
  });
  if (isPending) return <Skeleton className="h-[60vh] w-full" />;
  if (error) return <p className="text-sm text-destructive">{t("无法加载文件内容：{error}", { error: error.message })}</p>;
  return (
    <pre className="max-h-[70vh] overflow-auto rounded-lg bg-muted p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all">
      {data}
      {size > TEXT_LIMIT && "\n\n… " + t("文件过大，仅显示前 1 MB")}
    </pre>
  );
}

function PreviewBody({ item }: { item: FileItem }) {
  const url = item.url!;
  switch (fileKind(item)) {
    case "image":
      return <img src={url} alt={item.name} className="mx-auto max-h-[75vh] rounded-lg object-contain" />;
    case "video":
      return <video src={url} controls autoPlay className="max-h-[75vh] w-full rounded-lg bg-black" />;
    case "audio":
      return <audio src={url} controls autoPlay className="w-full" />;
    case "pdf":
      return <iframe src={url} title={item.name} className="h-[75vh] w-full rounded-lg border" />;
    case "text":
    case "code":
      return <TextPreview url={url} size={item.size} />;
    default:
      return <p className="py-10 text-center text-sm text-muted-foreground">{t("该文件类型暂不支持预览")}</p>;
  }
}

export function PreviewDialog({ item, onOpenChange }: { item: FileItem | null; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={!!item} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-4xl">
        {item?.url && (
          <>
            <DialogHeader className="pr-8">
              <DialogTitle className="truncate">{item.name}</DialogTitle>
              <DialogDescription className="flex items-center gap-3">
                <span>{formatSize(item.size)}</span>
                <Button variant="link" size="sm" className="h-auto p-0" asChild>
                  <a href={withQuery(item.url, "dl", "1")}>
                    <Download /> {t("下载")}
                  </a>
                </Button>
              </DialogDescription>
            </DialogHeader>
            <PreviewBody item={item} />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
