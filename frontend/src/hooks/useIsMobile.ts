import { useEffect, useState } from "react";

// 桌面分屏和内嵌浏览器也可能很窄，只有以触摸为主的窄屏、横屏才用手机布局。
export const MOBILE_QUERY =
  "(max-width: 767.98px) and (pointer: coarse), (max-height: 520px) and (pointer: coarse)";

export function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = useState(() => window.matchMedia(MOBILE_QUERY).matches);

  useEffect(() => {
    const mq = window.matchMedia(MOBILE_QUERY);
    const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    setIsMobile(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  return isMobile;
}
