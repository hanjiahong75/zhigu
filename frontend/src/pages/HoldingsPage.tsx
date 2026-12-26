import PortfolioPanel from "../components/PortfolioPanel";

export default function HoldingsPage({ onOpenWatch }: { onOpenWatch?: () => void }) {
  return <div className="holdings-page"><PortfolioPanel onOpenWatch={onOpenWatch} /></div>;
}
