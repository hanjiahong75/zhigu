import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { FileTextOutlined, HistoryOutlined, RightOutlined } from "@ant-design/icons";
import { getRecentResearch, type RecentResearch } from "../api/client";
import { useChat } from "../api/ChatContext";
import StockSearch, { type SelectStock } from "./StockSearch";
import "./recent-research.css";

export type { SelectStock } from "./StockSearch";

const reportTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

export default function ResearchEntry({ onSelect }: { onSelect: SelectStock }) {
  const { input, setInput, handleSend, threads } = useChat();
  const [recent, setRecent] = useState<RecentResearch>();
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [more, setMore] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const reload = () => setRefresh(n => n + 1);
    setFailed(false);
    getRecentResearch(controller.signal).then(setRecent).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    window.addEventListener("focus", reload);
    return () => {
      controller.abort();
      window.removeEventListener("focus", reload);
    };
  }, [threads.length, refresh]);

  const { stocks = [], reports = [] } = recent ?? {};
  const count = Math.max(stocks.length, reports.length);
  const limit = more ? count : 3;

  return (
    <section className={"entry-stage" + (count ? " has-recent" : "")}>
      <div className="research-entry">
        <img src="/zhigu-wave.svg" className="entry-wave" alt="" />
        <h1>今天想研究什么？</h1>
        <StockSearch onSelect={onSelect} assistant={{ input, setInput, handleSend }} />
        {failed ? <button className="recent-retry" type="button" onClick={() => setRefresh(n => n + 1)}>
          近期研究未能加载，点击重试
        </button> : count > 0 && <section className="recent-research" aria-label="近期研究">
          <div className="recent-groups">
            {stocks.length > 0 && <section>
              <h2><HistoryOutlined /> 最近查看</h2>
              {stocks.slice(0, limit).map(({ market, code, name }) =>
                <button className="recent-item" type="button" key={market + ":" + code}
                  onClick={() => onSelect(code, name, market)}>
                  <strong>{name}</strong><span>{market.toUpperCase()} · {code}</span>
                </button>)}
            </section>}
            {reports.length > 0 && <section>
              <h2><FileTextOutlined /> 最近报告</h2>
              {reports.slice(0, limit).map(({ report_id, name, market, code, created_at }) =>
                <Link className="recent-item" key={report_id} to={"/home/reports/" + report_id}
                  title={name + " · " + market.toUpperCase() + " " + code + " · 阅读已生成的报告"}>
                  <strong>{name}</strong>
                  <time dateTime={created_at}>{reportTime.format(new Date(created_at))}</time><RightOutlined />
                </Link>)}
            </section>}
          </div>
          {count > 3 && <button type="button" className="recent-more" aria-expanded={more}
            onClick={() => setMore(!more)}>{more ? "收起" : "查看更多"}</button>}
        </section>}
      </div>
    </section>
  );
}
