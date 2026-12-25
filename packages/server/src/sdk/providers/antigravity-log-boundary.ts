/**
 * Where a live session's history divides between `agy`'s brain log and its
 * owner's memory: a complete record of the log (its step and the byte
 * offset after its newline). Records through it are served from the log;
 * what the owner produced since, from its live projection. It starts at
 * the log's last record when the owner resumed, or at an empty log
 * (`step: -1, end: 0`) for a new session or a resume with no log, and
 * only moves forward: plan 195
 * step 6 moves it to a proven split point once the owner's rows pass a
 * soft budget ({@link AntigravityLiveProjection}).
 */
export interface AntigravityLogBoundary {
  step: number;
  end: number;
  /**
   * Where that record's line starts, so a read checks the boundary from a
   * bounded witness at fixed offsets, whatever the record's size.
   */
  start?: number;
  /**
   * The line's first bytes (at most 40) when the boundary was taken,
   * compared byte for byte by every bounded read, so a record in any
   * parseable encoding is checked the same way it was accepted.
   */
  witness?: string;
  /**
   * The log file's identity when the boundary was taken: a replaced file is
   * not the history it bounds. An in-place edit of earlier records that
   * keeps the boundary record's witness and offset is not detected (plan
   * 195 step 7 owns external writes).
   */
  dev?: number;
  ino?: number;
}
