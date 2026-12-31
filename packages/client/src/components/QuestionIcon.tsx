/** A speech bubble with a question mark: an agent's question to the user. */
export function QuestionIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      <path d="M21 11a9 9 0 0 1-9 9 10 10 0 0 1-4-.9L3 21l1.8-5A9 9 0 1 1 21 11Z" />
      {/* The mark is drawn heavier than the bubble so it survives 18px. */}
      <path
        d="M9 8.3a3.1 3.1 0 0 1 6.1.8c0 2.1-3.1 2.3-3.1 4.4M12 16.4h.01"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
