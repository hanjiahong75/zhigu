import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Button, Input, Select, Skeleton } from "antd";
import { ArrowLeftOutlined, CheckCircleOutlined, RightOutlined, UserOutlined } from "@ant-design/icons";
import { useTheme } from "../api/ThemeContext";
import { getUserProfile, updateUserProfile } from "../api/client";
import type { UserProfile } from "../types";
import "./settings.css";

const themes = [["light", "浅色"], ["dark", "深色"], ["system", "跟随系统"]] as const;
const styles = [
  { label: "短线交易", value: "short_term" },
  { label: "中线波段", value: "medium_term" },
  { label: "长线价值", value: "long_term" },
];
const risks = [
  { label: "保守型（低风险）", value: "conservative" },
  { label: "稳健型（中等风险）", value: "moderate" },
  { label: "积极型（高风险）", value: "aggressive" },
];

export default function SettingsPage() {
  const { mode, setMode } = useTheme();
  const [profile, setProfile] = useState<UserProfile>();
  const [saved, setSaved] = useState<UserProfile>();
  const [status, setStatus] = useState<"loading" | "error" | "ready" | "saving" | "failed" | "saved">("loading");
  const saving = status === "saving";
  const changed = profile && saved && (Object.keys(saved) as (keyof UserProfile)[]).some(key => saved[key] !== profile[key]);

  useEffect(() => {
    if (status !== "loading") return;
    const controller = new AbortController();
    getUserProfile(controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setProfile(data);
      setSaved(data);
      setStatus("ready");
    }).catch(() => { if (!controller.signal.aborted) setStatus("error"); });
    return () => controller.abort();
  }, [status]);

  function edit(values: Partial<UserProfile>) {
    if (!profile || saving) return;
    setProfile({ ...profile, ...values });
    setStatus("ready");
  }

  async function save() {
    if (!profile || !changed || saving) return;
    setStatus("saving");
    try {
      await updateUserProfile(profile);
      setSaved(profile);
      setStatus("saved");
    } catch { setStatus("failed"); }
  }

  return <div className="settings-page">
    <header className="desk-search">
      <h1>设置</h1>
      <Link to="/home"><ArrowLeftOutlined /> 返回助手</Link>
    </header>
    <div className="settings-body">
      <section>
        <div><h2>外观</h2><p>更改后立即在这台设备上生效。</p></div>
        <div className="theme-choices" role="radiogroup" aria-label="主题设置">
          {themes.map(([key, label]) => <label key={key}>
            <span className={"theme-preview " + key} aria-hidden="true">
              <svg viewBox="0 0 120 44" fill="none">
                <path d="M1 38 14 29 26 32 43 16 56 22 68 12 82 20 94 17 107 6 119 8" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
            <input type="radio" name="appearance" checked={mode === key} onChange={() => setMode(key)} />{label}
          </label>)}
        </div>
      </section>
      <section>
        <div><h2>投资偏好</h2><p>AI 会据此调整分析重点。</p></div>
        {status === "loading" ? <Skeleton active paragraph={{ rows: 3 }} /> :
          status === "error" ? <div className="settings-retry" role="alert">
            投资偏好加载失败。<Button shape="round" onClick={() => setStatus("loading")}>重新加载</Button>
          </div> : profile && <form onSubmit={e => { e.preventDefault(); save(); }}>
            <div className="settings-fields">
              <div><label htmlFor="investment-style">投资风格</label>
                <Select id="investment-style" value={profile.investment_style} options={styles} disabled={saving}
                  onChange={investment_style => edit({ investment_style })} />
              </div>
              <div><label htmlFor="risk-preference">风险偏好</label>
                <Select id="risk-preference" value={profile.risk_preference} options={risks} disabled={saving}
                  onChange={risk_preference => edit({ risk_preference })} />
              </div>
              <div><label htmlFor="industries">关注行业</label>
                <Input id="industries" placeholder="新能源、半导体" disabled={saving}
                  value={profile.focus_industries ?? ""} onChange={e => edit({ focus_industries: e.target.value })} />
              </div>
              <div><label htmlFor="stocks">重点关注股票</label>
                <Input id="stocks" placeholder="600519, 300750" disabled={saving}
                  value={profile.focus_stocks ?? ""} onChange={e => edit({ focus_stocks: e.target.value })} />
              </div>
            </div>
            <div className="settings-save">
              <span role="status">{saving ? "正在保存…" : status === "failed" ? "保存失败，修改已保留在本页。" :
                status === "saved" ? <><CheckCircleOutlined /> 偏好已保存</> : changed ? "有未保存的更改" : ""}</span>
              <Button type="primary" shape="round" htmlType="submit" loading={saving} disabled={!changed}>
                {status === "failed" ? "重新保存" : "保存偏好"}
              </Button>
            </div>
          </form>}
      </section>
      <section>
        <h2>账号管理</h2>
        <Link to="/user" className="settings-account"><UserOutlined /><span>个人中心<small>修改昵称和密码，管理账号信息</small></span><RightOutlined /></Link>
      </section>
    </div>
  </div>;
}
