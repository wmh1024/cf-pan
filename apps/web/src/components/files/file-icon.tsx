import { File, FileArchive, FileAudio, FileCode, FileImage, FileText, FileVideo, Folder, FolderSymlink } from "lucide-react";
import { cn } from "@/lib/utils";
import { fileKind, type FileKind } from "@/lib/format";
import type { FileItem } from "@/lib/types";

const ICONS: Record<FileKind, { icon: typeof File; color: string }> = {
  folder: { icon: Folder, color: "text-amber-500 fill-amber-500/20" },
  image: { icon: FileImage, color: "text-emerald-500" },
  video: { icon: FileVideo, color: "text-violet-500" },
  audio: { icon: FileAudio, color: "text-pink-500" },
  text: { icon: FileText, color: "text-sky-500" },
  code: { icon: FileCode, color: "text-cyan-600" },
  pdf: { icon: FileText, color: "text-red-500" },
  archive: { icon: FileArchive, color: "text-orange-500" },
  other: { icon: File, color: "text-muted-foreground" },
};

export function FileIcon({ item, className }: { item: Pick<FileItem, "name" | "isDir" | "mime" | "mountPoint">; className?: string }) {
  if (item.mountPoint) return <FolderSymlink className={cn("text-blue-500", className)} />;
  const { icon: Icon, color } = ICONS[fileKind(item)];
  return <Icon className={cn(color, className)} />;
}
