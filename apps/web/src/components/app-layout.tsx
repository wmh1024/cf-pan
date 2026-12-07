import { ChevronsUpDown, Cloud, FolderOpen, HardDrive, KeyRound, KeySquare, LogIn, LogOut, Settings, Share2, Users } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link, NavLink, Navigate, Outlet, useLocation } from "react-router";
import { ChangePasswordDialog } from "@/components/change-password-dialog";
import { LanguageToggle } from "@/components/language-toggle";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { useAuth } from "@/hooks/use-auth";
import { copyText, webdavUrl } from "@/lib/clipboard";
import { t } from "@/lib/i18n";
import { FullPageSpinner } from "@/components/full-page-spinner";

interface NavEntry {
  to: string;
  label: string;
  icon: ReactNode;
}

function NavGroup({ label, items }: { label: string; items: NavEntry[] }) {
  const { pathname } = useLocation();
  return (
    <SidebarGroup>
      <SidebarGroupLabel>{label}</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>
          {items.map((item) => (
            <SidebarMenuItem key={item.to}>
              <SidebarMenuButton asChild isActive={pathname === item.to || pathname.startsWith(item.to + "/")} tooltip={item.label}>
                <NavLink to={item.to}>
                  {item.icon}
                  <span>{item.label}</span>
                </NavLink>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

function UserMenu() {
  const { user, info, signOut } = useAuth();
  const [pwOpen, setPwOpen] = useState(false);
  if (!user) return null;

  if (user.role === "guest") {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton asChild tooltip={t("登录")}>
            <Link to="/login">
              <LogIn />
              <span>{t("登录")}</span>
            </Link>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    );
  }

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton size="lg">
              <div className="flex size-8 items-center justify-center rounded-lg bg-primary text-sm font-semibold text-primary-foreground uppercase">
                {user.username.slice(0, 1)}
              </div>
              <div className="grid flex-1 text-left text-sm leading-tight">
                <span className="truncate font-medium">{user.username}</span>
                <span className="truncate text-xs text-muted-foreground">{user.role === "admin" ? t("管理员") : t("用户")}</span>
              </div>
              <ChevronsUpDown className="ml-auto size-4" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" className="w-(--radix-dropdown-menu-trigger-width) min-w-48">
            <DropdownMenuLabel>{user.username}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setPwOpen(true)}>
              <KeyRound /> {t("修改密码")}
            </DropdownMenuItem>
            {info?.webdavEnabled && (
              <DropdownMenuItem onSelect={() => copyText(webdavUrl(), t("WebDAV 地址已复制，用户名和密码与网页登录相同"))}>
                <HardDrive /> {t("复制 WebDAV 地址")}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem variant="destructive" onSelect={signOut}>
              <LogOut /> {t("退出登录")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <ChangePasswordDialog open={pwOpen} onOpenChange={setPwOpen} />
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

/** Authenticated shell: sidebar navigation + header. Redirects to setup/login when needed. */
export function AppLayout() {
  const { info, user, loading, isAdmin } = useAuth();

  if (loading) return <FullPageSpinner />;
  if (info && !info.initialized) return <Navigate to="/setup" replace />;
  if (!user) return <Navigate to="/login" replace />;

  const main: NavEntry[] = [{ to: "/files", label: t("文件"), icon: <FolderOpen /> }];
  if (user.role !== "guest" && (user.perms.share || isAdmin)) {
    main.push({ to: "/shares", label: t("我的分享"), icon: <Share2 /> });
  }
  if (user.role !== "guest" && (info?.s3Enabled || isAdmin)) {
    main.push({ to: "/s3-keys", label: t("S3 访问密钥"), icon: <KeySquare /> });
  }
  const admin: NavEntry[] = [
    { to: "/admin/mounts", label: t("存储挂载"), icon: <HardDrive /> },
    { to: "/admin/users", label: t("用户管理"), icon: <Users /> },
    { to: "/admin/settings", label: t("站点设置"), icon: <Settings /> },
  ];

  return (
    <SidebarProvider>
      <Sidebar collapsible="icon">
        <SidebarHeader>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton size="lg" asChild>
                <Link to="/files">
                  <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-orange-500 text-white">
                    <Cloud className="size-4" />
                  </div>
                  <span className="truncate font-semibold group-data-[collapsible=icon]:hidden">{info?.siteTitle || "cf-pan"}</span>
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>
        <SidebarContent>
          <NavGroup label={t("网盘")} items={main} />
          {isAdmin && <NavGroup label={t("管理")} items={admin} />}
        </SidebarContent>
        <SidebarFooter>
          <UserMenu />
        </SidebarFooter>
      </Sidebar>
      <SidebarInset className="min-w-0">
        <header className="sticky top-0 z-10 flex h-12 shrink-0 items-center gap-2 border-b bg-background/95 px-3 backdrop-blur">
          <SidebarTrigger />
          <span className="text-sm font-medium text-muted-foreground">{info?.siteTitle || "cf-pan"}</span>
          <div className="ml-auto flex items-center gap-1">
            {user.role === "guest" && (
              <Button variant="outline" size="sm" asChild>
                <Link to="/login">{t("登录")}</Link>
              </Button>
            )}
            <LanguageToggle />
            <ThemeToggle />
          </div>
        </header>
        <div className="flex min-h-0 flex-1 flex-col p-4 md:p-6">
          <Outlet />
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}

/** Wraps admin-only routes. */
export function RequireAdmin() {
  const { isAdmin } = useAuth();
  return isAdmin ? <Outlet /> : <Navigate to="/files" replace />;
}
