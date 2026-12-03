/** A static phosphor-blue CRT mark. Decoration never obscures account data. */
export function BrandMark() {
  return (
    <span className="crt-brand" aria-hidden="true">
      <svg className="crt-brand-screen" viewBox="0 0 64 64" fill="none">
        <rect x="4" y="6" width="56" height="43" rx="8" fill="#0b1930" stroke="#6ad9ff" strokeWidth="2" />
        <rect x="10" y="12" width="42" height="30" rx="5" fill="#081426" stroke="#315b85" strokeWidth="1.2" />
        <path d="M12 18H50M11 23H51M11 28H51M11 33H51M12 38H50" stroke="#60bfff" strokeOpacity=".12" />
        <path d="M17 34V29M25 34V24M33 34V26M41 34V19" stroke="#4689bc" strokeWidth="3" strokeLinecap="square" />
        <path d="M16 28L25 20L33 24L44 15" stroke="#8ee8ff" strokeWidth="2.6" strokeLinecap="square" strokeLinejoin="round" />
        <path d="M39 15H44V20" stroke="#8ee8ff" strokeWidth="2" strokeLinecap="square" />
        <path d="M12 45H50" stroke="#335478" />
        <circle cx="56" cy="16" r="1.4" fill="#6de5d2" />
        <path d="M55 23H57M55 27H57" stroke="#4e7196" strokeWidth="1.4" strokeLinecap="round" />
        <path d="M26 50L24 56H40L38 50M19 58H45" stroke="#6ad9ff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M9 9H18" stroke="#bdefff" strokeOpacity=".4" strokeLinecap="round" />
      </svg>
      <span className="crt-brand-type">
        <span className="crt-brand-name">BASKET</span>
        <span className="crt-brand-subtitle">STUDIO<span className="crt-brand-cursor" /></span>
      </span>
    </span>
  );
}
