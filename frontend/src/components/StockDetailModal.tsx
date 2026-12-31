import { useState, useEffect, useRef } from "react";
import { Modal, Descriptions, Tag, Typography, Button, App, Skeleton, Row, Col, Statistic } from "antd";
import { PlusOutlined, CheckOutlined, ArrowUpOutlined, ArrowDownOutlined, RobotOutlined } from "@ant-design/icons";
import { getStockQuote, getKlineData, getIndicators, addToWatchlist, getWatchlist, removeFromWatchlist, subscribeWatchlist } from "../api/client";
import { useTheme } from "../api/ThemeContext";
import { useQuoteStream } from "../api/useQuoteStream";
import KlineChart from "./KlineChart";
import StockResearch from "./StockResearch";
import type { StockQuote, KlineItem, WatchlistItem } from "../types";

const { Text, Title } = Typography;

interface Props {
  inline?: boolean;
  open: boolean;
  stockCode: string;
  stockName: string;
  market: string;
  onClose: () => void;
  onAskAI: (code: string, name: string) => void;
}

export default function StockDetailModal({ inline, open, stockCode, stockName, market, onClose, onAskAI }: Props) {
  const [snapshot, setQuote] = useState<StockQuote | null>(null);
  const { quotes: live, notice } = useQuoteStream([{ code: stockCode, market }], 10,
    open && (["sh", "sz", "hk", "us"].includes(market) || stockCode.startsWith("100.")));
  const update = live[market + ":" + stockCode];
  const quote = update && (!snapshot?.as_of || (update.as_of && update.as_of >= snapshot.as_of)) ? update : snapshot;
  const [kline, setKline] = useState<KlineItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [klt, setKlt] = useState("101");
  const [indicators, setIndicators] = useState<any>(null);
  const [inWatchlist, setInWatchlist] = useState(false);
  const [fetchDays, setFetchDays] = useState(500);
  const loadingMore = useRef(false);
  const generation = useRef(0);
  const { isDark } = useTheme();
  const { message } = App.useApp();

  const loadChart = async (days: number) => {
    const data = await getIndicators(stockCode, market, days, klt).catch(() => null);
    if (data?.kline?.length) return data;
    const fallback = await getKlineData(stockCode, market, days, klt);
    return { kline: fallback.kline || [], indicators: null };
  };

  useEffect(() => {
    if (!open || !stockCode) return;
    let controller: AbortController;
    const refresh = () => {
      controller?.abort();
      controller = new AbortController();
      getWatchlist(controller.signal).then((items: WatchlistItem[]) => {
        setInWatchlist(items.some(i => i.code === stockCode && i.market === market));
      }).catch(() => {});
    };
    refresh();
    const unsubscribe = subscribeWatchlist(refresh);
    return () => { controller.abort(); unsubscribe(); };
  }, [open, stockCode, market]);

  useEffect(() => {
    if (!open || !stockCode) return;
    const current = ++generation.current;
    setFetchDays(500);
    setLoading(true);
    setError(null);
    Promise.all([
      getStockQuote(stockCode, market),
      loadChart(500).catch(() => null),
    ])
      .then(([q, chart]) => {
        if (current !== generation.current) return;
        setQuote(q);
        setKline(chart?.kline || []);
        setIndicators(chart?.indicators || null);
      })
      .catch(() => { if (current === generation.current) setError("行情暂时不可用，请稍后重试"); })
      .finally(() => { if (current === generation.current) setLoading(false); });
    return () => { generation.current++; };
  }, [open, stockCode, market, klt]);

  const changePeriod = (next: string) => {
    if (next === klt) return;
    // 同一次渲染清空旧周期，避免新图继承旧数据的缩放范围。
    setKline([]);
    setIndicators(null);
    setLoading(true);
    setKlt(next);
  };

  const handleLoadMore = async () => {
    if (loadingMore.current || kline.length < fetchDays) return;
    const current = generation.current;
    loadingMore.current = true;
    const newDays = fetchDays + 300;
    try {
      const chart = await loadChart(newDays);
      if (current !== generation.current) return;
      setFetchDays(newDays);
      if (chart.kline.length <= kline.length) return;
      setKline(chart.kline);
      setIndicators(chart.indicators);
    } catch { /* ignore */ }
    finally { loadingMore.current = false; }
  };

  const handleToggleWatchlist = async () => {
    if (inWatchlist) {
      try {
        await removeFromWatchlist(stockCode, market);
        setInWatchlist(false);
        message.success("已从自选移除");
      } catch { message.error("移除失败"); }
    } else {
      try {
        await addToWatchlist(stockCode, stockName, market);
        setInWatchlist(true);
        message.success(`已添加 ${stockName}`);
      } catch (e) { message.error(e instanceof Error ? e.message : "添加失败"); }
    }
  };

  const isUp = quote ? quote.change_pct >= 0 : true;

  if (inline) {
    return <StockResearch code={stockCode} name={stockName} market={market} quote={quote}
      indicators={indicators} kline={kline} period={klt} busy={loading} error={error} quoteNotice={notice}
      onBack={onClose} onPeriod={changePeriod} onMore={handleLoadMore}
      saved={inWatchlist} onSave={handleToggleWatchlist} />;
  }

  return (
    <Modal
      title={null}
      open={open}
      onCancel={onClose}
      footer={null}
      width={720}
      destroyOnClose
      styles={{ body: { padding: "24px", background: "var(--bg-primary)" } }}
    >
      {loading ? (
        <Skeleton active paragraph={{ rows: 6 }} />
      ) : error ? (
        <div style={{ textAlign: "center", padding: 40, color: "#ef4444" }}>{error}</div>
      ) : quote ? (
        <div>
          {/* Header */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <Tag color={stockCode.startsWith("6") ? "red" : "green"}>{stockCode}</Tag>
              <Title level={4} style={{ margin: 0, color: "var(--text-primary)" }}>{stockName}</Title>
            </div>
            <Text style={{ fontSize: 22, fontWeight: 700, color: isUp ? "#ef4444" : "#22c55e" }}>
              {quote.price.toFixed(2)}
            </Text>
          </div>

          {/* Price change */}
          <div style={{ marginBottom: 16, display: "flex", alignItems: "center", gap: 8 }}>
            <Text style={{ fontSize: 14, color: isUp ? "#ef4444" : "#22c55e" }}>
              {isUp ? <ArrowUpOutlined /> : <ArrowDownOutlined />}
              {quote.change_amount != null && (isUp ? "+" : "") + quote.change_amount.toFixed(2)} ({isUp ? "+" : ""}{quote.change_pct}%)
            </Text>
          </div>

          {/* Key stats */}
          <Row gutter={[8, 8]} style={{ marginBottom: 16 }}>
            <Col span={8}>
              <Statistic title="开盘" value={quote.open ?? "—"} precision={2} valueStyle={{ fontSize: 13 }} />
            </Col>
            <Col span={8}>
              <Statistic title="最高" value={quote.high ?? "—"} precision={2} valueStyle={{ fontSize: 13, color: "#ef4444" }} />
            </Col>
            <Col span={8}>
              <Statistic title="最低" value={quote.low ?? "—"} precision={2} valueStyle={{ fontSize: 13, color: "#22c55e" }} />
            </Col>
            <Col span={8}>
              <Statistic title="昨收" value={quote.pre_close ?? "—"} precision={2} valueStyle={{ fontSize: 13 }} />
            </Col>
            <Col span={8}>
              <Statistic title="成交额" value={quote.amount == null ? "—" : quote.amount > 1e8 ? quote.amount / 1e8 : quote.amount} precision={2} suffix={quote.amount == null ? "" : quote.amount > 1e8 ? "亿" : "元"} valueStyle={{ fontSize: 13 }} />
            </Col>
            <Col span={8}>
              <Statistic title="换手率" value={quote.turnover ?? "—"} precision={2} suffix={quote.turnover == null ? "" : "%"} valueStyle={{ fontSize: 13 }} />
            </Col>
          </Row>

          {/* K-line mini chart */}
          {kline.length > 0 && (
            <div style={{ marginBottom: 16 }}>
              <KlineChart
                isDark={isDark}
                data={kline}
                stockName={stockName}
                stockCode={stockCode}
                market={market}
                prevClose={quote.pre_close}
                indicators={indicators}
                klt={klt}
                onPeriodChange={changePeriod}
                onLoadMore={handleLoadMore}
              />
            </div>
          )}

          {/* Actions */}
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            {stockCode.length >= 6 && (
              <Button icon={inWatchlist ? <CheckOutlined /> : <PlusOutlined />} onClick={handleToggleWatchlist}>{inWatchlist ? "已加自选" : "加自选"}</Button>
            )}
            <Button type="primary" icon={<RobotOutlined />} onClick={() => { onClose(); onAskAI(stockCode, stockName); }}>
              问AI
            </Button>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
