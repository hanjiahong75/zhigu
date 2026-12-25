import { useState, useEffect, useCallback } from "react";
import { Card, Tag, Typography, Row, Col, Statistic } from "antd";
import { ArrowUpOutlined, ArrowDownOutlined } from "@ant-design/icons";
import KlineChart from "./KlineChart";
import { useTheme } from "../api/ThemeContext";
import { getKlineData, getIndicators, getStockQuote } from "../api/client";
import type { StockQuote, KlineItem, IndicatorsData } from "../types";

const { Text } = Typography;

interface Props {
  compact?: boolean;
  stockCode: string;
  stockName: string;
  market: string;
  quote: StockQuote;
  initialKline: KlineItem[];
  initialIndicators?: IndicatorsData | null;
}

/** A-share trading sessions in local time: 09:30-11:30 and 13:00-15:00, Mon-Fri. */
function isTradingHours(now = new Date()) {
  const day = now.getDay();
  if (day === 0 || day === 6) return false;
  const minutes = now.getHours() * 60 + now.getMinutes();
  return (minutes >= 570 && minutes <= 690) || (minutes >= 780 && minutes <= 900);
}

export default function ChatStockCard({
  stockCode, stockName, market, compact,
  quote: initialQuote, initialKline, initialIndicators,
}: Props) {
  const [kline, setKline] = useState<KlineItem[]>(initialKline);
  const [indicators, setIndicators] = useState<IndicatorsData | null>(initialIndicators || null);
  const [quote, setQuote] = useState<StockQuote>(initialQuote);
  const [klt, setKlt] = useState("101");
  const [error, setError] = useState<string | null>(null);

  const { isDark } = useTheme();
  const isUp = quote.change_pct >= 0;

  // The K-line carried by a chat message is a snapshot taken when that answer was
  // generated, so its newest bar can lag the live quote. Re-fetch bars + quote together
  // so the right-most candle always matches today's move and the header stays in step.
  const refresh = useCallback(async (period: string) => {
    setError(null);
    try {
      const [klineRes, indRes, quoteRes] = await Promise.all([
        getKlineData(stockCode, market, 300, period),
        getIndicators(stockCode, market, 300, period),
        getStockQuote(stockCode, market).catch(() => null),
      ]);
      if (klineRes?.kline?.length) setKline(klineRes.kline);
      setIndicators(indRes?.indicators || null);
      if (quoteRes) setQuote(quoteRes);
    } catch (e: any) {
      setError(e.message || "加载失败");
    }
  }, [stockCode, market]);

  // Pull a fresh snapshot on mount and whenever the period changes.
  useEffect(() => { refresh(klt); }, [klt, refresh]);

  // Keep the newest candle live while the market is open.
  useEffect(() => {
    const timer = setInterval(() => { if (isTradingHours()) refresh(klt); }, 60000);
    return () => clearInterval(timer);
  }, [klt, refresh]);

  return (
    <div className="stock-card-enter card-hover" style={{ animationDelay: "0.2s", marginTop: 8 }}>
      {/* Quote card */}
      <Card size="small" className="glass-card" style={{ marginBottom: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
          <Tag color="blue">{quote.code}</Tag>
          <Text strong>{quote.name}</Text>
          <Text style={{ fontSize: 18, fontWeight: 700, color: isUp ? "#ef4444" : "#22c55e" }}>
            {quote.price.toFixed(2)}
          </Text>
          <Text style={{ fontSize: 14, color: isUp ? "#ef4444" : "#22c55e" }}>
            {isUp ? <ArrowUpOutlined /> : <ArrowDownOutlined />}
            {isUp ? "+" : ""}{quote.change_pct.toFixed(2)}%
          </Text>
        </div>
        <Row gutter={8}>
          <Col span={4}>
            <Statistic title="开盘" value={quote.open ?? "—"} precision={2} valueStyle={{ fontSize: 12 }} />
          </Col>
          <Col span={4}>
            <Statistic title="最高" value={quote.high ?? "—"} precision={2} valueStyle={{ fontSize: 12 }} />
          </Col>
          <Col span={4}>
            <Statistic title="最低" value={quote.low ?? "—"} precision={2} valueStyle={{ fontSize: 12 }} />
          </Col>
          <Col span={4}>
            <Statistic title="昨收" value={quote.pre_close ?? "—"} precision={2} valueStyle={{ fontSize: 12 }} />
          </Col>
          <Col span={4}>
            <Statistic
              title="成交额"
              value={quote.amount == null ? "—" : quote.amount > 1e8 ? quote.amount / 1e8 : quote.amount}
              precision={2}
              suffix={quote.amount == null ? "" : quote.amount > 1e8 ? "亿" : "元"}
              valueStyle={{ fontSize: 12 }}
            />
          </Col>
          <Col span={4}>
            <Statistic title="换手率" value={quote.turnover ?? "—"} precision={2} suffix={quote.turnover == null ? "" : "%"} valueStyle={{ fontSize: 12 }} />
          </Col>
        </Row>
      </Card>

      {/* Full K-line chart */}
      {error && (
        <div style={{ padding: 8, color: "#cf1322", fontSize: 12, marginBottom: 8 }}>{error}</div>
      )}
      <KlineChart
        compact={compact}
        isDark={isDark}
        data={kline}
        stockName={stockName}
        stockCode={stockCode}
        market={market}
        indicators={indicators}
        klt={klt}
        onPeriodChange={setKlt}
        prevClose={quote.pre_close}
      />
    </div>
  );
}
