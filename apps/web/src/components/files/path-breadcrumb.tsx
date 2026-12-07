import { Home } from "lucide-react";
import { Fragment } from "react";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { pathSegments } from "@/lib/format";
import { t } from "@/lib/i18n";

interface Props {
  path: string;
  rootLabel?: string;
  onNavigate: (path: string) => void;
}

export function PathBreadcrumb({ path, rootLabel, onNavigate }: Props) {
  rootLabel ??= t("全部文件");
  const segs = pathSegments(path);
  return (
    <Breadcrumb className="min-w-0">
      <BreadcrumbList className="flex-nowrap overflow-x-auto">
        <BreadcrumbItem>
          {segs.length === 0 ? (
            <BreadcrumbPage className="flex items-center gap-1.5">
              <Home className="size-4" /> {rootLabel}
            </BreadcrumbPage>
          ) : (
            <BreadcrumbLink asChild>
              <button type="button" className="flex items-center gap-1.5" onClick={() => onNavigate("/")}>
                <Home className="size-4" /> {rootLabel}
              </button>
            </BreadcrumbLink>
          )}
        </BreadcrumbItem>
        {segs.map((s, i) => (
          <Fragment key={s.path}>
            <BreadcrumbSeparator />
            <BreadcrumbItem className="whitespace-nowrap">
              {i === segs.length - 1 ? (
                <BreadcrumbPage>{s.name}</BreadcrumbPage>
              ) : (
                <BreadcrumbLink asChild>
                  <button type="button" onClick={() => onNavigate(s.path)}>
                    {s.name}
                  </button>
                </BreadcrumbLink>
              )}
            </BreadcrumbItem>
          </Fragment>
        ))}
      </BreadcrumbList>
    </Breadcrumb>
  );
}
