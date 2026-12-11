import { useCallback, useEffect, useRef } from "react";

const MIN_SCROLL_DISTANCE = 12;

type MarqueeProps = {
  children: React.ReactNode;
  className?: string;
  speed?: number;
};

const Marquee: React.FC<MarqueeProps> = ({ children, speed = 12, className = "" }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLSpanElement>(null);
  const animationRef = useRef<Animation | null>(null);
  const isPaused = useRef(false);

  const getDistance = () => {
    const container = containerRef.current;
    const content = contentRef.current;
    if (!container || !content) return 0;
    return Math.max(content.scrollWidth - container.offsetWidth, 0);
  };

  const setupAnimation = useCallback(() => {
    const content = contentRef.current;
    if (!content) return;

    const distance = getDistance();
    // A few pixels of overflow is not worth scrolling; it only leaves the first letter cut off.
    if (distance <= MIN_SCROLL_DISTANCE) {
      animationRef.current?.cancel();
      animationRef.current = null;
      return;
    }

    const duration = Math.max((distance / speed) * 1000, 5000);
    const isRTL = getComputedStyle(content).direction === "rtl";
    const from = "translateX(0)";
    const to = `translateX(-${distance}px)`;

    const keyframes = isRTL
      ? [{ transform: to }, { transform: from }]
      : [{ transform: from }, { transform: to }];

    animationRef.current?.cancel();

    const animation = content.animate(keyframes, {
      duration,
      iterations: 2,
      direction: "alternate",
      easing: "ease-in-out",
      fill: "forwards",
      composite: "replace",
    });

    animationRef.current = animation;
    animation.onfinish = () => {
      // Drop the held end frame so the text always rests at its start.
      if (animationRef.current === animation) {
        animation.cancel();
        animationRef.current = null;
      }
    };
    if (isPaused.current) animation.pause();
  }, [speed]);

  useEffect(() => {
    const handleResize = () => {
      const distance = getDistance();
      if (distance <= MIN_SCROLL_DISTANCE) {
        animationRef.current?.cancel();
        animationRef.current = null;
      } else {
        setupAnimation();
      }
    };

    handleResize();

    // Re-measure when the box changes size or a web font finishes loading; measuring only once
    // with the fallback font left a stale scroll distance.
    const observer = new ResizeObserver(() => handleResize());
    if (containerRef.current) observer.observe(containerRef.current);
    let cancelled = false;
    document.fonts?.ready.then(() => {
      if (!cancelled) handleResize();
    });

    window.addEventListener("resize", handleResize);

    return () => {
      cancelled = true;
      observer.disconnect();
      window.removeEventListener("resize", handleResize);
      animationRef.current?.cancel();
    };
  }, [children, setupAnimation]);

  const pause = () => {
    isPaused.current = true;
    animationRef.current?.pause();
  };

  const resume = () => {
    isPaused.current = false;
    animationRef.current?.play();
  };

  return (
    <div
      ref={containerRef}
      onPointerEnter={pause}
      onPointerLeave={resume}
      onFocus={pause}
      onBlur={resume}
      className={className}
    >
      <div className="marquee-overlay">
        <div className="marquee-container">
          <span ref={contentRef} className="marquee-wrapper">
            {children}
          </span>
        </div>
      </div>
    </div>
  );
};

export default Marquee;
