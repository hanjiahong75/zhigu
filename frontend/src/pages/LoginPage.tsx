import { useState, useEffect } from "react";
import { useNavigate, Link } from "react-router-dom";
import { Form, Input, Button, Alert, App } from "antd";
import { UserOutlined, LockOutlined } from "@ant-design/icons";
import AuthShell from "../components/AuthShell";
import { useAuth, apiAuth } from "../api/auth";

export default function LoginPage() {
  const { user, loading: authLoading, login } = useAuth();
  const { message } = App.useApp();
  const navigate = useNavigate();
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState("");

  // Auto-redirect if already logged in
  useEffect(() => {
    if (!authLoading && user) navigate("/home", { replace: true });
  }, [authLoading, user, navigate]);

  if (authLoading) return <div style={{ minHeight: "100vh", background: "var(--bg-primary)" }} />;
  if (user) return null;

  const onFinish = async (values: { username: string; password: string }) => {
    setLoginError("");
    setLoginLoading(true);
    try {
      const resp = await apiAuth("/auth/login", {
        method: "POST",
        body: JSON.stringify(values),
      });
      if (!resp.ok) {
        setLoginError(resp.status === 401
          ? "用户名或密码错误，请检查后重试。"
          : "登录服务暂时不可用，请确认后端已启动后重试。");
        return;
      }
      const data = await resp.json();
      login(data.token, data.user);
      message.success("登录成功");
      navigate("/home");
    } catch {
      setLoginError("无法连接登录服务，请检查网络和后端服务后重试。");
    } finally {
      setLoginLoading(false);
    }
  };

  return (
    <App>
      <AuthShell overline="AI 智能投研助手" title="欢迎回来" subtitle="登录知股，让 AI 陪你做投研">
        <Form onFinish={onFinish} onValuesChange={() => setLoginError("")} size="large">
          <Form.Item name="username" rules={[{ required: true, message: "请输入用户名" }]}>
            <Input prefix={<UserOutlined />} placeholder="用户名" />
          </Form.Item>
          <Form.Item name="password" rules={[{ required: true, message: "请输入密码" }]}>
            <Input.Password prefix={<LockOutlined />} placeholder="密码" />
          </Form.Item>
          {loginError && <Alert type="error" showIcon message={loginError} style={{ marginBottom: 16 }} />}
          <Form.Item style={{ marginBottom: 12 }}>
            <Button type="primary" htmlType="submit" loading={loginLoading} block>
              登录
            </Button>
          </Form.Item>
        </Form>
        <div style={{ textAlign: "center", fontSize: 13 }}>
          <span style={{ color: "var(--text-muted)" }}>还没有账号？</span>
          <Link to="/register" className="auth-link" style={{ marginLeft: 8 }}>
            立即注册
          </Link>
        </div>
      </AuthShell>
    </App>
  );
}
