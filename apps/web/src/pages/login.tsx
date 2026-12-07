import { useMutation } from "@tanstack/react-query";
import { Link, Navigate, useNavigate } from "react-router";
import { toast } from "sonner";
import { FullPageSpinner } from "@/components/full-page-spinner";
import { useAuth } from "@/hooks/use-auth";
import { api, errorMessage } from "@/lib/api";
import { t } from "@/lib/i18n";
import { AuthCard } from "./auth-card";

export function LoginPage() {
  const { info, user, loading, signIn } = useAuth();
  const navigate = useNavigate();
  const mutation = useMutation({
    mutationFn: ({ username, password }: { username: string; password: string }) => api.auth.login(username, password),
    onSuccess: ({ token, user }) => {
      signIn(token, user);
      navigate("/files", { replace: true });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  if (loading) return <FullPageSpinner />;
  if (info && !info.initialized) return <Navigate to="/setup" replace />;
  if (user && user.role !== "guest") return <Navigate to="/files" replace />;

  return (
    <AuthCard
      title={t("登录 {site}", { site: info?.siteTitle || "cf-pan" })}
      description={t("使用你的账号登录网盘")}
      submitLabel={t("登录")}
      pending={mutation.isPending}
      onSubmit={(username, password) => mutation.mutate({ username, password })}
      footer={
        info?.guestEnabled && (
          <Link to="/files" className="text-sm text-muted-foreground hover:underline">
            {t("以访客身份浏览")}
          </Link>
        )
      }
    />
  );
}
