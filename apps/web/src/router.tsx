import { Link, Navigate, Outlet, createBrowserRouter } from "react-router";
import { AppLayout, RequireAdmin } from "@/components/app-layout";
import { Button } from "@/components/ui/button";
import { AuthProvider } from "@/hooks/use-auth";
import { t } from "@/lib/i18n";
import { FilesPage } from "@/pages/files";
import { LoginPage } from "@/pages/login";
import { SetupPage } from "@/pages/setup";

function Root() {
  return (
    <AuthProvider>
      <Outlet />
    </AuthProvider>
  );
}

function NotFound() {
  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-3">
      <p className="text-4xl font-semibold">404</p>
      <p className="text-muted-foreground">{t("页面不存在")}</p>
      <Button variant="outline" asChild>
        <Link to="/files">{t("返回首页")}</Link>
      </Button>
    </div>
  );
}

export const router = createBrowserRouter([
  {
    element: <Root />,
    children: [
      { path: "/setup", element: <SetupPage /> },
      { path: "/login", element: <LoginPage /> },
      { path: "/s/:id", lazy: () => import("@/pages/share-view").then((m) => ({ Component: m.ShareViewPage })) },
      {
        element: <AppLayout />,
        children: [
          { index: true, element: <Navigate to="/files" replace /> },
          { path: "/files/*", element: <FilesPage /> },
          { path: "/shares", lazy: () => import("@/pages/shares").then((m) => ({ Component: m.SharesPage })) },
          { path: "/s3-keys", lazy: () => import("@/pages/s3-keys").then((m) => ({ Component: m.S3KeysPage })) },
          {
            path: "/admin",
            element: <RequireAdmin />,
            children: [
              { index: true, element: <Navigate to="/admin/mounts" replace /> },
              { path: "mounts", lazy: () => import("@/pages/admin/mounts").then((m) => ({ Component: m.MountsPage })) },
              { path: "users", lazy: () => import("@/pages/admin/users").then((m) => ({ Component: m.UsersPage })) },
              { path: "settings", lazy: () => import("@/pages/admin/settings").then((m) => ({ Component: m.SettingsPage })) },
            ],
          },
        ],
      },
      { path: "*", element: <NotFound /> },
    ],
  },
]);
